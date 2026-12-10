import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { parse_xlsx } from '../parse-xlsx';
import { write_xlsx_cell_edits } from '../xlsx-package';
import { parse_xlsx_string_item } from '../xlsx-rich-text';
import { decode_xstring, escape_xstring } from '../ooxml-xml';
import { ZipPackage } from '../zip-package';

const EMPTY = 'src/test/fixtures/empty-sheet.xlsx';

function part_text(bytes: Uint8Array, path: string): string {
    return ZipPackage.open(bytes).read_text(path)!;
}

async function round_trip(value: string): Promise<{ xml: string; read: unknown }> {
    const out = write_xlsx_cell_edits(readFileSync(EMPTY), 0, [{ row: 0, col: 0, value }]);
    const { data } = await parse_xlsx(out);
    return { xml: part_text(out, 'xl/worksheets/sheet1.xml'), read: data.sheets[0].rows[0][0]?.raw };
}

describe('ST_Xstring escapes in string text', () => {
    it('escape_xstring protects a literal escape-shaped run and encodes control characters', () => {
        expect(escape_xstring('_x0041_')).toBe('_x005F_x0041_');
        expect(escape_xstring('a_x000D_b')).toBe('a_x005F_x000D_b');
        expect(escape_xstring('pre_x0041post')).toBe('pre_x0041post');
        expect(escape_xstring('_x00G1_')).toBe('_x00G1_');
        expect(escape_xstring('a\u0001b\u001F')).toBe('a_x0001_b_x001F_');
        expect(escape_xstring('tab\tlf\ncr\r')).toBe('tab\tlf\ncr\r');
        // The control character's own escape starts with `_`, ending the run.
        expect(escape_xstring('_x0041\u0001')).toBe('_x005F_x0041_x0001_');
        // A lone surrogate is dropped before the check, so it cannot hide a run.
        expect(escape_xstring('_x0041\uD800_')).toBe('_x005F_x0041_');
    });

    it('decode_xstring expands escapes left to right, case-insensitively', () => {
        expect(decode_xstring('a_x000D_b_x005F_x0041_')).toBe('a\rb_x0041_');
        expect(decode_xstring('_x0041__x0062_')).toBe('Ab');
        expect(decode_xstring('_x00e9_')).toBe('é');
        expect(decode_xstring('_xD83D__xDE00_')).toBe('\u{1F600}');
        expect(decode_xstring('_x00G1_ _x41_ plain')).toBe('_x00G1_ _x41_ plain');
        for (const s of ['_x0041_', 'a\u0001b', '_x0041\u0001', '__x005F_', 'x_x_x0000__']) {
            expect(decode_xstring(escape_xstring(s))).toBe(s);
        }
    });

    it('decodes stored escapes in shared, inline and rich strings', () => {
        expect(parse_xlsx_string_item('<t>a_x000D_b_x005F_x0041_</t>')).toBe('a\rb_x0041_');
        expect(parse_xlsx_string_item('<r><t>_x0041_</t></r><r><rPr><b/></rPr><t>_x005F_x0042_</t></r>'))
            .toEqual({ text: 'A_x0042_', runs: [{ text: 'A' }, { text: '_x0042_', style: { bold: true } }] });
    });

    it('reads a stored shared string with escapes as the decoded text', async () => {
        const zip = ZipPackage.open(readFileSync(EMPTY));
        zip.replace('xl/sharedStrings.xml', Buffer.from(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            + '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">'
            + '<si><t>a_x000D_b_x005F_x0041_</t></si></sst>'));
        const sheet = zip.read_text('xl/worksheets/sheet1.xml')!;
        zip.replace('xl/worksheets/sheet1.xml', Buffer.from(sheet.replace(/<sheetData\s*\/>|<sheetData>[\s\S]*?<\/sheetData>/,
            '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData>')));
        const { data } = await parse_xlsx(zip.write());
        expect(data.sheets[0].rows[0][0]?.raw).toBe('a\rb_x0041_');
    });

    it('typed escape-shaped text saves escaped and re-reads unchanged', async () => {
        for (const value of ['_x0041_', 'a_x000D_b', 'x_x005F_y']) {
            const { xml, read } = await round_trip(value);
            expect(xml).toContain(`>${value.replace(/_x/g, '_x005F_x')}</t>`);
            expect(read).toBe(value);
        }
    });

    it('control characters in typed text are written as escapes rather than dropped', async () => {
        const { xml, read } = await round_trip('a\u0001b\u001Fc');
        expect(xml).toContain('>a_x0001_b_x001F_c</t>');
        expect(read).toBe('a\u0001b\u001Fc');
    });

    it('rich runs carry the same escaping', async () => {
        const out = write_xlsx_cell_edits(readFileSync(EMPTY), 0, [{
            row: 0, col: 0, value: '_x0041_\u0002',
            runs: [{ text: '_x0041_' }, { text: '\u0002', style: { bold: true } }],
        }]);
        const xml = part_text(out, 'xl/worksheets/sheet1.xml');
        expect(xml).toContain('>_x005F_x0041_</t>');
        expect(xml).toContain('>_x0002_</t>');
        const cell = (await parse_xlsx(out)).data.sheets[0].rows[0][0];
        expect(cell?.raw).toBe('_x0041_\u0002');
    });
});
