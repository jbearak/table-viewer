import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeParquet } from 'dta-parser-1.1';
import { ParquetReader, openParquet, type ReadRange } from 'pqparser';
import { FileParquetDataSource } from '../data-source/file-parquet-source';
import { DEFERRED_COMPARISON_IDENTITY, type RawCell, type RenderedCell } from '../data-source/interface';
import { PARQUET_ALONE_READ_BUDGET, ParquetDataSource } from '../data-source/parquet-source';
import { SourceFileChangedError } from '../data-source/source-file';
import { ViewerPanelCore } from '../panel-core';
import { transform_schema_for_sheet } from '../types';

const FIXTURES = path.join(__dirname, 'fixtures', 'parquet');

afterEach(() => {
    vi.restoreAllMocks();
});

interface ColumnsCall { columns: number[]; start: number; count: number }

function spy_read_columns(): ColumnsCall[] {
    const calls: ColumnsCall[] = [];
    const original = ParquetReader.prototype.readColumns;
    vi.spyOn(ParquetReader.prototype, 'readColumns').mockImplementation(function (
        this: ParquetReader,
        columns: readonly (number | string)[],
        range?: ReadRange,
    ) {
        calls.push({ columns: columns as number[], start: range!.start!, count: range!.count! });
        return original.call(this, columns, range);
    });
    return calls;
}

function spy_read_rows_at(): { rows: number[]; columns: number[] }[] {
    const calls: { rows: number[]; columns: number[] }[] = [];
    const original = ParquetReader.prototype.readRowsAt;
    vi.spyOn(ParquetReader.prototype, 'readRowsAt').mockImplementation(function (
        this: ParquetReader,
        rows: readonly number[],
        columns?: readonly (number | string)[],
    ) {
        calls.push({ rows: [...rows], columns: [...(columns ?? [])] as number[] });
        return original.call(this, rows, columns);
    });
    return calls;
}

function strip(rows: readonly (readonly (RawCell | RenderedCell | null)[])[]) {
    return rows.map((row) => row.map((cell) => cell && {
        raw: cell.raw, rawType: cell.rawType, comparisonKey: cell.comparisonKey,
        ...('formatted' in cell ? { formatted: cell.formatted } : {}),
    }));
}

const ROWS = 4096;
const RUN_START = 1024;
const RUN_END = 1280;
const LARGE_BYTES = 200_000;

function note(row: number): string {
    return row >= RUN_START && row < RUN_END
        ? `${'x'.repeat(LARGE_BYTES)}${row}`
        : `short ${row}`;
}

/**
 * Short strings with one 256-row run of 200 KB strings in a row group of its
 * own, beside a number column. `rowGroupSize` applies to the whole file.
 */
function skewed_bytes(): Uint8Array {
    return writeParquet({
        variables: [
            { name: 'n', type: 'double', values: Array.from({ length: ROWS }, (_, row) => row * 0.5) },
            { name: 'note', type: 'string', values: Array.from({ length: ROWS }, (_, row) => note(row)) },
        ],
    }, { rowGroupSize: 256 });
}

function expected_raw(row: number): [string, string] {
    return [String(row * 0.5), note(row)];
}

interface BlockState { block?: { start: number; count: number }; oversized_block?: number }

