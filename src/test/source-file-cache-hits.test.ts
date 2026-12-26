import * as fs from 'node:fs';
import { page_cells } from './helpers/row-page';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeDta, writeParquet } from 'dta-parser-1.1';
import { FileDtaDataSource } from '../data-source/file-dta-source';
import { FileParquetDataSource } from '../data-source/file-parquet-source';
import type { DataSource } from '../data-source/interface';
import { SourceFileChangedError } from '../data-source/source-file';
import { CompareDataSource } from '../diff-compare/compare-session';
import { ViewerPanelCore } from '../panel-core';
import { transform_schema_for_sheet, type HostMessage } from '../types';
import { FixtureSource } from './helpers/fixture-source';

const ROWS = 4096;

/**
 * When armed, the fstat of a read's own check after it (`assert_unchanged`)
 * throws, as on a volume gone away; the checks before a read still pass.
 */
const fstat_fault = vi.hoisted(() => ({ armed: false, calls: 0 }));
vi.mock('node:fs', async (import_original) => {
    const real = await import_original<typeof import('node:fs')>();
    const fstatSync = ((...args: Parameters<typeof real.fstatSync>) => {
        if (fstat_fault.armed && new Error().stack?.includes('assert_unchanged') === true) {
            fstat_fault.calls += 1;
            throw Object.assign(new Error('EIO: i/o error, fstat'), { code: 'EIO' });
        }
        return real.fstatSync(...args);
    }) as typeof real.fstatSync;
    return { ...real, fstatSync, default: { ...real, fstatSync } };
});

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

    /** `wrap`: what the panel serves instead of the file's own source (Compare). */
    async function setup(wrap?: (source: DataSource) => DataSource) {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), `tv-cache-hits-${ext}-`));
        const file = path.join(directory, `rows.${ext}`);
        fs.writeFileSync(file, write(100_000));
        const opened_ctime = fs.statSync(file).ctimeMs;
        const source = await open(file);
        const served = wrap?.(source) ?? source;
        const posted: Posted[] = [];
        const changed = vi.fn();
        /** Runs inside a sort's persistence await, when set. */
        const commit_hook: { current?: () => Promise<void> } = {};
        const core = new ViewerPanelCore({
            webview: { postMessage: async (message: HostMessage) => { posted.push(message); return true; } },
        } as never, served, {
            onSourceChanged: changed,
            onTransformCommit: async () => { await commit_hook.current?.(); },
        });
        let seq = 0;
        const reply = (request_id: string) => posted.find((message) => message.requestId === request_id);
        const rows = async (start: number) => {
            const request_id = `rows-${++seq}`;
            await core.handle_message({
                type: 'requestRows', sheetIndex: 0, startRow: start, count: 16,
                requestId: request_id, generation: core.generation,
            });
            const data = reply(request_id) as Extract<HostMessage, { type: 'rowData' }>;
            return { first: page_cells(data.rows)[0]?.[0]?.raw, unavailable: data.unavailable === true };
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
        const sort = async (direction: 'asc' | 'desc', intent: 'user' | 'restore' | 'cancel' = 'user') => {
            const request_id = `sort-${++seq}`;
            await core.handle_message({
                type: 'setTransform', sheetIndex: 0, requestId: request_id,
                generation: core.generation, sourceGeneration: core.source_generation, intent,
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
        return { file, opened_ctime, source, served, core, posted, changed, commit_hook, rows, histogram, sort, dispose };
    }

    it.each([
        { entry: 'read_columns', read: (source: FileParquetDataSource) => source.read_columns(0, 20, 5, [0]), first: '100020' },
        { entry: 'read_rows', read: (source: FileParquetDataSource) => source.read_rows(0, 0, 4), first: '100000' },
    ])('serves no window the source kept to a direct $entry', async ({ read, first }) => {
        // A source of its own per entry point: each finds the change itself,
        // not through a latch another read set.
        const { file, source, dispose } = await setup();
        try {
            expect(read(source as FileParquetDataSource).rows[0][0]?.raw).toBe(first);
            overwrite_in_place(file, write(200_000));
            expect(() => read(source as FileParquetDataSource)).toThrow(SourceFileChangedError);
            expect(source.file_changed()).toBe(true);
        } finally {
            dispose();
        }
    });

    it('answers a read unavailable, and reloads, when the file cannot be looked at after it', async () => {
        const { core, changed, rows, dispose } = await setup();
        try {
            Object.assign(fstat_fault, { armed: true, calls: 0 });
            expect(await rows(3000)).toEqual({ first: undefined, unavailable: true });
            expect(fstat_fault.calls).toBeGreaterThan(0);
            fstat_fault.armed = false;
            // Latched: not read on once the file can be looked at again.
            expect(await rows(3000)).toEqual({ first: undefined, unavailable: true });
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
        } finally {
            fstat_fault.armed = false;
            dispose();
        }
    });

    it('installs no sort whose file changed while it was being saved', async () => {
        const { file, core, changed, commit_hook, sort, rows, dispose } = await setup();
        try {
            expect(await sort('desc')).toBe('transformInstalled');
            const generation = core.generation;
            commit_hook.current = async () => {
                commit_hook.current = undefined;
                overwrite_in_place(file, write(200_000));
            };
            expect(await sort('asc')).toBe('transformRefused');
            expect(core.generation).toBe(generation);
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
            expect((await rows(0)).unavailable).toBe(true);
        } finally {
            dispose();
        }
    });

    it('acknowledges no restore of the rules already installed once the file changed', async () => {
        const { file, core, changed, sort, dispose } = await setup();
        try {
            expect(await sort('desc')).toBe('transformInstalled');
            // Unchanged: the same rules restored are acknowledged as installed.
            expect(await sort('desc', 'restore')).toBe('transformInstalled');
            overwrite_in_place(file, write(200_000));
            expect(await sort('desc', 'restore')).toBe('transformRefused');
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
        } finally {
            dispose();
        }
    });

    it('acknowledges no cancel back to the rules installed when the file changed while it was saved', async () => {
        const { file, core, changed, commit_hook, sort, dispose } = await setup();
        try {
            expect(await sort('desc')).toBe('transformInstalled');
            expect(await sort('desc', 'cancel')).toBe('transformInstalled');
            commit_hook.current = async () => {
                commit_hook.current = undefined;
                overwrite_in_place(file, write(200_000));
            };
            expect(await sort('desc', 'cancel')).toBe('transformRefused');
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
        } finally {
            dispose();
        }
    });

    it('drops a reconciliation whose source was replaced, without blaming the new source', async () => {
        const { file, core, changed, sort, dispose } = await setup();
        const other = path.join(path.dirname(file), `other.${ext}`);
        fs.writeFileSync(other, write(300_000));
        const next = await open(other);
        try {
            expect(await sort('desc')).toBe('transformInstalled');
            // Back to no rules: computed at once, then awaited.
            const reconciling = core.reconcile_transforms([undefined], () => false);
            // Before it resumes, the core adopts a source whose file changed after it opened.
            overwrite_in_place(other, write(400_000));
            expect(core.adopt_source(next).type).not.toBe('refused');
            await expect(reconciling).resolves.toBe(false);
            expect(changed).not.toHaveBeenCalled();
        } finally {
            dispose();
            next.close();
        }
    });

    it('commits no prepared reconciliation once the file changed', async () => {
        const { file, source, core, changed, dispose } = await setup();
        try {
            const prepared = await core.prepare_transform_reconciliation([{
                sort: [{ colIndex: 0, direction: 'desc' }],
                filters: [],
                schema: transform_schema_for_sheet(source.meta().sheets[0]),
            }], () => false);
            expect(prepared?.changes).toHaveLength(1);
            const generation = core.generation;
            overwrite_in_place(file, write(200_000));
            expect(core.commit_transform_reconciliation(prepared!)).toBe(false);
            expect(core.generation).toBe(generation);
            expect(core.installed_transform_state(0)).toBeUndefined();
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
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

    it('tells the grid, through Compare too, to ask the host rather than keep a histogram', async () => {
        // The grid keeps histograms by source generation; nothing tells it a
        // file rewritten in place changed until a row request finds out. The
        // sheet's meta is what makes it ask the host, whose cache checks the file.
        const original = new FixtureSource([{
            name: 'Sheet1',
            rows: Array.from({ length: ROWS }, (_, row) => [String(300_000 + row)]),
        }]);
        const { file, served, core, changed, histogram, dispose } = await setup(
            (source) => new CompareDataSource(source, original),
        );
        try {
            expect(served.meta().sheets[0].readsFileOnDemand).toBe(true);
            expect((await histogram()).error).toBeUndefined();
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
