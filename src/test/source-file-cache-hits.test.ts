import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeDta, writeParquet } from 'dta-parser-1.1';
import { FileDtaDataSource } from '../data-source/file-dta-source';
import { FileParquetDataSource } from '../data-source/file-parquet-source';
import { SourceFileChangedError } from '../data-source/source-file';
import { ViewerPanelCore } from '../panel-core';
import { transform_schema_for_sheet, type HostMessage } from '../types';

const ROWS = 4096;

function dataset(base: number) {
    return {
        variables: [
            { name: 'id', type: 'long' as const, values: Array.from({ length: ROWS }, (_, row) => base + row) },
        ],
    };
}

const formats = [
    {
        ext: 'parquet',
        open: (file: string) => FileParquetDataSource.open(file),
        write: (base: number) => writeParquet(dataset(base), { rowGroupSize: 256 }),
    },
    {
        ext: 'dta',
        open: (file: string) => FileDtaDataSource.open(file),
        write: (base: number) => writeDta(dataset(base)),
    },
];

/** Write `bytes` over `file` in place (same inode), with a later mtime. */
function overwrite_in_place(file: string, bytes: Uint8Array): void {
    const fd = fs.openSync(file, 'r+');
    try {
        fs.writeSync(fd, bytes, 0, bytes.length, 0);
        fs.ftruncateSync(fd, bytes.length);
    } finally {
        fs.closeSync(fd);
    }
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(file, later, later);
}

type Posted = HostMessage & { requestId?: string };

describe.each(formats)('a $ext file changed on disk, asked for again from the host caches', ({ ext, open, write }) => {
    let directory: string | undefined;
    afterEach(() => {
        if (directory !== undefined) fs.rmSync(directory, { recursive: true, force: true });
        directory = undefined;
    });

    async function setup() {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), `tv-cache-hits-${ext}-`));
        const file = path.join(directory, `rows.${ext}`);
        fs.writeFileSync(file, write(100_000));
        const opened_ctime = fs.statSync(file).ctimeMs;
        const source = await open(file);
        const posted: Posted[] = [];
        const changed = vi.fn();
        const core = new ViewerPanelCore({
            webview: { postMessage: async (message: HostMessage) => { posted.push(message); return true; } },
        } as never, source, { onSourceChanged: changed });
        let seq = 0;
        const reply = (request_id: string) => posted.find((message) => message.requestId === request_id);
        const rows = async (start: number) => {
            const request_id = `rows-${++seq}`;
            await core.handle_message({
                type: 'requestRows', sheetIndex: 0, startRow: start, count: 16,
                requestId: request_id, generation: core.generation,
            });
            const data = reply(request_id) as Extract<HostMessage, { type: 'rowData' }>;
            return { first: data.rows[0]?.[0]?.raw, unavailable: data.unavailable === true };
        };
        const histogram = async () => {
            const request_id = `hist-${++seq}`;
            await core.handle_message({
                type: 'requestFilterHistogram', sheetIndex: 0, columnIndex: 0,
                requestId: request_id, generation: core.generation,
                sourceGeneration: core.source_generation,
            });
            return reply(request_id) as Extract<HostMessage, { type: 'filterHistogram' }>;
        };
        const sort = async (direction: 'asc' | 'desc') => {
            const request_id = `sort-${++seq}`;
            await core.handle_message({
                type: 'setTransform', sheetIndex: 0, requestId: request_id,
                generation: core.generation, sourceGeneration: core.source_generation, intent: 'user',
                state: {
                    sort: [{ colIndex: 0, direction }],
                    filters: [],
                    schema: transform_schema_for_sheet(source.meta().sheets[0]),
                },
            });
            return reply(request_id)?.type;
        };
        const dispose = () => {
            core.dispose();
            source.close();
        };
        return { file, opened_ctime, source, core, posted, changed, rows, histogram, sort, dispose };
    }

    it('serves no window the source kept, to a caller that reads it directly', async () => {
        const { file, source, dispose } = await setup();
        try {
            expect(source.read_columns(0, 20, 5, [0]).rows[0][0]?.raw).toBe('100020');
            expect(source.read_rows(0, 0, 4).rows[0][0]?.raw).toBe('100000');
            overwrite_in_place(file, write(200_000));
            expect(() => source.read_columns(0, 20, 5, [0])).toThrow(SourceFileChangedError);
            expect(() => source.read_rows(0, 0, 4)).toThrow(SourceFileChangedError);
            expect(source.file_changed()).toBe(true);
        } finally {
            dispose();
        }
    });

    it('answers a kept row window unavailable, and asks for the reload, with no other read first', async () => {
        const { file, core, changed, rows, dispose } = await setup();
        try {
            expect(await rows(0)).toEqual({ first: '100000', unavailable: false });
            overwrite_in_place(file, write(200_000));
            expect(await rows(0)).toEqual({ first: undefined, unavailable: true });
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
        } finally {
            dispose();
        }
    });

    it('serves no kept histogram from the old file, with no other read first', async () => {
        const { file, core, changed, histogram, dispose } = await setup();
        try {
            const first = await histogram();
            expect(first.error).toBeUndefined();
            expect(first.bins[0]).toMatchObject({ lo: 100_000 });
            overwrite_in_place(file, write(200_000));
            expect((await histogram()).error).toEqual(expect.any(String));
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
        } finally {
            dispose();
        }
    });

    it('installs no sort from a kept column analysis, with no other read first', async () => {
        const { file, core, changed, sort, dispose } = await setup();
        try {
            expect(await sort('desc')).toBe('transformInstalled');
            overwrite_in_place(file, write(200_000));
            expect(await sort('asc')).toBe('transformRefused');
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
        } finally {
            dispose();
        }
    });

    it('keeps serving kept rows and histograms while the file is unchanged, with no reload', async () => {
        const { changed, rows, histogram, source, dispose } = await setup();
        try {
            expect(await rows(0)).toEqual({ first: '100000', unavailable: false });
            const first = await histogram();
            const read_rows = vi.spyOn(source, 'read_rows');
            const read_async = vi.spyOn(source, 'read_raw_columns_async');
            expect(await rows(0)).toEqual({ first: '100000', unavailable: false });
            expect((await histogram()).bins).toEqual(first.bins);
            // Answered from the caches: nothing read.
            expect(read_rows).not.toHaveBeenCalled();
            expect(read_async).not.toHaveBeenCalled();
            expect(changed).not.toHaveBeenCalled();
            expect(source.file_changed()).toBe(false);
        } finally {
            dispose();
        }
    });

    it.each(['permissions', 'timestamps'])('reloads silently when only the %s changed', async (change) => {
        const { file, opened_ctime, core, posted, changed, rows, dispose } = await setup();
        try {
            expect(await rows(0)).toEqual({ first: '100000', unavailable: false });
            // Until the change time moves: a coarse kernel clock (Linux) can
            // leave it where the open saw it.
            for (let pass = 0; fs.statSync(file).ctimeMs === opened_ctime; pass += 1) {
                if (pass > 0) await new Promise((resolve) => setImmediate(resolve));
                if (change === 'permissions') fs.chmodSync(file, pass % 2 === 0 ? 0o600 : 0o644);
                else {
                    const later = new Date(Date.now() + 5_000 + pass * 1_000);
                    fs.utimesSync(file, later, later);
                }
            }
            posted.length = 0;
            expect(await rows(0)).toEqual({ first: undefined, unavailable: true });
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
            // No warning or notice: the reload is silent.
            expect(posted.map((message) => message.type)).toEqual(['rowData']);
        } finally {
            dispose();
        }
    });
});
