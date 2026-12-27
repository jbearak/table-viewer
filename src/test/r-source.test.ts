import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { cells_exactly_equal } from '../cell-display';
import type { DataSource, RenderedCell } from '../data-source/interface';
import { align_workbook } from '../diff-compare/compare-session';
import { compute_transform } from '../table-transform';
import { decompress_r_data } from '../data-source/r-decompress';
import { RDataSource } from '../data-source/r-source';
import { r_number_text } from '../data-source/r-unserialize';

// Written by R: see fixtures/r/make.R.
const bytes_of = (name: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'r', name)));
const open = (name: string) => RDataSource.create(bytes_of(name));

/** Every cell of a sheet by column name, as [raw, formatted]. */
function cells(source: DataSource, sheet = 0): Record<string, [string | null, string][]> {
    const { columnNames, rowCount } = source.meta().sheets[sheet];
    const { rows } = source.read_rows(sheet, 0, rowCount);
    return Object.fromEntries(columnNames!.map((name, column) => [
        name, rows.map((row) => [row[column]!.raw, row[column]!.formatted]),
    ]));
}

const same = (...values: string[]) => values.map((value) => [value, value]);
const NA = [null, 'NA'];

const TYPES = {
    int: [['1', '1'], NA, ['-3', '-3']],
    dbl: [['1.5', '1.5'], NA, [null, 'NaN']],
    big: same('1e+22', 'Inf', '-Inf'),
    chr: [['a', 'a'], NA, ['', '']],
    utf: same('é', '日本', 'NA'),
    lgl: [['TRUE', 'TRUE'], ['FALSE', 'FALSE'], NA],
    fct: [['low', 'low'], ['high', 'high'], NA],
    day: [['19783', '2024-03-01'], NA, ['-3594', '1960-02-29']],
    lat: same('café', 'x', 'y'),
    ord: same('b', 'a', 'b'),
    zoned: [
        ['1709301600', '2024-03-01T09:00:00-05:00[America/New_York]'],
        ['0', '1969-12-31T19:00:00-05:00[America/New_York]'], NA,
    ],
    micro: [
        ['1709301600.123456', '2024-03-01T14:00:00.123456+00:00[UTC]'],
        ['0', '1970-01-01T00:00:00.000000+00:00[UTC]'], NA,
    ],
    gap: [['1', '1'], NA, ['2.5', '2.5']],
    clock: [['3661', '01:01:01'], NA, ['0', '00:00:00']],
    i64: [['9007199254740993', '9007199254740993'], NA, ['-5', '-5']],
    cpl: [['1-2i', '1-2i'], NA, ['0+1.5i', '0+1.5i']],
    raw: same('00', '0f', 'ff'),
    answer: [['1', 'Yes'], ['0', 'No'], ['.a', 'Refused']],
    scaled: same('-1', '0', '1'),
};

