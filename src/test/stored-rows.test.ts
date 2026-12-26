import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MISSING, writeDta, type MissingName } from '@jbearak/dta-parser';
import { writeParquet } from 'dta-parser-1.1';
import { ParquetReader } from 'pqparser';
import { CsvDataSource } from '../data-source/csv-source';
import { DtaDataSource } from '../data-source/dta-source';
import { FileDtaDataSource } from '../data-source/file-dta-source';
import { FileParquetDataSource } from '../data-source/file-parquet-source';
import type { DataSource, StoredColumn } from '../data-source/interface';
import { ParquetDataSource } from '../data-source/parquet-source';
import { SourceFileChangedError } from '../data-source/source-file';
import type { SheetPairing } from '../diff-compare/compare-source';
import {
    ABSENT,
    AlignmentCancelledError,
    align_sheet,
    type AlignSheetOptions,
    type SheetAlignment,
} from '../diff-compare/row-alignment';
import { RowRecords } from '../diff-compare/row-records';
import { stored_row_pair, type StoredRowPair } from '../diff-compare/stored-rows';

const matched: Extract<SheetPairing, { status: 'matched' }> = {
    status: 'matched', name: 'Sheet1', modifiedIndex: 0, originalIndex: 0,
};

afterEach(() => { vi.restoreAllMocks(); });

const csv = (text: string | Uint8Array, delimiter: ',' | '\t' = ',', firstRowIsHeader = false) =>
    new CsvDataSource(
        typeof text === 'string' ? Buffer.from(text) : text, delimiter, 1_000_000, { firstRowIsHeader },
    );

type ParquetVariables = Parameters<typeof writeParquet>[0]['variables'];
const parquet = (variables: ParquetVariables, rowGroupSize?: number) =>
    ParquetDataSource.create(writeParquet({ variables }, rowGroupSize === undefined ? {} : { rowGroupSize }));

type StataVariables = Parameters<typeof writeDta>[0]['variables'];
const stata = (variables: StataVariables) => DtaDataSource.create(writeDta({ variables }));