describe('Parquet block cache and bounded reads', () => {
    it('reads text whose chunks store every value in plain encodings within the block bound', () => {
        const reader = openParquet(skewed_bytes());
        try {
            // The bound rules under test apply only if the text is stored plainly.
            for (const chunk of reader.variables[1].chunks) {
                expect(chunk!.encodings).not.toContain('RLE_DICTIONARY');
                expect(chunk!.encodings).not.toContain('PLAIN_DICTIONARY');
                expect(chunk!.dictionaryPageBytes).toBeNull();
            }
        } finally {
            reader.close();
        }
    });

    it('does not keep a block whose text passes the budget, and reads its later windows alone', async () => {
        const source = await ParquetDataSource.create(skewed_bytes());
        const state = source as unknown as BlockState;
        try {
            const block_rows = source.block_rows;
            expect(block_rows % 256).toBe(0);
            const run_block = Math.floor(RUN_START / block_rows) * block_rows;
            const calls = spy_read_columns();

            const first = source.read_raw_columns(0, RUN_START, 256, [0, 1]).rows;
            expect(first.map((row) => row.map((cell) => cell!.raw)))
                .toEqual(Array.from({ length: 256 }, (_, i) => expected_raw(RUN_START + i)));
            const rendered = source.read_rows(0, RUN_START, 256).rows;
            expect(rendered.map((row) => row.map((cell) => cell!.raw)))
                .toEqual(Array.from({ length: 256 }, (_, i) => expected_raw(RUN_START + i)));
            expect(state.block).toBeUndefined();
            expect(state.oversized_block).toBe(run_block);
            // Rendered windows over the run read only the window's rows.
            const rendered_calls = calls.splice(0);
            expect(rendered_calls.filter((call) => call.count > 256)).toEqual([]);

            // A later window in the same block reads only its own rows.
            const later = run_block === RUN_START ? RUN_START + 256 : run_block;
            const window = source.read_rows(0, later, 256).rows;
            expect(window.map((row) => row.map((cell) => cell!.raw)))
                .toEqual(Array.from({ length: 256 }, (_, i) => expected_raw(later + i)));
            expect(calls.length).toBeGreaterThan(0);
            for (const call of calls.splice(0)) {
                expect(call).toMatchObject({ start: later, count: 256 });
            }

            // A block clear of the run is kept and read once for its windows.
            const clear = Math.ceil(RUN_END / block_rows) * block_rows;
            source.read_rows(0, clear, 256);
            expect(state.block).toMatchObject({ start: clear });
            expect(calls.every((call) => call.start === clear && call.count === Math.min(block_rows, ROWS - clear)))
                .toBe(true);
            calls.splice(0);
            const next = source.read_rows(0, clear + 256, 256).rows;
            expect(calls).toEqual([]);
            expect(next.map((row) => row.map((cell) => cell!.raw)))
                .toEqual(Array.from({ length: 256 }, (_, i) => expected_raw(clear + 256 + i)));
        } finally {
            source.close();
        }
    });

    it('gives every window the cells a sparse read of the same rows gives', async () => {
        const source = await ParquetDataSource.create(skewed_bytes());
        try {
            const windows: (RenderedCell | null)[][] = [];
            // Out of order, so blocks are evicted and decoded again.
            for (const start of [3840, 0, 2048, 1024, 256, 3584, 1280, 512, 768, 1536, 1792, 2304, 2560, 2816, 3072, 3328]) {
                const rows = source.read_rows(0, start, 256).rows;
                rows.forEach((row, i) => { windows[start + i] = row; });
            }
            const sparse = source.read_rows_indexed(0, Array.from({ length: ROWS }, (_, row) => row)).rows;
            expect(strip(windows)).toEqual(strip(sparse));
            expect(windows.map((row) => row.map((cell) => cell!.raw)))
                .toEqual(Array.from({ length: ROWS }, (_, row) => expected_raw(row)));
        } finally {
            source.close();
        }
    });

    it('reads the large column alone, 256 rows at a time, when a scan crosses the run', async () => {
        const source = await ParquetDataSource.create(skewed_bytes());
        try {
            const calls = spy_read_columns();
            const scanned = await source.read_raw_columns_async(0, 0, ROWS, [0, 1], () => false);
            expect(scanned.rows.map((row) => row.map((cell) => cell!.raw)))
                .toEqual(Array.from({ length: ROWS }, (_, row) => expected_raw(row)));
            const over_run = calls.filter((call) =>
                call.columns.includes(1) && call.start < RUN_END && call.start + call.count > RUN_START);
            expect(over_run.length).toBeGreaterThan(0);
            for (const call of over_run) {
                expect(call.columns).toEqual([1]);
                expect(call.count).toBeLessThanOrEqual(256);
            }
            // The number column is read in one batch for the whole chunk.
            expect(calls).toContainEqual({ columns: [0], start: 0, count: ROWS });
        } finally {
            source.close();
        }
    });

    it('reads every 3rd row in readRowsAt calls bounded by rows and columns', async () => {
        const source = await ParquetDataSource.create(skewed_bytes());
        try {
            const rows = Array.from({ length: Math.ceil(ROWS / 3) }, (_, i) => i * 3);
            const calls = spy_read_rows_at();
            const sparse = await source.read_raw_columns_indexed_async(0, rows, [1, 0], () => false);
            expect(sparse.rows.map((row) => row.map((cell) => cell!.raw)))
                .toEqual(rows.map((row) => [note(row), String(row * 0.5)]));
            expect(calls.length).toBeGreaterThan(1);
            for (const call of calls) {
                const span = call.rows[call.rows.length - 1] - call.rows[0] + 1;
                expect(call.rows.length).toBeLessThanOrEqual(source.block_rows);
                const touches_run = call.rows.some((row) => row >= RUN_START && row < RUN_END);
                if (call.columns.includes(1) && touches_run) {
                    expect(call.columns).toEqual([1]);
                    expect(span).toBeLessThanOrEqual(256);
                }
            }
            expect(calls.some((call) => call.columns.length === 2)).toBe(true);
        } finally {
            source.close();
        }
    });

    it('joins scattered rows of the same columns into one readRowsAt call', async () => {
        const source = await ParquetDataSource.create(skewed_bytes());
        try {
            // Rows more than a block apart, outside the run of large text.
            const rows = [0, 1500, 3000, 4090];
            expect(rows.every((row) => row < RUN_START || row >= RUN_END)).toBe(true);
            expect(1500 - 0).toBeGreaterThan(source.block_rows);
            const calls = spy_read_rows_at();
            const sparse = await source.read_raw_columns_indexed_async(0, rows, [0, 1], () => false);
            expect(sparse.rows.map((row) => row.map((cell) => cell!.raw)))
                .toEqual(rows.map((row) => [String(row * 0.5), note(row)]));
            expect(calls).toEqual([{ rows: [...rows].sort((a, b) => a - b), columns: [0, 1] }]);
        } finally {
            source.close();
        }
    });

    it('reads a dictionary-encoded binary column alone for each window and keeps the block', async () => {
        const large = new Uint8Array(100_000).fill(0x5a);
        const bytes = writeParquet({
            variables: [
                { name: 'n', type: 'long', values: Array.from({ length: 1024 }, (_, row) => row) },
                { name: 'blob', type: 'binary', values: Array.from({ length: 1024 }, () => large) },
            ],
        });
        const reader = openParquet(bytes);
        expect(reader.variables[1].chunks[0]!.encodings.some((encoding) => encoding.endsWith('DICTIONARY')))
            .toBe(true);
        reader.close();
        const source = await ParquetDataSource.create(bytes);
        const state = source as unknown as BlockState;
        try {
            expect(source.bound(1, 0, 256)).toBe(Number.POSITIVE_INFINITY);
            const calls = spy_read_columns();
            const first = source.read_rows(0, 256, 256).rows;
            expect(calls).toContainEqual({ columns: [1], start: 256, count: 256 });
            expect(calls).toContainEqual({ columns: [0], start: 0, count: 1024 });
            expect(state.block).toMatchObject({ start: 0 });
            calls.splice(0);
            source.read_rows(0, 512, 256);
            expect(calls).toEqual([{ columns: [1], start: 512, count: 256 }]);
            expect(first[0][1]!.raw).toBe(`binary (100000 bytes): ${'5a'.repeat(32)}…`);
            const key = (cell: RenderedCell | null) =>
                cell![DEFERRED_COMPARISON_IDENTITY]!.resolveKey(() => false);
            await expect(key(first[0][1])).resolves.toBe(await key(first[255][1]));
        } finally {
            source.close();
        }
    });

    it('reads a DELTA_BYTE_ARRAY text column alone for each window', async () => {
        const file = path.join(FIXTURES, 'pyarrow_delta.parquet');
        const source = await FileParquetDataSource.open(file);
        try {
            const names = source.meta().sheets[0].columnNames!;
            const word = names.indexOf('word');
            const reader = openParquet(new Uint8Array(fs.readFileSync(file)));
            expect(reader.variables[word].chunks[0]!.encodings).toContain('DELTA_BYTE_ARRAY');
            reader.close();
            expect(source.bound(word, 0, 256)).toBe(Number.POSITIVE_INFINITY);
            expect(Number.isFinite(source.bound(names.indexOf('unique'), 0, 256))).toBe(true);
            const calls = spy_read_columns();
            const rows = source.read_rows(0, 256, 256).rows;
            expect(calls).toContainEqual({ columns: [word], start: 256, count: 256 });
            expect(calls.filter((call) => call.columns.includes(word))).toHaveLength(1);
            expect(rows[0][word]!.raw).toMatch(/^word \d+ ü$/u);
        } finally {
            source.close();
        }
    });
});

