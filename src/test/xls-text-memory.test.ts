import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { XlsDataSource } from '../data-source/xls-source';
import { estimate_xls_open_bytes, joined_text_count, parse_xls_streaming } from '../parse-xls';
import { FileSizeLimitExceededError } from '../spreadsheet-safety';
import {
    biff8_workbook,
    biff_record,
    dimension,
    formula_cell,
    label_cell,
    shared_string_cell,
    xf,
} from './helpers/biff8-workbook';

const RT_SST = 0x00FC;
const RT_STRING = 0x0207;
const RT_CONTINUE = 0x003C;

const text_of = (index: number, length: number) =>
    `${String(index).padStart(6, '0')}${'abcé'.repeat(length)}`.slice(0, length);

/** An SST whose strings each fill a record of their own: the first in the SST, the rest in CONTINUEs. */
function shared_strings_continued(strings: readonly string[]): Buffer[] {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(strings.length, 0);
    header.writeUInt32LE(strings.length, 4);
    return strings.map((text, index) => {
        const head = Buffer.alloc(3);
        head.writeUInt16LE(text.length, 0);
        const body = Buffer.concat([head, Buffer.from(text, 'latin1')]);
        return index === 0 ? biff_record(RT_SST, Buffer.concat([header, body])) : biff_record(RT_CONTINUE, body);
    });
}

/** A formula's cached STRING, in compressed chunks of `chunk` characters, each after the first in a CONTINUE. */
function formula_string_continued(text: string, chunk: number): Buffer[] {
    const records: Buffer[] = [];
    const head = Buffer.alloc(3);
    head.writeUInt16LE(text.length, 0);
    records.push(biff_record(RT_STRING, Buffer.concat([head, Buffer.from(text.slice(0, chunk), 'latin1')])));
    for (let at = chunk; at < text.length; at += chunk) {
        records.push(biff_record(RT_CONTINUE, Buffer.concat([Buffer.from([0]), Buffer.from(text.slice(at, at + chunk), 'latin1')])));
    }
    return records;
}

const SHARED = Array.from({ length: 40 }, (_unused, index) => text_of(index, 8000));
const FORMULAS = Array.from({ length: 6 }, (_unused, index) => text_of(index + 100, 30_000));
const WORKBOOK = biff8_workbook(shared_strings_continued(SHARED), [{ name: 'Sheet1', records: [
    dimension(46, 2),
    ...SHARED.map((_text, row) => shared_string_cell(row, 0, row)),
    ...FORMULAS.flatMap((text, index) => [formula_cell(40 + index, 0, 'string'), ...formula_string_continued(text, 8000)]),
    label_cell(0, 1, text_of(7, 200)),
] }]);
const TEXT_BYTES = SHARED.length * 8000 + FORMULAS.length * 30_000;

describe('.xls text', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('is decoded a chunk at a time, not a character at a time', () => {
        // Appending one character at a time built a rope node per character:
        // 2,000 shared strings of 8,000 characters took 488 MiB to decode.
        const from_char_code = vi.spyOn(String, 'fromCharCode');
        const source = new XlsDataSource(WORKBOOK);
        const calls = from_char_code.mock.calls.length;
        from_char_code.mockRestore();
        expect(calls).toBeLessThan(100);
        const column = source.read_rows(0, 0, 46).rows.map((row) => row[0]?.formatted);
        expect(column).toEqual([...SHARED, ...FORMULAS]);
        expect(source.read_rows(0, 0, 1).rows[0][1]?.formatted).toBe(text_of(7, 200));
    });

    it('keeps a string read from one chunk as decoded, joining only strings split over CONTINUE records', () => {
        const before = joined_text_count();
        new XlsDataSource(WORKBOOK);
        // 40 shared strings, each in one record, and 6 formula strings of 4
        // chunks each: only the 6 are joined.
        expect(joined_text_count() - before).toBe(6);
    });

    it('is estimated from its records, CONTINUE records included, before any of it is decoded', () => {
        const decoded = vi.spyOn(Buffer.prototype, 'toString');
        const from_char_code = vi.spyOn(String, 'fromCharCode');
        let refused: unknown;
        try {
            parse_xls_streaming(WORKBOOK, { maxOpenBytes: 1024 });
        } catch (error) {
            refused = error;
        }
        const decodes = decoded.mock.calls.filter(([encoding]) => encoding === 'latin1' || encoding === 'utf16le')
            .length + from_char_code.mock.calls.length;
        vi.restoreAllMocks();
        expect(refused).toBeInstanceOf(FileSizeLimitExceededError);
        // Only names were read (the container's entries, the sheet's); the
        // text would take 64 decodes, one per chunk.
        expect(decodes).toBeLessThan(20);
        // Each byte of text: its string, the copy it is decoded from, its share of the peak.
        const estimated = (refused as FileSizeLimitExceededError).estimatedOpenBytes!;
        expect(estimated).toBe(estimate_xls_open_bytes(WORKBOOK));
        expect(estimated).toBeGreaterThan(3 * TEXT_BYTES);
        expect(estimated).toBeLessThan(3 * TEXT_BYTES + 2 * WORKBOOK.byteLength);
    });
});

describe('.xls workbook bytes while its sheets are filled', () => {
    it('are not held by the parsed workbook', () => {
        // Full collections, so ArrayBuffers freed are counted as freed.
        v8.setFlagsFromString('--expose_gc');
        const gc = vm.runInNewContext('gc') as () => void;
        const collect = () => { gc(); gc(); };
        // 100,000 XF records and one number: the parse keeps its tables and
        // one cell, not the record table it read them from (16 bytes a
        // record) or the Workbook stream behind it.
        const file = biff8_workbook(Array.from({ length: 100_000 }, () => xf(0, 0)), [{ name: 'Sheet1', records: [
            dimension(1, 1), formula_cell(0, 0, { number: 1 }),
        ] }]);
        collect();
        const before = process.memoryUsage().arrayBuffers;
        const parsed = parse_xls_streaming(file);
        collect();
        const held = process.memoryUsage().arrayBuffers - before;
        expect(parsed.sheets[0].rowCount).toBe(1);
        expect(held).toBeLessThan(100_000 * 16 / 4);
    });
});
