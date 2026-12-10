import { crc32 } from 'node:zlib';
import CFB from 'cfb';
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { parse_xls, parse_sheet_records, scan_records, type BiffRecord } from '../parse-xls';
import { create_workbook_budget } from '../spreadsheet-safety';
import type { SheetData, WorkbookData } from '../types';

const FIXTURES = path.join(__dirname, 'fixtures');

function read_fixture(name: string): Buffer {
    return fs.readFileSync(path.join(FIXTURES, name));
}

/** Extract WorkbookData from either old (WorkbookData) or new ({ data, warnings }) return type */
function get_data(result: WorkbookData | { data: WorkbookData; warnings: string[] }): WorkbookData {
    return 'data' in result && 'warnings' in result ? result.data : result as WorkbookData;
}

const RT_DIMENSION = 0x0200;
const RT_NUMBER = 0x0203;
const RT_RK = 0x027E;
const RT_MULRK = 0x00BD;
const RT_FORMULA = 0x0006;
const OUT_OF_RANGE_DATE_SERIAL = 200000000;
const DATE_XFS = [{ font_index: 0, format_index: 14 }];
const DEFAULT_FONTS = [{ bold: false, italic: false }];

function build_record(type: number, data: Buffer): BiffRecord {
    return { type, data, offset: 0 };
}

function build_dimension_record(row_count: number, col_count: number): BiffRecord {
    const data = Buffer.alloc(12);
    data.writeUInt32LE(row_count, 4);
    data.writeUInt16LE(col_count, 10);
    return build_record(RT_DIMENSION, data);
}

function build_number_record(value: number): BiffRecord {
    const data = Buffer.alloc(14);
    data.writeUInt16LE(0, 0);
    data.writeUInt16LE(0, 2);
    data.writeUInt16LE(0, 4);
    data.writeDoubleLE(value, 6);
    return build_record(RT_NUMBER, data);
}

function encode_integer_rk(value: number): number {
    return (value << 2) | 0x02;
}

function build_rk_record(value: number): BiffRecord {
    const data = Buffer.alloc(10);
    data.writeUInt16LE(0, 0);
    data.writeUInt16LE(0, 2);
    data.writeUInt16LE(0, 4);
    data.writeInt32LE(encode_integer_rk(value), 6);
    return build_record(RT_RK, data);
}

function build_mulrk_record(value: number): BiffRecord {
    const data = Buffer.alloc(12);
    data.writeUInt16LE(0, 0);
    data.writeUInt16LE(0, 2);
    data.writeUInt16LE(0, 4);
    data.writeInt32LE(encode_integer_rk(value), 6);
    data.writeUInt16LE(0, 10);
    return build_record(RT_MULRK, data);
}

function build_formula_record(value: number): BiffRecord {
    const data = Buffer.alloc(20);
    data.writeUInt16LE(0, 0);
    data.writeUInt16LE(0, 2);
    data.writeUInt16LE(0, 4);
    data.writeDoubleLE(value, 6);
    return build_record(RT_FORMULA, data);
}

function parse_single_cell_sheet(record: BiffRecord) {
    return parse_sheet_records(
        [build_dimension_record(1, 1), record],
        [],
        DATE_XFS,
        DEFAULT_FONTS,
        new Map(),
        0,
        create_workbook_budget()
    );
}