describe('Parquet columns with no size in the footer', () => {
    const TEXT_ROWS = 40_000;

    /** One text column, which the writer stores as a dictionary. */
    async function dictionary_source(
        value: (row: number) => string,
        rows = TEXT_ROWS,
    ): Promise<ParquetDataSource> {
        const bytes = writeParquet({
            variables: [{
                name: 'label', type: 'string', values: Array.from({ length: rows }, (_, row) => value(row)),
            }],
        });
        const reader = openParquet(bytes);
        expect(reader.variables[0].chunks[0]!.dictionaryPageBytes).not.toBeNull();
        reader.close();
        return ParquetDataSource.create(bytes);
    }

    async function scan(source: ParquetDataSource, rows = TEXT_ROWS): Promise<(string | null)[]> {
        const values: (string | null)[] = [];
        for (let start = 0; start < rows; start += 4096) {
            const window = await source.read_raw_columns_async(
                0, start, Math.min(4096, rows - start), [0], () => false,
            );
            for (const [cell] of window.rows) values.push(cell!.raw);
        }
        return values;
    }

    it('reads more rows at a time while the text stays short', async () => {
        const label = (row: number) => `label ${row % 7}`;
        const source = await dictionary_source(label);
        try {
            const calls = spy_read_columns();
            expect(await scan(source)).toEqual(Array.from({ length: TEXT_ROWS }, (_, row) => label(row)));
            expect(calls[0].count).toBe(256);
            // One read for each 4,096 rows asked for, and a few to get there.
            expect(calls.length).toBeLessThan(16);
        } finally {
            source.close();
        }
    });

    it('reads fewer rows of long repeated text, from the first of it on', async () => {
        const long = 'x'.repeat(5000);
        const first_long = 5000;
        const source = await dictionary_source((row) => row < first_long ? 'short' : long, 6000);
        try {
            const calls = spy_read_columns();
            const values = await scan(source, 6000);
            expect(values.indexOf(long)).toBe(first_long);
            expect(values.slice(first_long).every((value) => value === long)).toBe(true);
            // It begins within a stretch of rows that would be one read, were
            // the text there as short as all of it before.
            expect(calls.some((call) => call.start < 4096 && call.count > 2000)).toBe(true);
            const met = calls.filter((call) => call.start + call.count > first_long);
            expect(met.length).toBeGreaterThan(1);
            for (const call of met) {
                expect(call.count * long.length * 2).toBeLessThanOrEqual(PARQUET_ALONE_READ_BUDGET);
            }
        } finally {
            source.close();
        }
    });

    it('looks at a few rows before a larger read, and not again once they were read', async () => {
        const source = await dictionary_source((row) => `label ${row % 7}`);
        try {
            const looks = spy_read_rows_at();
            await scan(source);
            expect(looks.length).toBeGreaterThan(0);
            for (const { rows } of looks) {
                expect(rows).toHaveLength(256);
                expect(rows).toEqual([...rows].sort((a, b) => a - b));
            }
            looks.length = 0;
            await scan(source);
            expect(looks).toEqual([]);
        } finally {
            source.close();
        }
    });

    it('reads a repeated binary value by the size of its copies', async () => {
        const rows = 20_000;
        const first_long = 9000;
        const [short, long] = [new Uint8Array(4), new Uint8Array(100_000)];
        const source = await ParquetDataSource.create(writeParquet({
            variables: [{
                name: 'blob', type: 'binary',
                values: Array.from({ length: rows }, (_, row) => row >= first_long && row < first_long + 300 ? long : short),
            }],
        }));
        try {
            const calls = spy_read_columns();
            for (let start = 0; start < rows; start += 4096) {
                await source.read_raw_columns_async(0, start, Math.min(4096, rows - start), [0], () => false);
            }
            expect(calls.some((call) => call.count > 256)).toBe(true);
            for (const call of calls) {
                if (call.start < first_long + 300 && call.start + call.count > first_long) {
                    // Too long for more than a window of them.
                    expect(call.count).toBeLessThanOrEqual(256);
                }
            }
        } finally {
            source.close();
        }
    });
});

