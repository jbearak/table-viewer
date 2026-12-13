import { describe, expect, it } from 'vitest';
import { row_xml_digest_reader } from '../xlsx-row-digest';
import { writable_worksheet_sheet_data } from '../xlsx-cell-write';

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function rels(target: string): Uint8Array {
    return Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
        + `<Relationship Id="rId1" Type="${R_NS}/hyperlink" Target="${target}" TargetMode="External"/>`
        + '</Relationships>');
}

/** The digest of row 4 (source row 3) in a sheet with `row` and `links`. */
function digest(row: string, links = '', relationships: Uint8Array | null = null): string | null {
    const sheet = Buffer.from(`<worksheet xmlns="${NS}" xmlns:r="${R_NS}"><sheetData>`
        + `<row r="3"><c r="A3"><v>1</v></c></row>${row}</sheetData>${links}</worksheet>`);
    const data = writable_worksheet_sheet_data(sheet).element;
    const read = row_xml_digest_reader(sheet, data, new Set(), () => null, () => relationships);
    const start = sheet.indexOf('<row r="4"');
    const end = sheet.indexOf('</row>', start) + '</row>'.length;
    return read(sheet.subarray(start, end), 3);
}

describe('saved row XML digest', () => {
    const row = '<row r="4" ht="18" customHeight="1"><c r="A4"><v>2</v></c></row>';

    it('reads equal spellings of a row height and its flags alike', () => {
        expect(digest(row.replace('ht="18"', 'ht="18.0"'))).toBe(digest(row));
        expect(digest(row.replace('ht="18"', 'ht="1.8e1"'))).toBe(digest(row));
        expect(digest(row.replace('customHeight="1"', 'customHeight="true"'))).toBe(digest(row));
        expect(digest(row.replace('ht="18"', 'ht="19"'))).not.toBe(digest(row));
        expect(digest(row.replace('ht="18"', 'ht="18.01"'))).not.toBe(digest(row));
    });

    it('covers a one-cell range link on the row, with its destination and tooltip', () => {
        const link = (attrs: string) => `<hyperlinks><hyperlink ref="A4:A4" ${attrs}/></hyperlinks>`;
        const plain = digest(row);
        const internal = digest(row, link('location="People!A1"'));
        expect(internal).not.toBe(plain);
        expect(digest(row, link('location="People!A1" tooltip="New"'))).not.toBe(internal);
        const external = digest(row, link('r:id="rId1"'), rels('https://example.com/a'));
        expect(external).not.toBeNull();
        expect(digest(row, link('r:id="rId1"'), rels('https://example.com/b'))).not.toBe(external);
        // A link on another row leaves this one's digest alone.
        expect(digest(row, '<hyperlinks><hyperlink ref="A3:A3" location="People!A1"/></hyperlinks>')).toBe(plain);
    });
});