describe('parse_xls', () => {
    describe('basic.xls', () => {
        it('parses two sheets with correct names', () => {
            const result = parse_xls(read_fixture('basic.xls'));
            const data = get_data(result);
            expect(data.sheets).toHaveLength(2);
            expect(data.sheets[0].name).toBe('People');
            expect(data.sheets[1].name).toBe('Inventory');
        });

        it('parses string, number, and boolean cell values', () => {
            const result = parse_xls(read_fixture('basic.xls'));
            const data = get_data(result);
            const people = data.sheets[0];

            // Header row
            expect(people.rows[0][0]?.raw).toBe('Name');
            expect(people.rows[0][1]?.raw).toBe('Age');

            // Data row — string
            expect(people.rows[1][0]?.raw).toBe('Alice');
            // Data row — number
            expect(people.rows[1][1]?.raw).toBe(30);
            // Data row — boolean
            expect(people.rows[1][2]?.raw).toBe(true);
        });

        it('returns correct row and column counts', () => {
            const result = parse_xls(read_fixture('basic.xls'));
            const data = get_data(result);
            const people = data.sheets[0];
            expect(people.rowCount).toBe(3);
            expect(people.columnCount).toBe(4);
        });
    });

    describe('merged.xls', () => {
        it('detects merge ranges', () => {
            const result = parse_xls(read_fixture('merged.xls'));
            const data = get_data(result);
            const sheet = data.sheets[0];
            expect(sheet.merges).toHaveLength(2);

            // Horizontal merge: A1:C1
            expect(sheet.merges).toContainEqual({
                startRow: 0, startCol: 0, endRow: 0, endCol: 2,
            });
            // Vertical merge: A3:A4
            expect(sheet.merges).toContainEqual({
                startRow: 2, startCol: 0, endRow: 3, endCol: 0,
            });
        });

        it('returns null for non-anchor merged cells', () => {
            const result = parse_xls(read_fixture('merged.xls'));
            const data = get_data(result);
            const sheet = data.sheets[0];

            // A1 is the anchor — should have content
            expect(sheet.rows[0][0]?.raw).toBe('Merged Header');
            // B1, C1 are merged into A1 — should be null
            expect(sheet.rows[0][1]).toBeNull();
            expect(sheet.rows[0][2]).toBeNull();
        });
    });

    describe('empty-sheet.xls', () => {
        it('handles empty sheets', () => {
            const result = parse_xls(read_fixture('empty-sheet.xls'));
            const data = get_data(result);
            expect(data.sheets).toHaveLength(2);

            const empty = data.sheets.find(s => s.name === 'EmptySheet');
            expect(empty).toBeDefined();
            // The fixture's EmptySheet has ref A1 (ghost cell), so the parser
            // produces 1 row × 1 column with a null-valued cell.
            expect(empty!.rowCount).toBe(1);
            expect(empty!.columnCount).toBe(1);
            expect(empty!.rows[0][0]?.raw).toBeNull();
        });
    });

    describe('large-range.xls', () => {
        it('handles sparse data across a wide range', () => {
            const result = parse_xls(read_fixture('large-range.xls'));
            const data = get_data(result);
            const sheet = data.sheets[0];
            expect(sheet.rowCount).toBe(50);
            expect(sheet.columnCount).toBe(26); // A through Z

            expect(sheet.rows[0][0]?.raw).toBe('Top-left');
            expect(sheet.rows[49][25]?.raw).toBe(12345);
        });
    });
});