describe('Parquet reads the reader runs out of memory for', () => {
    const stopped = new WeakSet<ParquetReader>();
    /** Readers that stop, as pqparser's do, on a read of more than `limit` rows or of row `bad`. */
    function stop_reads(limit: number, bad = -1): void {
        const fail = (reader: ParquetReader, rows: number, touches_bad: boolean) => {
            if (stopped.has(reader)) {
                throw Object.assign(new Error('the reader stopped earlier'), { code: 'DTA_CORRUPT' });
            }
            if (rows > limit || touches_bad) {
                stopped.add(reader);
                throw Object.assign(
                    new Error('the Parquet reader stopped on this file (the file needs more memory than it may have here (1 bytes more))'),
                    { code: 'DTA_TOO_LARGE' },
                );
            }
        };
        const columns = ParquetReader.prototype.readColumns;
        vi.spyOn(ParquetReader.prototype, 'readColumns').mockImplementation(function (
            this: ParquetReader,
            which: readonly (number | string)[],
            range?: ReadRange,
        ) {
            const start = range?.start ?? 0;
            const count = range?.count ?? this.info.nobs;
            fail(this, count, bad >= start && bad < start + count);
            return columns.call(this, which, range);
        });
        const at = ParquetReader.prototype.readRowsAt;
        vi.spyOn(ParquetReader.prototype, 'readRowsAt').mockImplementation(function (
            this: ParquetReader,
            rows: readonly number[],
            which?: readonly (number | string)[],
        ) {
            fail(this, rows.length, rows.includes(bad));
            return at.call(this, rows, which);
        });
    }

    async function text_source(): Promise<ParquetDataSource> {
        return ParquetDataSource.create(writeParquet({
            variables: [
                { name: 'id', type: 'long', values: Array.from({ length: 1000 }, (_, row) => row) },
                { name: 'text', type: 'string', values: Array.from({ length: 1000 }, (_, row) => `text ${row}`) },
            ],
        }));
    }

    it('reads in smaller parts on a new reader, and keeps reading', async () => {
        const source = await text_source();
        try {
            stop_reads(64);
            const rows = source.read_rows(0, 0, 300).rows;
            expect(rows.map((row) => row.map((cell) => cell?.raw)))
                .toEqual(Array.from({ length: 300 }, (_, row) => [String(row), `text ${row}`]));
            expect(source.read_rows_indexed(0, Array.from({ length: 200 }, (_, i) => 999 - i)).rows
                .map((row) => row[1]?.raw))
                .toEqual(Array.from({ length: 200 }, (_, i) => `text ${999 - i}`));
            const scan = await source.read_raw_columns_async(0, 0, 1000, [1], () => false);
            expect(scan.rows.map((row) => row[0]?.raw)).toEqual(Array.from({ length: 1000 }, (_, row) => `text ${row}`));
            expect(source.row_unreadable(0, 0)).toBe(false);
        } finally {
            source.close();
        }
    });

    it.each(['permissions', 'path replaced by a copy'])(
        'reports a file whose %s changed as changed, never as rows read blank',
        async (change) => {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-parquet-metadata-'));
            const file = path.join(directory, 'rows.parquet');
            fs.writeFileSync(file, writeParquet({
                variables: [
                    { name: 'id', type: 'long', values: Array.from({ length: 1000 }, (_, row) => row) },
                    { name: 'text', type: 'string', values: Array.from({ length: 1000 }, (_, row) => `text ${row}`) },
                ],
            }));
            const source = await FileParquetDataSource.open(file);
            try {
                if (change === 'permissions') fs.chmodSync(file, 0o600);
                else {
                    fs.copyFileSync(file, `${file}.next`);
                    fs.renameSync(`${file}.next`, file);
                }
                // The change time moved: the file is loaded again (the same
                // bytes, silently), not read on with no way to tell a rewrite
                // that kept size and modification time from a chmod.
                stop_reads(64);
                expect(() => source.read_rows(0, 400, 300)).toThrow(SourceFileChangedError);
                expect(source.file_changed()).toBe(true);
            } finally {
                source.close();
                fs.rmSync(directory, { recursive: true, force: true });
            }
        },
    );

    it('keeps windows small where ranges were too large, beside a row too large alone', async () => {
        const source = await text_source();
        try {
            stop_reads(64, 300);
            const window_rows_at = (row: number) =>
                (source as unknown as { window_rows_at(row: number): number }).window_rows_at(row);
            expect(source.read_rows(0, 256, 100).rows[44]).toEqual([null, null]);
            expect(window_rows_at(300)).toBeLessThanOrEqual(64);
            const reopen = vi.spyOn(source as unknown as { reopen_reader(): unknown }, 'reopen_reader');
            (source as unknown as { forget_windows(): void }).forget_windows();
            expect(source.read_rows(0, 299, 3).rows.map((row) => row[0]?.raw ?? null)).toEqual(['299', null, '301']);
            expect(source.read_rows(0, 400, 100).rows.map((row) => row[1]?.raw))
                .toEqual(Array.from({ length: 100 }, (_, i) => `text ${400 + i}`));
            expect(reopen).not.toHaveBeenCalled();
        } finally {
            source.close();
        }
    });

    it('goes back to windows of a text column once a larger read is too large', async () => {
        const source = await ParquetDataSource.create(writeParquet({
            variables: [{ name: 'label', type: 'string', values: Array.from({ length: 8192 }, (_, row) => `label ${row % 7}`) }],
        }));
        try {
            stop_reads(2000);
            const reopen = vi.spyOn(source as unknown as { reopen_reader(): unknown }, 'reopen_reader');
            const scan = await source.read_raw_columns_async(0, 0, 8192, [0], () => false);
            expect(scan.rows.map((row) => row[0]?.raw))
                .toEqual(Array.from({ length: 8192 }, (_, row) => `label ${row % 7}`));
            // On the one read of more than 2,000 rows, and none after it.
            expect(reopen).toHaveBeenCalledTimes(1);
        } finally {
            source.close();
        }
    });

    it('shows a row the reader cannot read even alone blank, and fails a raw read of it', async () => {
        const source = await text_source();
        try {
            stop_reads(Number.POSITIVE_INFINITY, 300);
            const rows = source.read_rows(0, 256, 100).rows;
            expect(rows[44]).toEqual([null, null]);
            expect(source.row_unreadable(0, 300)).toBe(true);
            expect(rows.filter((_, i) => i !== 44).map((row) => row[0]?.raw))
                .toEqual(Array.from({ length: 100 }, (_, i) => String(256 + i)).filter((_, i) => i !== 44));
            expect(source.read_rows_indexed(0, [301, 300]).rows.map((row) => row[1]?.raw ?? null))
                .toEqual(['text 301', null]);
            await expect(source.read_raw_columns_async(0, 0, 1000, [1], () => false))
                .rejects.toThrow(/row 301 is too large to read/u);
            // The row is skipped from now on: windows keep their size, and
            // reading its rows again does not stop a reader.
            const window_rows_at = (row: number) =>
                (source as unknown as { window_rows_at(row: number): number }).window_rows_at(row);
            expect(window_rows_at(300)).toBe(256);
            const reopen = vi.spyOn(source as unknown as { reopen_reader(): unknown }, 'reopen_reader');
            (source as unknown as { forget_windows(): void }).forget_windows();
            expect(source.read_rows(0, 256, 100).rows[44]).toEqual([null, null]);
            expect(source.read_rows(0, 299, 3).rows.map((row) => row[0]?.raw ?? null)).toEqual(['299', null, '301']);
            expect(reopen).not.toHaveBeenCalled();
        } finally {
            source.close();
        }
    });
});