/** The source with only its raw cells to compare by. */
function raw_cells_only(source: DataSource): DataSource {
    return new Proxy(source, {
        get(target, property) {
            if (property === 'stored_rows') return undefined;
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

/** Align as stored and by raw cells; both must say the same. */
async function align_both_ways(
    original: DataSource,
    modified: DataSource,
    options?: AlignSheetOptions,
): Promise<SheetAlignment> {
    const stored = await align_sheet(original, modified, matched, options);
    expect(stored).toEqual(
        await align_sheet(raw_cells_only(original), raw_cells_only(modified), matched, options),
    );
    return stored;
}

/** One row of cells on each side: how many differ. */
async function differences(original: DataSource, modified: DataSource): Promise<number> {
    expect(stored_row_pair(original, modified, matched)).toBeDefined();
    const alignment = await align_both_ways(original, modified);
    expect(alignment.rows).toEqual([{ original: 0, modified: 0 }]);
    return alignment.changedCells;
}

const shape = (alignment: SheetAlignment): string[] => alignment.rows.map((row) =>
    `${row.original === ABSENT ? '-' : row.original},${row.modified === ABSENT ? '-' : row.modified}`);

/** Seeded, so that a failure can be run again. */
function random_numbers(seed: number): (below: number) => number {
    let state = seed;
    return (below) => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
    };
}

function shuffled(count: number): number[] {
    const random = random_numbers(count);
    const order = Array.from({ length: count }, (_, i) => i);
    for (let i = count - 1; i > 0; i--) {
        const j = random(i + 1);
        [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
}

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
/** Memory in use after full collections: what is still reachable. */
const used = () => {
    gc();
    gc();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
};

describe('stored CSV rows', () => {
    it.each([
        ['quoted against unquoted text', '"a",b', 'a,"b"', 0],
        ['one that holds the delimiter', '"a,b",c', '"a,b","c"', 0],
        ['one that holds it against two cells', '"a,b"', 'a,b', 2],
        ['one that holds a doubled quote', '"say ""hi""",x', '"say ""hi""","x"', 0],
        ['a quote inside unquoted text', 'a"b,x', '"a""b",x', 0],
        ['text after a closing quote', '"a"b,x', 'ab,x', 0],
        ['line ends in a cell', '"a\nb",x', '"a\nb","x"', 0],
        ['a different line end in a cell', '"a\nb",x', '"a\r\nb",x', 1],
        ['trailing empty cells', 'a,b,,', 'a,b', 0],
        ['trailing quoted empty cells', 'a,"",""', 'a', 0],
        ['an empty cell before the last', 'a,,b', 'a,b,', 2],
        ['rows of different width', 'a', 'a,b,c', 2],
        ['only empty cells', ',,,', '""', 0],
        ['a space against nothing', ' ', '""', 1],
        ['numbers that only look the same', '1.0', '1', 1],
        ['text past one byte a character', 'é,日本', '"é",日本', 0],
        ['a line end', 'a,b\r\n', 'a,b\n', 0],
        ['a lone CR line end', 'a,"b"\r', 'a,b', 0],
        ['a byte-order mark', '\uFEFFa,"b"', 'a,b', 0],
        ['a byte-order mark in a later cell', 'a,\uFEFFb', 'a,b', 1],
    ])('compares %s', async (_name, original, modified, expected) => {
        expect(await differences(csv(original), csv(modified))).toBe(expected);
        expect(await differences(csv(modified), csv(original))).toBe(expected);
    });

    it('gives a turn as soon for rows that are long on either side, and counts the same', () => {
        const rows = 2048;
        const [short, long] = [csv('a\n'.repeat(rows)), csv(`${'a'.repeat(4096)}\n`.repeat(rows))];
        const every = Uint32Array.from({ length: rows }, (_, row) => row);
        for (const [original, modified, expected] of [[short, long, 1], [long, short, 1], [long, long, 0]] as const) {
            const counts = new Uint32Array(rows);
            let turns = 0;
            for (const _ of stored_row_pair(original, modified, matched)!.count_differences(every, every, counts)) turns++;
            // 8 MB on one side or both, in turns of about 1 MB.
            expect(turns).toBeGreaterThanOrEqual(7);
            expect(new Set(counts)).toEqual(new Set([expected]));
        }
    });

    it('leaves the header row out', async () => {
        const alignment = await align_both_ways(
            csv('id,name\n1,a\n2,b\n', ',', true), csv('id,label\n1,a\n2,b\n', ',', true),
        );
        expect(alignment).toMatchObject({ changedCells: 0, addedRows: 0, deletedRows: 0 });
        expect(alignment.rows).toHaveLength(2);
    });

    it.each([
        ['bytes that are not UTF-8', Buffer.from([0x61, 0xff, 0x0a]), Buffer.from([0x61, 0xfe, 0x0a]), 0],
        ['a quoted field that never closes', Buffer.from('a,"b\n'), Buffer.from('a,"b'), 1],
    ])('reads %s as raw cells', async (_name, original, modified, expected) => {
        // Both files' first rows show U+FFFD; the second pair differs by a line end.
        const [left, right] = [csv(original), csv(modified)];
        expect(stored_row_pair(left, right, matched)).toBeUndefined();
        expect(await align_both_ways(left, right)).toMatchObject({ changedCells: expected });
    });

    it('reads files with different delimiters as raw cells', async () => {
        const [left, right] = [csv('a,b\n'), csv('a\tb\n', '\t')];
        expect(stored_row_pair(left, right, matched)).toBeUndefined();
        expect(await align_both_ways(left, right)).toMatchObject({ changedCells: 0 });
    });

    it('makes no cell objects', async () => {
        const lines = Array.from({ length: 5000 }, (_, i) => `${i},row ${i},"x, ${i}"`);
        const changed = lines.slice();
        changed[2500] = '2500,edited,"x, 2500"';
        changed.splice(10, 1);
        const reads = [
            vi.spyOn(CsvDataSource.prototype, 'read_rows'),
            vi.spyOn(CsvDataSource.prototype, 'read_rows_indexed'),
            vi.spyOn(CsvDataSource.prototype, 'read_columns'),
        ];
        const alignment = await align_sheet(csv(lines.join('\n')), csv(changed.join('\n')), matched);
        expect(alignment).toMatchObject({ deletedRows: 1, addedRows: 0, changedCells: 1 });
        for (const read of reads) expect(read).not.toHaveBeenCalled();
    });
});

describe('stored table rows', () => {
    const missing = (name: MissingName) => MISSING[name];
    const numbers = (...values: (number | null)[]) => ({
        name: 'x', type: 'double' as const, values: values as number[],
    });
    const text = (...values: (string | null)[]) => ({ name: 's', type: 'string' as const, values });
    const integers = (...values: (bigint | null)[]) => ({ name: 'i', type: 'int64' as const, values });

    it.each<[string, ParquetVariables, ParquetVariables, number]>([
        ['a null against an empty string', [text(null)], [text('')], 1],
        ['two nulls', [text(null)], [text(null)], 0],
        ['a null number against a null string', [numbers(null)], [text(null)], 1],
        ['0 against -0', [numbers(0)], [numbers(-0)], 0],
        ['two NaNs', [numbers(NaN)], [numbers(NaN)], 0],
        ['a NaN against a null', [numbers(NaN)], [numbers(null)], 1],
        ['nearly the same number', [numbers(0.1 + 0.2)], [numbers(0.3)], 1],
        ['a number against its text', [numbers(1.5)], [text('1.5')], 0],
        ['a number against other text', [numbers(1)], [text('1.0')], 1],
        ['a null against the text .', [numbers(null)], [text('.')], 1],
        ['a 64-bit integer against a number', [integers(5n)], [numbers(5)], 0],
        ['64-bit integers past 2^53', [integers(2n ** 60n)], [integers(2n ** 60n + 1n)], 1],
        ['an empty string against no column', [numbers(1), text('')], [numbers(1)], 0],
        ['a null against no column', [numbers(1), text(null)], [numbers(1)], 1],
        ['a null number against no column', [text('a'), numbers(null)], [text('a')], 1],
        ['bytes', [{ name: 'b', type: 'binary', values: [new Uint8Array([1, 2])] }],
            [{ name: 'b', type: 'binary', values: [new Uint8Array([1, 2])] }], 0],
        ['bytes against others', [{ name: 'b', type: 'binary', values: [new Uint8Array([1, 2])] }],
            [{ name: 'b', type: 'binary', values: [new Uint8Array([1, 3])] }], 1],
        ['bytes against the text they spell', [{ name: 'b', type: 'binary', values: [new Uint8Array([0x61])] }],
            [text('a')], 1],
    ])('compares %s in Parquet', async (_name, original, modified, expected) => {
        expect(await differences(await parquet(original), await parquet(modified))).toBe(expected);
        expect(await differences(await parquet(modified), await parquet(original))).toBe(expected);
    });

    it('compares Stata missing values by their codes, also with Parquet', async () => {
        const one = (value: number | ReturnType<typeof missing>) =>
            stata([{ name: 'x', type: 'double', values: [value] as number[] }]);
        expect(await differences(await one(missing('.')), await one(missing('.')))).toBe(0);
        expect(await differences(await one(missing('.')), await one(missing('.a')))).toBe(1);
        expect(await differences(await one(missing('.a')), await one(1))).toBe(1);
        expect(await differences(await one(missing('.')), await parquet([numbers(null)]))).toBe(0);
        expect(await differences(await one(missing('.b')), await parquet([numbers(null)]))).toBe(1);
    });

    it('tells rows of a few small whole numbers apart by their hashes', async () => {
        const [rows, columns] = [100_000, 9];
        const random = random_numbers(11);
        const values = Array.from({ length: columns }, () => Array.from({ length: rows }, () => random(11) - 5));
        const answers = await parquet(values.map((of, i) => ({ name: `x${i}`, type: 'long', values: of })));
        const hashes = { a: new Int32Array(rows), b: new Int32Array(rows) };
        for (const _ of stored_row_pair(answers, answers, matched)!.hash_rows('original', 0, rows, hashes, 0));
        const [seen, different] = [new Set<string>(), new Set<string>()];
        for (let row = 0; row < rows; row++) {
            seen.add(`${hashes.a[row]},${hashes.b[row]}`);
            different.add(values.map((of) => of[row]).join());
        }
        expect(seen.size).toBe(different.size);
    });

    it('compares Stata strings and strLs by their text', async () => {
        const fixed = await stata([{ name: 's', type: 'str8', values: ['one', '', 'two'] }]);
        const long = await stata([{ name: 's', type: 'strL', values: ['one', '', 'TWO'] }]);
        expect(await align_both_ways(fixed, long)).toMatchObject({ changedCells: 1, changedRowIndices: [2] });
    });

    it('pairs the columns of files that keep them in different orders of reads', async () => {
        // Text the footer gives no size for is read after the numbers. The same
        // text in plain chunks is read with them.
        const labels = Array.from({ length: 600 }, (_, i) => `label ${i % 5} ${i < 300 ? '' : i}`);
        const variables = (rows: number[]): ParquetVariables => [
            { name: 's', type: 'string', values: rows.map((row) => labels[row]) },
            { name: 'x', type: 'double', values: rows },
        ];
        const all = Array.from({ length: 600 }, (_, i) => i);
        const original = await parquet(variables(all), 300);
        const modified = await parquet(variables(all.filter((row) => row !== 450)));
        expect(await align_both_ways(original, modified)).toMatchObject({
            deletedRows: 1, addedRows: 0, changedCells: 0,
        });
    });

    it('fails as a raw read does on a value too large to read', async () => {
        const bytes = writeParquet({
            variables: [{ name: 's', type: 'string', values: ['a', 'x'.repeat(17 * 1024 * 1024)] }],
        });
        const [original, modified] = [await ParquetDataSource.create(bytes), await ParquetDataSource.create(bytes)];
        await expect(align_sheet(original, modified, matched)).rejects.toThrow(/too large to show safely/u);
        await expect(align_sheet(raw_cells_only(original), raw_cells_only(modified), matched))
            .rejects.toThrow(/too large to show safely/u);
    });
});

describe('reads of an alignment', () => {
    /** Rows of two levels in groups of 1,000, from `start` on of 20,000 characters each. */
    const categorical_levels = (start: number) => writeParquet({ variables: [{
        name: 's', type: 'categorical', levels: ['a', 'b', 'x'.repeat(20_000), 'y'.repeat(20_000)],
        values: Array.from({ length: 8000 }, (_, row) => row % 2 + (row < start ? 0 : 2)),
    }] }, { rowGroupSize: 1000 });

    it('reads each Parquet page range about twice, however the text is stored', async () => {
        const rows = 40_000;
        const variables = (edited: number): ParquetVariables => [
            { name: 'x', type: 'double', values: Array.from({ length: rows }, (_, i) => i) },
            { name: 's', type: 'string', values: Array.from({ length: rows }, (_, i) => i === edited ? 'edited' : `label ${i % 9}`) },
        ];
        const original = await parquet(variables(-1));
        const modified = await parquet(variables(rows / 2));
        const read = vi.spyOn(ParquetReader.prototype, 'readColumns');
        const alignment = await align_sheet(original, modified, matched);
        expect(alignment).toMatchObject({ changedCells: 1, changedRowIndices: [rows / 2] });
        // Three stretches of rows, twice, for each side and column, and a few
        // short reads at first. By raw cells it takes over 600.
        expect(read.mock.calls.length).toBeLessThan(40);
        const cells = read.mock.calls.reduce((sum, [columns, range]) => sum + columns.length * range!.count!, 0);
        expect(cells).toBe(2 * 2 * 2 * rows);
    });

    // Both hold more than one read may take, so the column is read alone.
    it.each([[9000, 1000], [300, 30_000]])('reads more than 256 rows each time it decodes %i levels of a categorical column', async (count, length) => {
        const rows = 8000;
        const levels = Array.from({ length: count }, (_, level) => `${level} `.padEnd(length, 'x'));
        const column = (edited: number): ParquetVariables => [{
            name: 's', type: 'categorical', levels,
            values: Array.from({ length: rows }, (_, row) => row === edited ? count - 1 : row % (count - 1)),
        }];
        const [original, modified] = [await parquet(column(-1)), await parquet(column(rows / 2))];
        const read = vi.spyOn(ParquetReader.prototype, 'readColumns');
        const alignment = await align_sheet(original, modified, matched);
        expect(alignment).toMatchObject({ changedCells: 1, changedRowIndices: [rows / 2] });
        // However long the levels are: the rows of one read share them.
        const counts = read.mock.calls.map(([, range]) => range!.count!);
        expect(counts[0]).toBe(256);
        expect(Math.max(...counts)).toBe(rows);
    });

    // In a read over several row groups the reader copies the level of every row.
    it.each([
        ['from the first row', 0, () => categorical_levels(0)],
        ['further down', 5000, () => categorical_levels(5000)],
        // The other files list all their levels at the start. This one, by pyarrow, has each row group's own.
        ['further down, in a file that does not say so', 5000, () => fs.readFileSync(path.join(__dirname, 'fixtures/parquet-categorical/levels_by_row_group.parquet'))],
    ])('takes few rows across row groups where long levels start %s', async (_where, start, file) => {
        const bytes = file();
        const [original, modified] = [await ParquetDataSource.create(bytes), await ParquetDataSource.create(bytes)];
        const read = vi.spyOn(ParquetReader.prototype, 'readColumns');
        expect(await align_sheet(original, modified, matched)).toMatchObject({ changedCells: 0 });
        const group = (row: number) => Math.floor(row / 1000);
        const reads = read.mock.calls.map(([, range]) => ({ first: range!.start!, last: range!.start! + range!.count! - 1 }));
        const copied = reads.map(({ first, last }) => group(first) === group(last) ? 0 : Math.max(0, last + 1 - Math.max(first, start)));
        expect(Math.max(...copied)).toBeLessThanOrEqual(256);
        expect(Math.max(...reads.map(({ first, last }) => last + 1 - first))).toBeGreaterThan(700);
    });

    it('reads few rows at a time of a wide Stata table with a strL, which each may repeat', async () => {
        const rows = 600;
        const narrow = { name: 's', type: 'strL', values: Array<string>(rows).fill('a') } as const;
        const bytes = Array.from({ length: 255 }, (_, i) => ({ name: `v${i}`, type: 'byte' as const, values: Array<number>(rows).fill(1) }));
        const most = async (variables: StataVariables) => {
            const stored = (await stata(variables)).stored_rows(0);
            if (stored.kind !== 'table') throw new Error('not a table');
            return Math.max(...[...stored.parts(0, rows)].map((part) => part.count));
        };
        expect(await most([narrow, ...bytes])).toBe(256);
        expect(await most([narrow])).toBe(512);
        expect(await most(bytes)).toBe(rows);
    });

    it('reads fewer rows when the text of a Stata table is too much for one read', async () => {
        const rows = 700;
        const file = (edited: number) => stata([{
            name: 's', type: 'strL', values: Array.from({ length: rows }, (_, row) => row === edited ? 'edited' : `text ${row % 5}`),
        }]);
        const [original, modified] = [await file(-1), await file(650)];
        const { decode } = DtaDataSource.prototype as unknown as { decode(columns: number[], start: number, count: number): unknown };
        const counts: number[] = [];
        // From row 300 on every row repeats the longest text there may be.
        vi.spyOn(DtaDataSource.prototype as unknown as { decode: typeof decode }, 'decode').mockImplementation(function (this: unknown, columns, start, count) {
            if (Math.min(count, start + count - 300) > 100) {
                throw new Error('Could not read Stata file', { cause: Object.assign(new Error('read fewer rows'), { code: 'DTA_TOO_LARGE' }) });
            }
            counts.push(count);
            return decode.call(this, columns, start, count);
        });
        expect(await align_sheet(original, modified, matched)).toMatchObject({ changedCells: 1, changedRowIndices: [650] });
        expect(Math.max(...counts)).toBeGreaterThan(200);
    });

    it('lets go of the text of rows that were too many to compare at once', async () => {
        const rows = 2000;
        const text = (row: number) => `${row} `.padEnd(5000, 'x');
        const column = { name: 's', type: 'string', values: Array.from({ length: rows }, (_, row) => text(row)) } as const;
        const pair = stored_row_pair(await parquet([column]), await parquet([column]), matched)!;
        const every = Uint32Array.from({ length: rows }, (_, row) => row);
        const comparing = pair.count_differences(every, every, new Uint32Array(rows));
        let step = comparing.next();
        while (!step.done) step = comparing.next();
        expect(step.value).toBe(false);
        expect(pair.rows_per_comparison).toBe(rows / 2);
        const [held] = (pair as unknown as { held: { values: string[] }[] }).held;
        expect(held.values.some((value) => value !== undefined && value !== '')).toBe(false);
    });

    it('stops copying long texts at the most it keeps', async () => {
        const [rows, long] = [16_384, 30_000];
        const levels = ['x'.repeat(long), 'y'.repeat(long)];
        const column = (count: number): ParquetVariables => [{
            name: 's', type: 'categorical', levels, values: Array.from({ length: count }, (_, row) => row % 2),
        }];
        const pair = stored_row_pair(await parquet(column(rows)), await parquet(column(rows / 8)), matched)!;
        const few = Uint32Array.from({ length: rows / 8 }, (_, i) => i * 8);
        const text = vi.spyOn(String.prototype, 'slice');
        const counting = pair.count_differences(few, Uint32Array.from(few, (row) => row / 8), new Uint32Array(few.length));
        let step = counting.next();
        while (!step.done) step = counting.next();
        const copied = text.mock.results.reduce((sum, { value }) => sum + (value as string).length, 0);
        text.mockRestore();
        expect(step.value).toBe(false);
        // All of them are 60 million characters.
        expect(copied).toBeLessThan(5_000_000);
    });

    it('keeps the short texts it compares without the long ones read with them', async () => {
        const [rows, long] = [2000, 20_000];
        const short = (row: number) => `${row}`.padEnd(18, 's');
        const column = (values: string[]): ParquetVariables => [{ name: 's', type: 'string', values }];
        const every_other = await parquet(column(Array.from({ length: 2 * rows }, (_, row) => (
            row % 2 ? `${row}`.padEnd(long, 'a') : short(row / 2)
        ))), 128);
        const pair = stored_row_pair(every_other, await parquet(column(Array.from({ length: rows }, (_, row) => short(row)))), matched)!;
        const [left, right] = [2, 1].map((step) => Uint32Array.from({ length: rows }, (_, i) => i * step));
        const counts = new Uint32Array(rows);
        const before = used();
        const counting = pair.count_differences(left, right, counts);
        let step = counting.next();
        while (!step.done) step = counting.next();
        expect([step.value, counts.some((count) => count !== 0)]).toEqual([true, false]);
        // The short texts are 36 KB; the long ones 40 MB.
        expect(used() - before).toBeLessThan(5_000_000);
    });

    it('compares long repeated text a part at a time', async () => {
        const long = 'x'.repeat(100_000);
        const labels = (count: number) => Array.from({ length: count }, (_, i) => i % 2 ? long : `${long}y`);
        const original = await parquet([{ name: 's', type: 'string', values: labels(1000) }]);
        const modified = await parquet([{ name: 's', type: 'string', values: [...labels(999), 'z'] }]);
        const pair = stored_row_pair(original, modified, matched)!;
        const rows = Uint32Array.from({ length: 1000 }, (_, i) => i);
        const compared = (count: number) => {
            const counting = pair.count_differences(rows.subarray(0, count), rows.subarray(0, count), new Uint32Array(count));
            let step = counting.next();
            while (!step.done) step = counting.next();
            return step.value;
        };
        // 100 MB of characters is refused, 3 MB is not.
        expect(compared(1000)).toBe(false);
        expect(compared(30)).toBe(true);
        expect(await align_sheet(original, modified, matched)).toMatchObject({
            changedCells: 1, changedRowIndices: [999],
        });
    });

    it('does not take two rows for equal because their hashes are', async () => {
        // Found by search: as the first column's only value, both hash alike.
        const [value, impostor] = [100.00000000027804, 3.7435869513162285e+221];
        const column = (...values: number[]): ParquetVariables => [{ name: 'x', type: 'double', values }];
        const original = await parquet(column(1, value, 2));
        const modified = await parquet(column(1, impostor, 2));
        const hashes = { a: new Int32Array(6), b: new Int32Array(6) };
        const pair = stored_row_pair(original, modified, matched)!;
        for (const _ of pair.hash_rows('original', 0, 3, hashes, 0));
        for (const _ of pair.hash_rows('modified', 0, 3, hashes, 3));
        expect([hashes.a[1], hashes.b[1]]).toEqual([hashes.a[4], hashes.b[4]]);
        expect(await align_both_ways(original, modified)).toMatchObject({
            changedCells: 1, changedRowIndices: [1], degraded: false,
        });
        // Nor for a row that moved.
        const moved = await parquet(column(impostor, 1, 2));
        expect(await align_both_ways(original, moved)).toMatchObject({ movedRowIndices: [] });
    });
});

describe('moved rows scattered over a table', () => {
    const columns = 250;
    /** So wide that 1,398 rows are compared at a time. Row `edited` differs in one cell from what it is elsewhere. */
    const wide = (rows: readonly number[], edited = -1): ParquetVariables =>
        Array.from({ length: columns }, (_, column) => ({
            name: `c${column}`,
            type: 'string',
            values: rows.map((row) => row === edited && column === 200 ? 'edited' : `${column === 0 ? row : row % 7}`),
        }));
    const all = (count: number) => Array.from({ length: count }, (_, i) => i);
    const same_rows = (pair: StoredRowPair, order: readonly number[]) => {
        const comparing = pair.same_rows(Uint32Array.from(order), Uint32Array.from(all(order.length)));
        let step = comparing.next();
        while (!step.done) step = comparing.next();
        return step.value;
    };

    it.each([4500, 9000])('are compared in the same number of reads, here among %i rows', async (rows) => {
        const order = shuffled(rows);
        const [original, modified] = [await parquet(wide(all(rows))), await parquet(wide(order))];
        const cells = new Map<ParquetReader, number>();
        const read_columns = ParquetReader.prototype.readColumns;
        vi.spyOn(ParquetReader.prototype, 'readColumns').mockImplementation(function (this: ParquetReader, which, range) {
            cells.set(this, (cells.get(this) ?? 0) + which!.length * range!.count!);
            return read_columns.call(this, which, range);
        });
        const alignment = await align_sheet(original, modified, matched, { maxEditDistance: 16 });
        expect(alignment).toMatchObject({ degraded: false, changedCells: 0, deletedRows: 0, addedRows: 0 });
        expect(alignment.movedRowIndices.length).toBeGreaterThan(rows / 2);
        // Once to hash the rows, and once to compare them.
        expect([...cells.values()].map((count) => count / (rows * columns))).toEqual([
            expect.closeTo(2, 1), expect.closeTo(2, 1),
        ]);
    });

    it.each([
        ['cells', 1000, false],
        ['digests', 4500, true],
    ])('are the same only when every cell is, compared by their %s', async (_by, rows, digested) => {
        const digest = vi.spyOn(RowRecords.prototype, 'digest');
        const order = shuffled(rows);
        const original = await parquet(wide(all(rows)));
        const pair = (edited?: number) => async () =>
            stored_row_pair(original, await parquet(wide(order, edited)), matched)!;
        expect(same_rows(await pair()(), order)).toBe(true);
        expect(same_rows(await pair(order[rows - 1])(), order)).toBe(false);
        expect(digest.mock.calls.length > 0).toBe(digested);
    });

    it('are digested alike exactly where their cells are equal', () => {
        const text = (...values: string[]): StoredColumn => ({ kind: 'text', values });
        const number = (value: number, missing = 0): StoredColumn =>
            ({ kind: 'number', values: Float64Array.of(value), missing: Uint8Array.of(missing) });
        const bytes = (...values: number[]): StoredColumn => ({ kind: 'text', values: [Uint8Array.from(values)] });
        const digest = (column: 'number' | 'cell', values: StoredColumn) => {
            const records = new RowRecords([column], 1024, 1);
            records.clear(1);
            const part = { column: 0, at: 0, count: 1, values };
            for (const _ of records.add({ part, sorted: Uint32Array.of(0), from: 0, to: 1, shift: 0 }, 0));
            return records.digest(0);
        };
        // Those on one line are equal to one another and to none on another.
        const cells: StoredColumn[][] = [
            [text('')],
            [text('1'), number(1), { kind: 'bigint', values: BigInt64Array.of(1n), missing: Uint8Array.of(0) }],
            [text('0'), number(0), number(-0)],
            [text('NaN'), number(NaN)],
            [{ kind: 'text', values: [''], nulls: Uint8Array.of(1) }],
            [number(0, 1)], [number(1, 2)],
            [text('x'.repeat(30))], [text('x'.repeat(31))], [text('x'.repeat(32))], [text(`${'x'.repeat(31)}y`)],
            [text('\0')], [text('\0\0')],
            [text('é')], [text('Ã©')], [text('日')], [text('å')], [text('\ud800')], [text('\udfff')], [text('\ufffd')],
            [bytes()], [bytes(0x31)], [bytes(0x31, 0)],
        ];
        const numbers: StoredColumn[][] = [
            [number(0), number(-0)], [number(1)], [number(NaN)], [number(NaN, 1), number(0, 1)], [number(5, 2)],
        ];
        for (const [column, lines] of [['cell', cells], ['number', numbers]] as const) {
            const digests = lines.map((line) => new Set(line.map((values) => digest(column, values))));
            expect(digests.map((line) => line.size)).toEqual(lines.map(() => 1));
            expect(new Set(digests.flatMap((line) => [...line])).size).toBe(lines.length);
        }
    });
});

describe('rows the shortest diff cannot place', () => {
    // A small limit stands in for a large file.
    const limit = { maxEditDistance: 16 };
    const lines = Array.from({ length: 3000 }, (_, i) => `${i},row ${i}`);

    it('finds every row deleted from a file that lost a tenth of them', async () => {
        const kept = lines.filter((_, i) => i % 10 !== 3);
        const alignment = await align_sheet(csv(lines.join('\n')), csv(kept.join('\n')), matched, limit);
        expect(alignment).toMatchObject({
            degraded: false, deletedRows: 300, addedRows: 0, changedCells: 0,
            movedRowIndices: [], moveSearchTruncated: false,
        });
        expect(shape(alignment).slice(0, 5)).toEqual(['0,0', '1,1', '2,2', '3,-', '4,3']);
    });

    it('reports a file in another order as moved rows, and no row as changed', async () => {
        const order = shuffled(lines.length);
        const alignment = await align_sheet(
            csv(lines.join('\n')), csv(order.map((row) => lines[row]).join('\n')), matched, limit,
        );
        expect(alignment).toMatchObject({
            degraded: false, deletedRows: 0, addedRows: 0, changedCells: 0, moveSearchTruncated: false,
        });
        expect(alignment.rows.map((row) => row.modified)).toEqual(order.map((_, i) => i));
        expect(alignment.rows.map((row) => row.original)).toEqual(order);
        // The rows that did not move keep their order, as many as can.
        const moved = new Set(alignment.movedRowIndices);
        const stayed = order.filter((_, i) => !moved.has(i));
        expect(stayed).toEqual([...stayed].sort((a, b) => a - b));
        expect(stayed.length).toBeGreaterThan(50);
    });

    it('pairs an edited row in its place among moved, deleted and added ones', async () => {
        const modified = [...lines.slice(100, 1000), ...lines.slice(0, 100), ...lines.slice(1000)];
        modified[500] = '600,edited';
        modified.splice(2000, 1);
        modified.splice(2500, 0, 'new,row');
        const alignment = await align_sheet(
            csv(lines.join('\n')), csv(modified.join('\n')), matched, limit,
        );
        expect(alignment).toMatchObject({
            degraded: false, deletedRows: 1, addedRows: 1, changedCells: 1, moveSearchTruncated: false,
        });
        expect(alignment.movedRowIndices).toHaveLength(100);
        const changed = alignment.rows[alignment.changedRowIndices[0]];
        expect(changed).toEqual({ original: 600, modified: 500 });
        // Every row of each side once, the modified side's in order.
        const sides = (side: 'original' | 'modified') =>
            alignment.rows.map((row) => row[side]).filter((row) => row !== ABSENT);
        expect(sides('modified')).toEqual(modified.map((_, i) => i));
        expect(sides('original').sort((a, b) => a - b)).toEqual(lines.map((_, i) => i));
    });

    it('keeps repeated rows between two that stay in place', async () => {
        const original = Array.from({ length: 600 }, (_, i) => i % 3 === 0 ? `once ${i}` : 'again');
        const modified = original.filter((_, i) => i % 30 !== 1);
        const alignment = await align_sheet(
            csv(original.join('\n')), csv(modified.join('\n')), matched, limit,
        );
        expect(alignment).toMatchObject({
            degraded: false, deletedRows: 20, addedRows: 0, changedCells: 0, movedRowIndices: [],
        });
    });

    it.each([
        ['each twice', 'A', (i: number) => `again ${i >> 1}`],
        // The first of the rows equal to `no` is another on each side.
        ['two kinds in turn, one of them the row that moved', 'no', (i: number) => i % 2 ? 'no' : 'yes'],
    ])('keeps many repeated rows in place between two that changed places: %s', async (_name, first, row) => {
        const repeated = Array.from({ length: 400 }, (_, i) => row(i));
        const alignment = await align_sheet(
            csv([first, ...repeated, 'B'].join('\n')),
            csv(['B', ...repeated, first, ...lines.slice(0, 50)].join('\n')), matched, limit,
        );
        expect(alignment).toMatchObject({
            degraded: false, deletedRows: 0, addedRows: 50, changedCells: 0, movedRowIndices: [0, 401],
        });
        expect(shape(alignment).slice(0, 2)).toEqual(['401,0', '1,1']);
        expect(shape(alignment).slice(400, 403)).toEqual(['400,400', '0,401', '-,402']);
    });

    it('searches among repeated rows only for as long as the diff would have', async () => {
        const random = random_numbers(5);
        const original = lines.map((line, i) => i % 4 ? `again ${random(40)}` : line);
        const modified = shuffled(lines.length).map((row) => original[row]);
        const place = (rows: string[]) => align_sheet(
            csv(original.join('\n')), csv(rows.join('\n')), matched, { maxEditDistance: 1000 },
        );
        expect(await place(modified)).toMatchObject({ degraded: false, changedCells: 0 });
        // With so many fewer rows the diff ends before it searches.
        expect(await place(modified.slice(1001))).toMatchObject({ degraded: true, movedRowIndices: [] });
    });

    it('still compares files that share few rows by position, and says so', async () => {
        const other = lines.map((line, i) => i % 3 === 0 ? line : `${line} changed`);
        const alignment = await align_sheet(csv(lines.join('\n')), csv(other.join('\n')), matched, limit);
        expect(alignment).toMatchObject({
            degraded: true, movedRowIndices: [], moveSearchTruncated: false, changedCells: 2000,
        });
        expect(shape(alignment).slice(0, 3)).toEqual(['0,0', '1,1', '2,2']);
    });

    it('takes any number of rows added or deleted in one place', async () => {
        const [some, all] = [csv(lines.slice(0, 1000).join('\n')), csv(lines.join('\n'))];
        expect(await align_both_ways(some, all, limit)).toMatchObject({ degraded: false, addedRows: 2000 });
        expect(await align_both_ways(all, some, limit)).toMatchObject({ degraded: false, deletedRows: 2000 });
        expect(await align_both_ways(csv(''), all, limit)).toMatchObject({ degraded: false, addedRows: 3000 });
    });

    it('places rows as the diff does wherever the diff is within its limits', async () => {
        const random = random_numbers(7);
        for (let trial = 0; trial < 200; trial++) {
            const rows = () => Array.from({ length: random(30) }, () => `row ${random(8)}`).join('\n');
            await align_both_ways(csv(rows()), csv(rows()));
        }
    });
});

describe('an alignment of stored rows under way', () => {
    let directory: string;
    beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-stored-rows-')); });
    afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });

    const table = (rows: number, edited = -1): ParquetVariables => [
        { name: 'x', type: 'double', values: Array.from({ length: rows }, (_, i) => i === edited ? -1 : i) },
    ];

    it('reports the rows hashed on both sides, and never backwards', async () => {
        const seen: [number, number][] = [];
        await align_sheet(await parquet(table(1000)), await parquet(table(1000, 5)), matched, {
            rowsPerCheckpoint: 300, onProgress: (scanned, total) => seen.push([scanned, total]),
        });
        expect(seen).toEqual([300, 600, 900, 1300, 1600, 1900].map((rows) => [rows, 2000]));
    });

    it('stops at the next checkpoint once cancelled', async () => {
        let cancelled = false;
        const seen: number[] = [];
        await expect(align_sheet(await parquet(table(1000)), await parquet(table(1000)), matched, {
            rowsPerCheckpoint: 100,
            isCancelled: () => cancelled,
            onProgress: (scanned) => { seen.push(scanned); cancelled = true; },
        })).rejects.toBeInstanceOf(AlignmentCancelledError);
        expect(seen).toEqual([100]);
    });

    it('gives the event loop turns, so that a cancel can arrive', async () => {
        // Every look at the clock finds a turn due.
        let clock = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => clock += 1000);
        const lines = Array.from({ length: 60_000 }, (_, i) => `${i},row ${i}, ${'x'.repeat(60)}`).join('\n');
        let cancelled = false;
        setImmediate(() => setImmediate(() => { cancelled = true; }));
        await expect(align_sheet(csv(lines), csv(lines), matched, { isCancelled: () => cancelled }))
            .rejects.toBeInstanceOf(AlignmentCancelledError);
    });

    it('counts a source closed under a read as cancelled', async () => {
        let clock = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => clock += 1000);
        const original = await parquet([...table(1000), { name: 's', type: 'string', values: Array.from({ length: 1000 }, () => 'a') }]);
        setImmediate(() => { original.close(); });
        await expect(align_sheet(original, await parquet(table(1000)), matched))
            .rejects.toBeInstanceOf(AlignmentCancelledError);
    });

    it.each([
        ['parquet', (file: string) => FileParquetDataSource.open(file),
            (edited: number) => writeParquet({ variables: table(1000, edited) })],
        ['dta', (file: string) => FileDtaDataSource.open(file),
            (edited: number) => writeDta({ variables: table(1000, edited) as StataVariables })],
    ])('publishes nothing once a .%s side is rewritten', async (extension, open, bytes) => {
        const file = path.join(directory, `modified.${extension}`);
        fs.writeFileSync(file, bytes(-1));
        const other = path.join(directory, `original.${extension}`);
        fs.writeFileSync(other, bytes(-1));
        const [original, modified] = [await open(other), await open(file)];
        try {
            let rewritten = false;
            await expect(align_sheet(original, modified, matched, {
                rowsPerCheckpoint: 100,
                onProgress: (scanned) => {
                    if (scanned < 1500 || rewritten) return;
                    rewritten = true;
                    fs.writeFileSync(file, bytes(3));
                },
            })).rejects.toBeInstanceOf(SourceFileChangedError);
        } finally {
            original.close();
            modified.close();
        }
    });
});

describe('the formats random rows are stored in', () => {
    const texts = ['', 'a', 'b', '1', '1.5', '.', 'é', 'x,y', 'q"q', 'two\nlines', ' ', 'long '.repeat(20)];
    const values = [0, -0, 1, 1.5, 1e21, null];

    async function build(format: string, rows: (string | number | null)[][], is_text: boolean[], style: number): Promise<DataSource> {
        if (format === 'csv') {
            const line_end = ['\n', '\r\n', '\r'][style % 3];
            return csv(rows.map((row) => row.map((cell, i) => {
                const spelled = String(cell ?? '');
                return /[",\n\r]/u.test(spelled) || (style + i) % 4 === 0
                    ? `"${spelled.replaceAll('"', '""')}"`
                    : spelled;
            }).join(',')).join(line_end) + line_end);
        }
        const column = (i: number) => rows.map((row) => row[i]);
        if (format === 'dta') {
            return stata(is_text.map((text, i) => ({
                name: `c${i}`,
                type: text ? (style % 2 ? 'strL' : 'str120') : 'double',
                values: column(i).map((cell) => text ? cell ?? '' : cell ?? MISSING['.a']) as string[],
            })));
        }
        return parquet(is_text.map((text, i) => ({
            name: `c${i}`, type: text ? 'string' : 'double', values: column(i) as string[],
        })), 1 + style * 5);
    }

    it.each(['csv', 'parquet', 'dta', 'mixed'])('aligns %s pairs as their raw cells align', async (format) => {
        const random = random_numbers(format.length);
        for (let trial = 0; trial < 150; trial++) {
            const is_text = Array.from({ length: 1 + random(3) }, () => random(2) === 0);
            const cell = (i: number) => {
                const pool = is_text[i] ? texts : values;
                return pool[random(pool.length)];
            };
            const row = () => is_text.map((_, i) => cell(i));
            const pool = Array.from({ length: 1 + random(8) }, row);
            const original = Array.from({ length: random(20) }, () => pool[random(pool.length)]);
            const modified = original.slice();
            for (let edits = random(6); edits > 0; edits--) {
                const at = random(modified.length + 1);
                if (random(3) === 0) modified.splice(at, 0, row());
                else if (at < modified.length) {
                    const [taken] = modified.splice(at, 1);
                    if (random(2) === 0) modified.splice(random(modified.length + 1), 0, taken);
                    else if (random(2) === 0) modified.splice(at, 0, taken.map((old, i) => random(2) ? old : cell(i)));
                }
            }
            const formats = ['csv', 'parquet', 'dta'];
            const pick = () => format === 'mixed' ? formats[random(3)] : format;
            await align_both_ways(
                await build(pick(), original, is_text, random(12)),
                await build(pick(), modified, is_text, random(12)),
            );
        }
    });
});