describe('parse_xls error handling', () => {
    it('throws for invalid buffer', () => {
        expect(() => parse_xls(Buffer.from('not an xls file'))).toThrow(
            'Not a valid .xls file'
        );
    });

    it('rejects a ZIP archive before the container reader inflates it', () => {
        // cfb would otherwise read a ZIP (and MAD) as a container and inflate
        // every entry before the missing Workbook stream is noticed.
        const zip = fs.readFileSync(path.join(FIXTURES, 'basic.xlsx'));
        expect(zip.subarray(0, 2).toString('latin1')).toBe('PK');
        expect(() => parse_xls(zip)).toThrow('Not a valid .xls file');
        expect(() => parse_xls(Buffer.from('MIME-Version: 1.0\r\n\r\n'))).toThrow('Not a valid .xls file');
        // An OLE signature with version 0.0 sends cfb down the same ZIP path,
        // here to a stored ZIP placed after the 512-byte header.
        const ole_header = Buffer.alloc(512);
        Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(ole_header);
        const name = Buffer.from('x');
        const body = Buffer.from('hello');
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt32LE(crc32(body), 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(body.length, 22);
        local.writeUInt16LE(name.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt32LE(crc32(body), 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(body.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt32LE(512, 42);
        const central_offset = 512 + local.length + name.length + body.length;
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(1, 8);
        end.writeUInt16LE(1, 10);
        end.writeUInt32LE(central.length + name.length, 12);
        end.writeUInt32LE(central_offset, 16);
        const disguised = Buffer.concat([ole_header, local, name, body, central, name, end]);
        expect(CFB.read(disguised, { type: 'buffer' }).FullPaths.some((entry) => entry.endsWith('x')))
            .toBe(true);
        expect(() => parse_xls(disguised)).toThrow('Not a valid .xls file');
    });

    it('throws for empty buffer', () => {
        expect(() => parse_xls(Buffer.alloc(0))).toThrow();
    });
});

describe('parse_xls warnings', () => {
    it('returns empty warnings for valid files', () => {
        const result = parse_xls(read_fixture('basic.xls'));
        const warnings = 'warnings' in result ? result.warnings : [];
        expect(warnings).toHaveLength(0);
    });
});

describe('parse_sheet_records date guards', () => {
    it('keeps out-of-range NUMBER date serials as numbers', () => {
        const sheet = parse_single_cell_sheet(build_number_record(OUT_OF_RANGE_DATE_SERIAL));
        expect(sheet.rows[0][0]?.raw).toBe(OUT_OF_RANGE_DATE_SERIAL);
    });

    it('keeps out-of-range RK date serials as numbers', () => {
        const sheet = parse_single_cell_sheet(build_rk_record(OUT_OF_RANGE_DATE_SERIAL));
        expect(sheet.rows[0][0]?.raw).toBe(OUT_OF_RANGE_DATE_SERIAL);
    });

    it('keeps out-of-range MULRK date serials as numbers', () => {
        const sheet = parse_single_cell_sheet(build_mulrk_record(OUT_OF_RANGE_DATE_SERIAL));
        expect(sheet.rows[0][0]?.raw).toBe(OUT_OF_RANGE_DATE_SERIAL);
    });

    it('keeps out-of-range FORMULA date serials as numbers', () => {
        const sheet = parse_single_cell_sheet(build_formula_record(OUT_OF_RANGE_DATE_SERIAL));
        expect(sheet.rows[0][0]?.raw).toBe(OUT_OF_RANGE_DATE_SERIAL);
    });
});

describe('parse_xls bounds on crafted record streams', () => {
    function raw_record(type: number, data: Buffer): Buffer {
        const header = Buffer.alloc(4);
        header.writeUInt16LE(type, 0);
        header.writeUInt16LE(data.length, 2);
        return Buffer.concat([header, data]);
    }

    function parse_stream(stream: Buffer): SheetData {
        return parse_sheet_records(
            scan_records(stream).records, [], [], DEFAULT_FONTS, new Map(), 0, create_workbook_budget(),
        );
    }

    it('skips records the parser never reads, with their CONTINUE records', () => {
        const stream = Buffer.concat([
            raw_record(0x0099, Buffer.from([1])),
            raw_record(0x003c, Buffer.from([2])),
            raw_record(0x0203, Buffer.from([3])),
            raw_record(0x003c, Buffer.from([4])),
            ...Array.from({ length: 50 }, () => raw_record(0x0099, Buffer.alloc(0))),
        ]);
        const { records } = scan_records(stream, 2, new Set([0x0203]));
        expect(records.map((record) => [record.type, [...record.data]])).toEqual([[0x0203, [3, 4]]]);
    });

    it('refuses a stream with more records than the cap before holding them all', () => {
        expect(() => scan_records(Buffer.alloc(4 * 11), 10)).toThrow('too many records');
        expect(scan_records(Buffer.alloc(4 * 10), 10).records).toHaveLength(10);
        // CONTINUE records held as chunks of a kept record count too.
        const continued = Buffer.concat([
            raw_record(0x00fc, Buffer.alloc(8)),
            ...Array.from({ length: 10 }, () => raw_record(0x003c, Buffer.alloc(0))),
        ]);
        expect(() => scan_records(continued, 10, new Set([0x00fc]))).toThrow('too many records');
    });

    it('decodes a LABEL split over many CONTINUE records in linear time', () => {
        // A LABEL whose 60,000 characters after the first each sit in their
        // own CONTINUE record, followed by 600,000 more empty CONTINUEs.
        // Finding the current chunk by searching back from the last one made
        // each character cost the whole chunk count: about 10 s here, against
        // a few hundred ms, so the bound below has a wide margin either way.
        const chars = 60_000;
        const label = Buffer.alloc(10);
        label.writeUInt16LE(chars, 6);
        label[9] = 0x5a;
        const dim = Buffer.alloc(14);
        dim.writeUInt32LE(1, 4);
        dim.writeUInt16LE(1, 10);
        const parts = [raw_record(0x0200, dim), raw_record(0x0204, label)];
        for (let i = 1; i < chars; i++) parts.push(raw_record(0x003c, Buffer.from([0, 0x41 + ((i - 1) % 26)])));
        for (let i = 0; i < 600_000; i++) parts.push(raw_record(0x003c, Buffer.alloc(0)));
        const started = performance.now();
        const sheet = parse_stream(Buffer.concat(parts));
        const value = sheet.rows[0][0]!.raw as string;
        expect(value).toHaveLength(chars);
        expect(value.slice(0, 4)).toBe('ZABC');
        expect(performance.now() - started).toBeLessThan(3000);
    });

    it('keeps merges as ranges and charges them to the workbook merge budget', () => {
        const dim = Buffer.alloc(14);
        dim.writeUInt32LE(65_536, 4);
        dim.writeUInt16LE(256, 10);
        const merge = (ranges: [number, number, number, number][]) => {
            const data = Buffer.alloc(2 + 8 * ranges.length);
            data.writeUInt16LE(ranges.length, 0);
            ranges.forEach(([r0, r1, c0, c1], i) => {
                data.writeUInt16LE(r0, 2 + i * 8);
                data.writeUInt16LE(r1, 4 + i * 8);
                data.writeUInt16LE(c0, 6 + i * 8);
                data.writeUInt16LE(c1, 8 + i * 8);
            });
            return raw_record(0x00e5, data);
        };
        // One merge over a whole BIFF8 sheet is 16.7M cells, past the
        // workbook's merged-area budget; it used to become 16.7M Set keys.
        const whole_sheet = Buffer.concat([raw_record(0x0200, dim), merge([[0, 65_535, 0, 255]])]);
        expect(() => parse_stream(whole_sheet)).toThrow('too many merged cells');
        // Overlaps open, as they always have for .xls; a range overlapping
        // an earlier one is dropped, so each cell has one owner.
        // A 100 x 100 sheet: this helper densifies the declared area.
        const small_dim = Buffer.alloc(14);
        small_dim.writeUInt32LE(100, 4);
        small_dim.writeUInt16LE(100, 10);
        const overlapping = Buffer.concat([
            raw_record(0x0200, small_dim),
            merge([[0, 9, 0, 9], [5, 14, 5, 14], [20, 21, 0, 1], ...Array.from(
                { length: 1000 }, () => [0, 99, 0, 99] as [number, number, number, number],
            )]),
        ]);
        expect(parse_stream(overlapping).merges).toEqual([
            { startRow: 0, startCol: 0, endRow: 9, endCol: 9 },
            { startRow: 20, startCol: 0, endRow: 21, endCol: 1 },
        ]);
    });
});

describe('parse_xls sheet ranges', () => {
    function record(type: number, data: Buffer): Buffer {
        const header = Buffer.alloc(4);
        header.writeUInt16LE(type, 0);
        header.writeUInt16LE(data.length, 2);
        return Buffer.concat([header, data]);
    }
    const bof = (kind: number) => {
        const data = Buffer.alloc(16);
        data.writeUInt16LE(0x0600, 0);
        data.writeUInt16LE(kind, 2);
        return record(0x0809, data);
    };
    const eof = record(0x000a, Buffer.alloc(0));
    const number = (row: number, value: number) => {
        const data = Buffer.alloc(14);
        data.writeUInt16LE(row, 0);
        data.writeDoubleLE(value, 6);
        return record(0x0203, data);
    };
    const dimension = (rows: number) => {
        const data = Buffer.alloc(14);
        data.writeUInt32LE(rows, 4);
        data.writeUInt16LE(1, 10);
        return record(0x0200, data);
    };

    /**
     * Globals naming `names.length` sheets, each at the sheet substream
     * `targets[i]`; a fractional target points one byte before that substream.
     */
    function workbook(names: string[], targets: number[], substreams: Buffer[]): Buffer {
        const boundsheet = (name: string) => {
            const data = Buffer.alloc(8 + name.length);
            data[6] = name.length;
            data.write(name, 8, 'latin1');
            return data;
        };
        const sheets = names.map(boundsheet);
        const globals_length = bof(5).length + sheets.reduce((n, s) => n + 4 + s.length, 0) + eof.length;
        const starts: number[] = [];
        let at = globals_length;
        for (const substream of substreams) {
            starts.push(at);
            at += substream.length;
        }
        sheets.forEach((data, i) => data.writeUInt32LE(starts[Math.floor(targets[i])] - (targets[i] % 1 ? 1 : 0), 0));
        const stream = Buffer.concat([
            bof(5), ...sheets.map((data) => record(0x0085, data)), eof, ...substreams,
            record(0x0099, Buffer.alloc(4200)),
        ]);
        const file = CFB.utils.cfb_new();
        CFB.utils.cfb_add(file, '/Workbook', stream);
        return Buffer.from(CFB.write(file, { type: 'buffer' }) as Uint8Array);
    }

    it('gives a second sheet entry naming the same substream no rows', () => {
        const substream = Buffer.concat([bof(0x10), dimension(1), number(0, 7), eof]);
        const result = parse_xls(workbook(['A', 'B'], [0, 0], [substream]));
        const data = get_data(result);
        expect(data.sheets.map((sheet) => sheet.rowCount)).toEqual([1, 0]);
        expect((result as { warnings: string[] }).warnings).toContain(
            'Some sheet data could not be found. The file may be damaged.',
        );
    });

    it('keeps a correctly placed sheet when a damaged entry before it would reach its BOF', () => {
        const a = Buffer.concat([bof(0x10), dimension(1), number(0, 1), eof]);
        const b = Buffer.concat([bof(0x10), dimension(2), number(1, 2), eof]);
        // Sheet X's offset is one byte short of B's BOF; B's is exact.
        const data = get_data(parse_xls(workbook(['A', 'X', 'B'], [0, 1.5, 1], [a, b])));
        expect(data.sheets.map((sheet) => [sheet.name, sheet.rowCount])).toEqual([['A', 1], ['X', 0], ['B', 2]]);
        expect(data.sheets[2].rows[1][0]?.raw).toBe(2);
    });

    it('reads a number format code longer than Excel allows as General', () => {
        // Its literal was copied into every formatted cell, so one large
        // FORMAT record made each numeric cell that long. ID 14 is built in
        // as a date, so dropping the code would have shown 5 as a date.
        const format = (index: number, code: string) => {
            const data = Buffer.alloc(5 + code.length);
            data.writeUInt16LE(index, 0);
            data.writeUInt16LE(code.length, 2);
            data.write(code, 5, 'latin1');
            return record(0x041e, data);
        };
        const xf = (format_index: number) => {
            const data = Buffer.alloc(20);
            data.writeUInt16LE(format_index, 2);
            return record(0x00e0, data);
        };
        const styled_number = (column: number, xf_index: number, value: number) => {
            const data = Buffer.alloc(14);
            data.writeUInt16LE(column, 2);
            data.writeUInt16LE(xf_index, 4);
            data.writeDoubleLE(value, 6);
            return record(0x0203, data);
        };
        const sheet_entry = Buffer.alloc(9);
        sheet_entry[6] = 1;
        sheet_entry.write('S', 8, 'latin1');
        const globals_before_sheet = Buffer.concat([
            bof(5),
            format(164, `"${'a'.repeat(252)}"0`),
            format(165, `"${'a'.repeat(253)}"0`),
            format(14, `"${'a'.repeat(253)}"0`),
            xf(164),
            xf(165),
            xf(14),
        ]);
        const sheets_offset = globals_before_sheet.length + 4 + sheet_entry.length + eof.length;
        sheet_entry.writeUInt32LE(sheets_offset, 0);
        const width2 = Buffer.alloc(14);
        width2.writeUInt32LE(1, 4);
        width2.writeUInt16LE(3, 10);
        const stream = Buffer.concat([
            globals_before_sheet, record(0x0085, sheet_entry), eof,
            bof(0x10), record(0x0200, width2), styled_number(0, 0, 5), styled_number(1, 1, 5), styled_number(2, 2, 5), eof,
            record(0x0099, Buffer.alloc(4200)),
        ]);
        const file = CFB.utils.cfb_new();
        CFB.utils.cfb_add(file, '/Workbook', stream);
        const data = get_data(parse_xls(Buffer.from(CFB.write(file, { type: 'buffer' }) as Uint8Array)));
        const [kept, custom, built_in] = data.sheets[0].rows[0];
        expect(kept?.formatted).toBe(`${'a'.repeat(252)}5`);
        expect(custom).toMatchObject({ raw: 5, formatted: '5' });
        expect(built_in).toMatchObject({ raw: 5, formatted: '5' });
    });

    it('ends a sheet at the next BOF so sheets cannot nest', () => {
        // Sheet A's EOF is missing, so before this it ran on through sheet B.
        const a = Buffer.concat([bof(0x10), dimension(1), number(0, 1)]);
        const b = Buffer.concat([bof(0x10), dimension(2), number(1, 2), eof]);
        const data = get_data(parse_xls(workbook(['A', 'B'], [0, 1], [a, b])));
        expect(data.sheets.map((sheet) => sheet.rowCount)).toEqual([1, 2]);
        expect(data.sheets[0].rows[0][0]?.raw).toBe(1);
        expect(data.sheets[1].rows[1][0]?.raw).toBe(2);
    });
});