describe('Parquet files changed under an open source', () => {
    let directory: string;
    afterEach(() => {
        if (directory !== undefined) fs.rmSync(directory, { recursive: true, force: true });
    });

    /** Files of the same layout and size for each `revision` (0 or 1): ids from 100000 or 200000. */
    function revision_bytes(revision: number, rows = 1024): Uint8Array {
        return writeParquet({
            variables: [
                { name: 'id', type: 'long', values: Array.from({ length: rows }, (_, row) => (revision + 1) * 100_000 + row) },
                { name: 'region', type: 'string', values: Array.from({ length: rows }, () => `zone${revision}`) },
            ],
        }, { rowGroupSize: 256 });
    }

    /** Write `bytes` over `file` in place, as an exporter does, with a later mtime. */
    function overwrite_in_place(file: string, bytes: Uint8Array): void {
        const fd = fs.openSync(file, 'r+');
        try {
            fs.writeSync(fd, bytes, 0, bytes.length, 0);
            fs.ftruncateSync(fd, bytes.length);
        } finally {
            fs.closeSync(fd);
        }
        // Coarse file-system clocks could leave the write's mtime unchanged.
        const later = new Date(Date.now() + 5_000);
        fs.utimesSync(file, later, later);
    }

    const OPENED_AT = new Date('2026-01-01T00:00:00Z');

    async function open_revision(rows = 1024): Promise<{ file: string; source: FileParquetDataSource }> {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-parquet-revision-'));
        const file = path.join(directory, 'rows.parquet');
        fs.writeFileSync(file, revision_bytes(0, rows));
        // A whole-second time, which a later write can set back exactly.
        fs.utimesSync(file, OPENED_AT, OPENED_AT);
        expect(revision_bytes(1, rows).length).toBe(revision_bytes(0, rows).length);
        return { file, source: await FileParquetDataSource.open(file) };
    }

    it('does not mix a column kept from before a rewrite in place with one read after it', async () => {
        const { file, source } = await open_revision();
        try {
            // The block keeps the ids; the region is read later.
            expect(source.read_columns(0, 0, 10, [0]).rows.map((row) => row[0]?.raw))
                .toEqual(Array.from({ length: 10 }, (_, row) => String(100_000 + row)));
            // A window kept from before the rewrite.
            expect(source.read_columns(0, 20, 5, [0]).rows[0][0]?.raw).toBe('100020');
            overwrite_in_place(file, revision_bytes(1));
            expect(() => source.read_rows(0, 0, 10)).toThrow(SourceFileChangedError);
            expect(source.file_changed()).toBe(true);
            // And keeps refusing: nothing more is served, a kept window included.
            expect(() => source.read_rows(0, 300, 10)).toThrow(SourceFileChangedError);
            expect(() => source.read_columns(0, 20, 5, [0])).toThrow(SourceFileChangedError);
            await expect(source.read_raw_columns_async(0, 0, 10, [0], () => false))
                .rejects.toThrow(SourceFileChangedError);
        } finally {
            source.close();
        }
    });

    it('answers rows read after a rewrite with none, uncached, and asks for the file to be reloaded', async () => {
        const { file, source } = await open_revision(4096);
        const posted: { type: string; rows?: { raw?: unknown }[][] }[] = [];
        const changed = vi.fn();
        const core = new ViewerPanelCore({
            webview: { postMessage: async (message: unknown) => { posted.push(message as never); return true; } },
        } as never, source, { onSourceChanged: changed });
        let seq = 0;
        let next: FileParquetDataSource | undefined;
        const request = async (start: number, count: number) => {
            await core.handle_message({
                type: 'requestRows', sheetIndex: 0, startRow: start, count,
                requestId: `r${++seq}`, generation: core.generation,
            });
            const data = posted.splice(0).filter((message) => message.type === 'rowData');
            expect(data).toHaveLength(1);
            unavailable.push((data[0] as { unavailable?: true }).unavailable === true);
            return data[0].rows!.map((row) => row.map((cell) => cell?.raw));
        };
        const unavailable: boolean[] = [];
        try {
            expect((await request(0, 10))[0]).toEqual(['100000', 'zone0']);
            overwrite_in_place(file, revision_bytes(1, 4096));
            expect(await request(3000, 10)).toEqual([]);
            expect(await request(3000, 10)).toEqual([]);
            // Rows the core kept from before are not served either.
            expect(await request(0, 10)).toEqual([]);
            expect(unavailable).toEqual([false, true, true, true]);
            // Once per source generation, not per request.
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
            // The reload's source serves the file as it is now.
            next = await FileParquetDataSource.open(file);
            expect(core.adopt_source(next).type).not.toBe('refused');
            source.close();
            expect((await request(3000, 2))).toEqual([['203000', 'zone1'], ['203001', 'zone1']]);
            expect((await request(0, 1))).toEqual([['200000', 'zone1']]);
        } finally {
            core.dispose();
            source.close();
            next?.close();
        }
    });

    it('does not mix versions after a rewrite in place that keeps size and modification time', async () => {
        const { file, source } = await open_revision();
        try {
            expect(source.read_columns(0, 0, 1, [0]).rows[0][0]?.raw).toBe('100000');
            const before = fs.statSync(file);
            overwrite_in_place(file, revision_bytes(1));
            fs.utimesSync(file, OPENED_AT, OPENED_AT);
            expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
            expect(() => source.read_rows(0, 0, 1)).toThrow(SourceFileChangedError);
        } finally {
            source.close();
        }
    });

    it('publishes nothing from a read in flight when another read finds the file changed', async () => {
        const { file, source } = await open_revision(4096);
        try {
            const first = source.read_raw_columns_indexed_async(0, [0], [0], () => false);
            overwrite_in_place(file, revision_bytes(1, 4096));
            expect(() => source.read_rows_indexed(0, [3000])).toThrow(SourceFileChangedError);
            await expect(first).rejects.toThrow(SourceFileChangedError);
        } finally {
            source.close();
        }
    });

    function histogram_core(source: FileParquetDataSource) {
        const posted: { type: string; requestId?: string; error?: string }[] = [];
        const changed = vi.fn();
        const core = new ViewerPanelCore({
            webview: { postMessage: async (message: unknown) => { posted.push(message as never); return true; } },
        } as never, source, { onSourceChanged: changed });
        const histogram = (request_id: string) => core.handle_message({
            type: 'requestFilterHistogram', requestId: request_id, sheetIndex: 0, columnIndex: 0,
            sourceGeneration: core.source_generation, generation: core.generation,
        });
        const reply = (request_id: string) => posted.find((message) => message.requestId === request_id);
        return { core, changed, histogram, reply };
    }

    it('serves no kept histogram once the file changed, and asks for the reload', async () => {
        const { file, source } = await open_revision(4096);
        const { core, changed, histogram, reply } = histogram_core(source);
        try {
            await histogram('warm');
            expect(reply('warm')).toMatchObject({ type: 'filterHistogram' });
            expect(reply('warm')).not.toHaveProperty('error');
            overwrite_in_place(file, revision_bytes(1, 4096));
            expect(() => source.read_rows_indexed(0, [3000])).toThrow(SourceFileChangedError);
            await histogram('kept');
            expect(reply('kept')).toMatchObject({ type: 'filterHistogram', error: expect.any(String) });
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
        } finally {
            core.dispose();
            source.close();
        }
    });

    it('publishes no histogram computed while another read found the file changed', async () => {
        const { file, source } = await open_revision(4096);
        const { core, changed, histogram, reply } = histogram_core(source);
        const read = source.read_raw_columns_async.bind(source);
        vi.spyOn(source, 'read_raw_columns_async').mockImplementation(async (...args) => {
            const result = await read(...args);
            // Another read finds the change after the histogram's last read.
            if (args[1] + args[2] >= 4096) {
                overwrite_in_place(file, revision_bytes(1, 4096));
                expect(() => source.read_rows_indexed(0, [3000])).toThrow(SourceFileChangedError);
            }
            return result;
        });
        try {
            await histogram('in-flight');
            expect(reply('in-flight')).toMatchObject({ type: 'filterHistogram', error: expect.any(String) });
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
        } finally {
            core.dispose();
            source.close();
        }
    });

    it('installs no sort from a kept column analysis once the file changed', async () => {
        const { file, source } = await open_revision(4096);
        const { core, changed, reply } = histogram_core(source);
        const sort = (request_id: string, direction: 'asc' | 'desc') => core.handle_message({
            type: 'setTransform', sheetIndex: 0, requestId: request_id,
            generation: core.generation, sourceGeneration: core.source_generation, intent: 'user',
            state: {
                sort: [{ colIndex: 0, direction }],
                filters: [],
                schema: transform_schema_for_sheet(source.meta().sheets[0]),
            },
        });
        try {
            await sort('analysed', 'desc');
            expect(reply('analysed')?.type).toBe('transformInstalled');
            overwrite_in_place(file, revision_bytes(1, 4096));
            expect(() => source.read_rows_indexed(0, [3000])).toThrow(SourceFileChangedError);
            await sort('kept', 'asc');
            expect(reply('kept')?.type).toBe('transformRefused');
            expect(changed.mock.calls).toEqual([[core.source_generation]]);
        } finally {
            core.dispose();
            source.close();
        }
    });

    it('does not report a late failure of a read admitted against a source since replaced', async () => {
        const { file, source } = await open_revision(4096);
        const { core, changed, histogram } = histogram_core(source);
        const read = source.read_raw_columns_async.bind(source);
        let failed!: () => void;
        const failing = new Promise<void>((resolve) => { failed = resolve; });
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        vi.spyOn(source, 'read_raw_columns_async').mockImplementationOnce(async (...args) => {
            // Changed after the histogram was admitted: its read finds it.
            overwrite_in_place(file, revision_bytes(1, 4096));
            try {
                return await read(...args);
            } catch (error) {
                failed();
                await released;
                throw error;
            }
        });
        let next: FileParquetDataSource | undefined;
        try {
            const running = histogram('late');
            await failing;
            next = await FileParquetDataSource.open(file);
            expect(core.adopt_source(next).type).not.toBe('refused');
            release();
            await running;
            expect(changed).not.toHaveBeenCalled();
        } finally {
            release();
            core.dispose();
            source.close();
            next?.close();
        }
    });

    it('opens a new reader only over the file as it was opened', async () => {
        const { file, source } = await open_revision();
        const reopen = () => (source as unknown as { reopen_reader(): { close(): void } | undefined }).reopen_reader();
        try {
            const reader = reopen();
            expect(reader).toBeDefined();
            reader!.close();
            // Rewritten in place keeping its size and modification time: the
            // source is reloaded rather than read on.
            const before = fs.statSync(file);
            overwrite_in_place(file, revision_bytes(1));
            fs.utimesSync(file, OPENED_AT, OPENED_AT);
            const after = fs.statSync(file);
            expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
            expect(reopen).toThrow(SourceFileChangedError);
        } finally {
            source.close();
        }
    });
});

