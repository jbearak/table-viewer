import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DtaDataSource } from '../data-source/dta-source';
import {
    FileDtaDataSource,
    MAX_FILE_BACKED_DTA_ROWS,
    assert_file_backed_dta_row_size,
} from '../data-source/file-dta-source';
import { SourceFileChangedError } from '../data-source/source-file';

const fixture = path.join(__dirname, 'fixtures', 'all_types_v118.dta');

describe('FileDtaDataSource', () => {
    it('matches the buffer-backed source while reading rows on demand', async () => {
        const buffered = await DtaDataSource.create(fs.readFileSync(fixture));
        const file_backed = await FileDtaDataSource.open(fixture);
        try {
            expect(file_backed.meta()).toEqual(buffered.meta());
            expect(file_backed.read_rows(0, 0, 4)).toEqual(
                buffered.read_rows(0, 0, 4),
            );
            await expect(file_backed.read_raw_columns_async(
                0, 0, 4, [0, 2, 4], () => false,
            )).resolves.toEqual(await buffered.read_raw_columns_async(
                0, 0, 4, [0, 2, 4], () => false,
            ));
        } finally {
            file_backed.close();
            buffered.close();
        }
    });

    it('reads nothing more from a file rewritten in place after it opened', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-dta-revision-'));
        const copy = path.join(directory, 'copy.dta');
        fs.copyFileSync(fixture, copy);
        const source = await FileDtaDataSource.open(copy);
        try {
            expect(source.read_rows(0, 0, 1).rows).toHaveLength(1);
            const bytes = fs.readFileSync(copy);
            fs.writeFileSync(copy, bytes);
            const later = new Date(Date.now() + 5_000);
            fs.utimesSync(copy, later, later);
            (source as unknown as { forget_windows(): void }).forget_windows();
            expect(() => source.read_rows(0, 0, 1)).toThrow(SourceFileChangedError);
        } finally {
            source.close();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    it('publishes no indexed read that another read found the file changed under', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-dta-in-flight-'));
        const copy = path.join(directory, 'copy.dta');
        fs.copyFileSync(fixture, copy);
        const source = await FileDtaDataSource.open(copy);
        try {
            const first = source.read_raw_columns_indexed_async(0, [0], [0], () => false);
            const later = new Date(fs.statSync(copy).mtimeMs + 10_000);
            fs.utimesSync(copy, later, later);
            expect(() => source.read_rows_indexed(0, [0])).toThrow(SourceFileChangedError);
            await expect(first).rejects.toThrow(SourceFileChangedError);
        } finally {
            source.close();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    it('aborts an indexed read from the observable cancellation predicate', async () => {
        const source = await FileDtaDataSource.open(fixture);
        try {
            await expect(source.read_raw_columns_indexed_async(
                0, [0], [0], () => true,
            )).rejects.toMatchObject({ name: 'AbortError' });
        } finally {
            source.close();
        }
    });

    it('yields and observes cancellation during a large sparse indexed read', async () => {
        const source = await FileDtaDataSource.open(fixture);
        let cancelled = false;
        setImmediate(() => { cancelled = true; });
        try {
            await expect(source.read_raw_columns_indexed_async(
                0,
                new Array<number>(10_000).fill(0),
                [0, 2, 4, 6],
                () => cancelled,
            )).rejects.toMatchObject({ name: 'AbortError' });
        } finally {
            source.close();
        }
    });

    it('digests the same descriptor that backs the source', async () => {
        const observed = await FileDtaDataSource.open_observed(fixture);
        try {
            expect(observed.digest).toBe(
                createHash('sha256').update(fs.readFileSync(fixture)).digest('hex'),
            );
            expect(observed.size).toBe(fs.statSync(fixture).size);
            expect(observed.mtime).toBe(fs.statSync(fixture).mtime.getTime());
        } finally {
            observed.source.close();
        }
    });

    it('rechecks descriptor content instead of trusting an unchanged file stat', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-file-dta-'));
        const copy = path.join(directory, 'same-stat.dta');
        fs.copyFileSync(fixture, copy);
        const observed = await FileDtaDataSource.open_observed(copy);
        try {
            await expect(observed.source.physical_content_matches(
                observed.digest,
                () => false,
            )).resolves.toBe(true);
            const original_stat = fs.statSync(copy);
            const fd = fs.openSync(copy, 'r+');
            try {
                const tail = Buffer.allocUnsafe(1);
                fs.readSync(fd, tail, 0, 1, original_stat.size - 1);
                tail[0] ^= 1;
                fs.writeSync(fd, tail, 0, 1, original_stat.size - 1);
            } finally {
                fs.closeSync(fd);
            }
            fs.utimesSync(copy, original_stat.atime, original_stat.mtime);

            await expect(observed.source.physical_content_matches(
                observed.digest,
                () => false,
            )).resolves.toBe(false);
        } finally {
            observed.source.close();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    it('cancels an obsolete open before hashing the descriptor', async () => {
        await expect(FileDtaDataSource.open_observed(
            fixture,
            true,
            () => true,
        )).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('rejects byte-heavy fixed-width observation layouts', () => {
        const variable = { name: 'v', type: 'str2045', format: '%9s', label: '', valueLabels: '' };
        expect(() => assert_file_backed_dta_row_size(
            Array.from({ length: 513 }, () => variable),
        )).toThrow(/per-row safety limit/u);
        expect(() => assert_file_backed_dta_row_size(
            Array.from({ length: 512 }, () => variable),
        )).not.toThrow();
    });

    it('accepts paged datasets beyond the eager worksheet row budget', () => {
        const close = vi.fn();
        const read_columns = vi.fn((_columns: number[], range: { start: number; count: number }) =>
            [{ kind: 'string', values: Array.from({ length: range.count }, () => 'tail') }]);
        const UnsafeConstructor = FileDtaDataSource as unknown as new (
            reader: unknown,
            file: null,
        ) => FileDtaDataSource;
        const source = new UnsafeConstructor({
            info: { nobs: 1_274_250 },
            variables: [{ name: 'value', type: 'str4', format: '%9s', label: '', valueLabels: '' }],
            readColumns: read_columns,
            valueLabels: () => undefined,
            close,
        }, null);

        expect(source.meta().sheets[0].rowCount).toBe(1_274_250);
        expect(source.read_raw_columns(0, 1_274_249, 1, [0])).toMatchObject({
            startRow: 1_274_249,
            rows: [[{ raw: 'tail' }]],
        });
        expect(read_columns).toHaveBeenCalledWith([0], { start: 1_274_249, count: 1 });
        source.close();
        expect(close).toHaveBeenCalledOnce();
    });

    it('bounds paged rows by whole-sheet rendering and transform work', () => {
        const UnsafeConstructor = FileDtaDataSource as unknown as new (
            reader: unknown,
            file: null,
        ) => FileDtaDataSource;
        expect(() => new UnsafeConstructor({
            info: { nobs: MAX_FILE_BACKED_DTA_ROWS + 1 },
            variables: [],
        }, null)).toThrow(/too many observations.*2,000,000/u);
    });

    it('preserves reordered and duplicate sparse column projections', async () => {
        const buffered = await DtaDataSource.create(fs.readFileSync(fixture));
        const file_backed = await FileDtaDataSource.open(fixture);
        try {
            const columns = [7, 0, 7, 3];
            await expect(file_backed.read_raw_columns_async(
                0, 0, 5, columns, () => false,
            )).resolves.toEqual(await buffered.read_raw_columns_async(
                0, 0, 5, columns, () => false,
            ));
        } finally {
            file_backed.close();
            buffered.close();
        }
    });
});

describe('opening something that is not a regular file', () => {
    it.skipIf(process.platform === 'win32')('refuses a FIFO without blocking on it', async () => {
        const { execFileSync } = await import('node:child_process');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dta-fifo-'));
        try {
            const fifo = path.join(dir, 'x.dta');
            execFileSync('mkfifo', [fifo]);
            // A blocking open(2) on a FIFO with no writer never returns, so the
            // old path hung this worker instead of rejecting.
            await expect(FileDtaDataSource.open(fifo)).rejects.toThrow('not a regular file');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