describe('R data files', () => {
    it.each(['gzip', 'bzip2', 'xz', 'zstd', 'plain', 'v2'])('reads every column type from types_%s.rds', async (name) => {
        const source = await open(`types_${name}.rds`);
        expect(source.meta().sheets).toHaveLength(1);
        expect(source.meta().sheets[0]).toMatchObject({ unnamedSingleSheet: true, rowCount: 3, columnCount: 19 });
        expect(cells(source)).toEqual(TYPES);
        expect(source.warnings).toEqual([
            'Columns "nested" (a list) and "wide" (a matrix) cannot be shown in a table and are left out.',
        ]);
    });

    it.each(['ascii', 'hex'])('reads R\'s text form from types_%s.rds', async (name) => {
        // Text keeps no letter for a tagged NA, and 15 digits of a double.
        const { answer, i64, micro, ...others } = TYPES;
        const read = cells(await open(`types_${name}.rds`));
        expect(read).toMatchObject(others);
        expect(read.answer).toEqual([answer[0], answer[1], NA]);
        expect(read.micro[0][1]).toBe(micro[0][1]);
        // A negative integer64 is a NaN of its own, which text cannot keep, and 16 digits can miss the last one.
        expect(read.i64[1]).toEqual(i64[1]);
        if (name === 'hex') expect(read.i64[0]).toEqual(i64[0]);
        else expect(read.i64[0][0]).toMatch(/^90071992547409\d\d$/u);
    });

    it.each(['xz', 'bzip2'])('decompresses many blocks of long_%s.rds', async (name) => {
        const source = await open(`long_${name}.rds`);
        expect(source.meta().sheets[0]).toMatchObject({ rowCount: 120_000, columnCount: 5 });
        const last = source.read_rows(0, 119_999, 5).rows;
        expect(last).toHaveLength(1);
        expect(last[0].map((cell) => cell!.raw)).toEqual(['120000', '120000', '1.1', 'south', 'same']);
        expect(source.read_rows_indexed(0, [99_999, 0]).rows.map((row) => row[1]!.raw)).toEqual(['100000', '1']);
        expect(source.read_raw_columns(0, 5, 1, [4, 0]).rows).toEqual([[
            { raw: 'same', rawType: 'string' }, { raw: '6', rawType: 'number' },
        ]]);
    });

    it('shows each data frame and matrix of an .rda file as a sheet, and names the rest', async () => {
        const source = await open('objects.rda');
        expect(source.meta().sheets.map(({ name }) => name)).toEqual(['cars', 'grid', 'plain', 'compact']);
        expect(source.meta().sheets.some((sheet) => sheet.unnamedSingleSheet)).toBe(false);
        expect(cells(source, 0)).toEqual({
            'row.names': same('Mazda RX4', 'Datsun 710'), mpg: same('21', '22.8'), cyl: same('6', '4'),
        });
        expect(cells(source, 1)).toEqual({ 'row.names': same('r1', 'r2'), a: [['1.5', '1.5'], NA], b: same('3', '4') });
        expect(cells(source, 2)).toEqual({ V1: same('1', '2'), V2: same('3', '4'), V3: same('5', '6') });
        expect(cells(source, 3)).toEqual({ 'row.names': same('1', '2'), 7: same('3', '1') });
        expect(source.warnings).toEqual([
            'Not shown, as they are not tables: "model" (an object of class lm), "f" (a function), '
            + '"env" (an environment), and "note" (a character vector).',
        ]);
        expect((await open('one.rda')).meta().sheets.map(({ name }) => name)).toEqual(['cars']);
    });

    it('shows the tables of a list, and an empty data frame', async () => {
        const source = await open('list.rds');
        expect(source.meta().sheets.map(({ name }) => name)).toEqual(['first', 'second', '[[4]]']);
        expect(source.warnings).toEqual(['Not shown, as it is not a table: "[[3]]" (a numeric vector).']);
        expect((await open('empty.rds')).meta().sheets[0]).toMatchObject({ rowCount: 0, columnCount: 0 });
    });

    it('reads vectors stored in a form of their own', async () => {
        const source = await open('altrep.rda');
        expect(source.meta().sheets.map(({ name }) => name)).toEqual(['ids', 'dims', 'wide', 'arrow', 'steps']);
        expect(cells(source, 0)).toEqual({
            int: same('1', '2', '3'),
            id: same('4111111111111111', '1e+05', '0.3'),
            fixed: same('100000', '0,00001', '10000000000000000000000'),
        });
        expect(cells(source, 1)).toEqual({ V1: same('1', '2'), V2: same('3', '4'), V3: same('5', '6') });
        expect(source.meta().sheets[2].columnCount).toBe(100);
        expect(source.read_rows(2, 0, 1).rows[0].map((cell) => cell!.raw).slice(0, 3)).toEqual(['7', '2', '3']);
        expect(cells(source, 3)).toEqual({
            i: same('1', '2', '3'), d: [['1.5', '1.5'], NA, ['3', '3']], s: [['a', 'a'], NA, ['c', 'c']], f: same('x', 'y', 'x'),
        });
        expect(cells(source, 4)).toEqual({ f: same('x', 'y', 'z') });
        expect(source.warnings).toEqual(['Not shown, as it is not a table: "deep" (an expression).']);
    });

    it('sorts infinite numbers as numbers, shows long and negative times, and labels a matrix', async () => {
        const source = await open('values.rda');
        const sorted = await compute_transform(source, 0, { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] });
        expect(Array.from(sorted.indices!)).toEqual([2, 1, 0, 5, 3, 6, 4]);
        expect(cells(source, 0).t.slice(0, 3).map(([, text]) => text)).toEqual(['-00:01:00.000', '25:00:00.000', '00:00:01.500']);
        expect(cells(source, 1)).toEqual({ V1: [['1', 'one'], ['2', '2']], V2: [['3', '3'], ['4', 'four']] });
    });

    it('writes labels, levels and halves that R left as numbers', async () => {
        const source = await open('values.rda');
        expect(cells(source, 2)).toEqual({ x: [['1', 'one'], ['2', 'two']], f: same('2000001', '1') });
        expect(cells(source, 3)).toMatchObject({
            s: same('1e+14', '12345678901234.2', '518737749714852', '0.5'),
            tiny: same(`0.${'0'.repeat(100)}1`, `-0.${'0'.repeat(119)}15`, '0.25', '1'),
        });
    });

    it('filters by an infinite number', async () => {
        const source = await open('values.rda');
        const rows = async (operator: 'equals' | 'notEquals' | 'greaterThan', value: string) => Array.from((await compute_transform(
            source, 0, { sort: [], filters: [{ id: 'f', colIndex: 0, operator, value, caseSensitive: false, enabled: true }] },
        )).indices!);
        expect(await rows('equals', 'Inf')).toEqual([6]);
        expect(await rows('notEquals', '-Inf')).toEqual([0, 1, 3, 5, 6]);
        expect(await rows('greaterThan', '1.2')).toEqual([3, 6]);
    });

    it('opens the table beside a great many objects that are not shown', async () => {
        const source = await open('beside.rda');
        expect(source.meta().sheets.map(({ name }) => name)).toEqual(['table']);
        expect(source.warnings).toEqual(['Not shown, as it is not a table: "beside" (a list).']);
    });

    it('shows the first 64 tables of a file with more', async () => {
        const source = await open('many.rds');
        expect(source.meta().sheets).toHaveLength(64);
        expect(source.meta().sheets[63].name).toBe('x (64)');
        expect(source.warnings).toEqual(['Only the first 64 of 5,000 tables are shown.']);
    });

    it('reads text in the encoding the file names, and says when it cannot', async () => {
        const marked = Buffer.concat([Buffer.from([0, 0, 0x80, 9, 0, 0, 0, 6]), Buffer.from('日本')]);
        const with_encoding = (name: string) => {
            const bytes = Buffer.from(bytes_of('types_plain.rds'));
            bytes.write(name, bytes.indexOf('UTF-8'), 'latin1');
            // Shift JIS for 日本, then `ab`, not marked as UTF-8.
            Buffer.from([0, 0, 0, 9, 0, 0, 0, 6, 0x93, 0xfa, 0x96, 0x7b, 0x61, 0x62]).copy(bytes, bytes.indexOf(marked));
            return RDataSource.create(bytes);
        };
        const known = await with_encoding('CP932');
        expect(cells(known).utf[1][0]).toBe('日本ab');
        expect(known.warnings).toHaveLength(1);
        expect((await with_encoding('CP999')).warnings).toContain(
            'Some text may be wrong: the file says it is in CP999, which Table Viewer cannot read.',
        );
    });

    it('shows row names that are not 1 to n', async () => {
        const source = await open('rows.rda');
        expect(cells(source, 0)).toEqual({ 'row.names': same('-18', '0', '4'), x: same('10', '40', '50') });
        expect(cells(source, 1)).toEqual({ 'row.names': same('2', '4'), x: same('2', '4') });
        expect(cells(source, 2)).toEqual({ x: same('5', '6') });
    });

    it('describes columns and offers their value labels to filters', async () => {
        const source = await open('types_gzip.rds');
        const { columnNames, columnDetails } = source.meta().sheets[0];
        const details = Object.fromEntries(columnNames!.map((name, column) => [name, columnDetails![column]]));
        expect(details).toMatchObject({
            int: { type: 'integer' }, dbl: { type: 'numeric' }, fct: { type: 'factor, 2 levels' },
            ord: { type: 'ordered factor, 2 levels' }, zoned: { type: 'POSIXct, America/New_York' },
            gap: { type: 'difftime, hours' }, answer: { label: 'Did you answer?', type: 'numeric, labelled' },
        });
        const metadata = source.column_filter_metadata(0, columnNames!.indexOf('answer'));
        expect(metadata?.categoricalCodes).toBe(true);
        expect(metadata?.valueLabel?.('1')).toBe('Yes');
        expect(source.column_filter_metadata(0, 0)).toBeUndefined();
    });

    it('tells a missing text from an empty one, and NaN from NA, when comparing', async () => {
        const { rows } = (await open('types_gzip.rds')).read_rows(0, 0, 3);
        const equal = (a: RenderedCell | null, b: RenderedCell | null) => cells_exactly_equal(a, b, () => false);
        expect(equal(rows[1][3], rows[2][3])).toBe(false);
        expect(equal(rows[1][3], rows[1][3])).toBe(true);
        expect(equal(rows[1][1], rows[2][1])).toBe(false);
        // A level that is NA, as addNA() makes, is not a missing value.
        const levels = (await open('na_level.rds')).read_rows(0, 0, 3).rows;
        expect(levels.map(([cell]) => cell!.formatted)).toEqual(['red', 'NA', 'NA']);
        expect(equal(levels[1][0], levels[2][0])).toBe(false);
    });

    it('compares two files by what they hold, not how they are written', async () => {
        const same_rows = await align_workbook(await open('long_xz.rds'), await open('long_bzip2.rds'));
        expect(same_rows.get(0)).toMatchObject({ addedRows: 0, deletedRows: 0, changedCells: 0 });
        // R's text form drops the bits of a NaN: the tag of `.a`, and a negative integer64.
        const changed = await align_workbook(await open('types_hex.rds'), await open('types_gzip.rds'));
        expect(changed.get(0)).toMatchObject({ changedRowIndices: [2], changedCells: 2 });
    });

    it('says why a file cannot be shown', async () => {
        await expect(open('model.rds')).rejects.toThrow(
            'Could not open R data file: it has no data frame or matrix to show, only an object of class lm',
        );
        await expect(RDataSource.create(Buffer.from('id,name\n1,a\n'))).rejects.toThrow('it is not a file saveRDS() or save() wrote');
        await expect(RDataSource.create(new Uint8Array())).rejects.toThrow('it is not a file saveRDS() or save() wrote');
        await expect(decompress_r_data(bytes_of('long_xz.rds'), 100_000)).rejects.toThrow('once decompressed');
        await expect(decompress_r_data(bytes_of('long_bzip2.rds'), 100_000)).rejects.toThrow('once decompressed');
        await expect(decompress_r_data(gzipSync(Buffer.alloc(200_000)), 100_000)).rejects.toThrow('once decompressed');
    });

    it('refuses a file cut short at any point', async () => {
        for (const name of ['types_gzip.rds', 'types_bzip2.rds', 'types_xz.rds', 'types_zstd.rds', 'types_plain.rds', 'types_ascii.rds', 'objects.rda']) {
            const whole = bytes_of(name);
            for (let length = 0; length < whole.length - 1; length += Math.max(1, Math.floor(whole.length / 60))) {
                await expect(RDataSource.create(whole.subarray(0, length)), `${name} at ${length}`).rejects.toThrow('Could not open R data file');
            }
        }
    });

    it('refuses or opens a file with a damaged byte, without failing any other way', async () => {
        const whole = gunzipSync(bytes_of('objects.rda'));
        for (let at = 5; at < whole.length; at += 7) {
            const damaged = Uint8Array.from(whole);
            damaged[at] ^= 0xff;
            const error = await RDataSource.create(damaged).then((source) => { cells(source); }, (reason: Error) => reason);
            if (error !== undefined) expect(error.message).toMatch(/^Could not open R data file: /u);
        }
        for (const name of ['types_bzip2.rds', 'types_xz.rds']) {
            const compressed = bytes_of(name);
            for (let at = 0; at < compressed.length; at += 11) {
                const damaged = Uint8Array.from(compressed);
                damaged[at] ^= 0x10;
                const error = await decompress_r_data(damaged).then(() => undefined, (reason: Error) => reason);
                if (error !== undefined) expect(error.message).toMatch(/^its? /u);
            }
        }
    });

    it('writes numbers as R does', () => {
        const texts = { 100000: '1e+05', 123456: '123456', 0.0001: '1e-04', 0.1: '0.1', 1e-15: '1e-15', 0: '0', 1234.5: '1234.5' };
        for (const [number, text] of Object.entries(texts)) expect(r_number_text(Number(number))).toBe(text);
        expect(r_number_text(0.1 + 0.2)).toBe('0.3');
        expect(r_number_text(-1e22)).toBe('-1e+22');
    });
});