describe('Parquet sparse reads', () => {
    async function mixed_source(): Promise<ParquetDataSource> {
        const rows = 3000;
        return ParquetDataSource.create(writeParquet({
            variables: [
                { name: 'id', type: 'long', values: Array.from({ length: rows }, (_, row) => row) },
                { name: 'name', type: 'string', values: Array.from({ length: rows }, (_, row) => row % 7 === 0 ? null : `name ${row % 50}`) },
                { name: 'big', type: 'int64', values: Array.from({ length: rows }, (_, row) => row % 5 === 0 ? null : 2n ** 60n + BigInt(row)) },
                { name: 'when', type: 'timestamp', unit: 'ms', timeZone: 'Europe/Paris', values: Array.from({ length: rows }, (_, row) => row * 3_600_000) },
            ],
        }, { rowGroupSize: 700 }));
    }

    it('gives sparse, repeated, and reordered rows and columns what contiguous reads give', async () => {
        const source = await mixed_source();
        try {
            const contiguous = source.read_rows(0, 0, 3000).rows;
            const raw = source.read_raw_columns(0, 0, 3000, [0, 1, 2, 3]).rows;
            const rows = [2999, 5, 5, 0, 1400, 701, 699, 2100, 3, 2999];
            expect(strip(source.read_rows_indexed(0, rows).rows))
                .toEqual(strip(rows.map((row) => contiguous[row])));
            expect(strip((await source.read_rows_indexed_async(0, rows, () => false)).rows))
                .toEqual(strip(rows.map((row) => contiguous[row])));
            const columns = [3, 1, 3, 0];
            const sparse = await source.read_raw_columns_indexed_async(0, rows, columns, () => false);
            expect(strip(sparse.rows)).toEqual(strip(rows.map((row) => columns.map((column) => raw[row][column]))));
            const projected = source.read_columns(0, 690, 20, columns).rows;
            expect(strip(projected)).toEqual(strip(contiguous.slice(690, 710).map((row) => columns.map((column) => row[column]))));
            const scan = await source.read_raw_columns_async(0, 10, 2900, columns, () => false);
            expect(strip(scan.rows)).toEqual(strip(raw.slice(10, 2910).map((row) => columns.map((column) => row[column]))));
        } finally {
            source.close();
        }
    });

    it('stops between chunks when cancelled', async () => {
        const source = await mixed_source();
        try {
            let checks = 0;
            const cancel_after_first_read = () => ++checks > 3;
            await expect(source.read_raw_columns_indexed_async(
                0, Array.from({ length: 1000 }, (_, i) => i * 3), [0, 1, 2, 3], cancel_after_first_read,
            )).rejects.toMatchObject({ name: 'AbortError', message: 'Parquet source read was cancelled.' });
            const long = await ParquetDataSource.create(writeParquet({
                variables: [{ name: 'x', values: Array.from({ length: 10_000 }, (_, row) => row) }],
            }));
            checks = 0;
            const reads = spy_read_columns();
            await expect(long.read_raw_columns_async(0, 0, 10_000, [0], cancel_after_first_read))
                .rejects.toMatchObject({ name: 'AbortError' });
            expect(reads).toEqual([{ columns: [0], start: 0, count: 4096 }]);
            long.close();
            checks = 0;
            await expect(source.read_rows_indexed_async(0, [0, 2000, 2999], cancel_after_first_read))
                .rejects.toMatchObject({ name: 'AbortError' });
        } finally {
            source.close();
        }
    });
});

describe('FileParquetDataSource', () => {
    it('hashes the descriptor it reads and detects a rewritten file', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-parquet-'));
        const file = path.join(directory, 'x.parquet');
        try {
            fs.writeFileSync(file, writeParquet({ variables: [{ name: 'x', values: [1, 2, 3] }] }));
            const observed = await FileParquetDataSource.open_observed(file);
            try {
                expect(observed.digest).toMatch(/^[0-9a-f]{64}$/u);
                expect(observed.size).toBe(fs.statSync(file).size);
                await expect(observed.source.physical_content_matches(observed.digest, () => false))
                    .resolves.toBe(true);
                const replacement = path.join(directory, 'y.parquet');
                fs.writeFileSync(replacement, writeParquet({ variables: [{ name: 'x', values: [1, 2, 4] }] }));
                fs.renameSync(replacement, file);
                await expect(observed.source.physical_content_matches(observed.digest, () => false))
                    .resolves.toBe(false);
            } finally {
                observed.source.close();
            }
            await expect(FileParquetDataSource.open_observed(file, true, () => true))
                .rejects.toMatchObject({ name: 'AbortError' });
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    it('matches the buffered source', async () => {
        const file = path.join(FIXTURES, 'fastparquet_default.parquet');
        const disk = await FileParquetDataSource.open(file);
        const buffered = await ParquetDataSource.create(new Uint8Array(fs.readFileSync(file)));
        try {
            expect(disk.meta()).toEqual(buffered.meta());
            expect(strip(disk.read_rows(0, 0, 600).rows)).toEqual(strip(buffered.read_rows(0, 0, 600).rows));
        } finally {
            disk.close();
            buffered.close();
        }
    });
});
