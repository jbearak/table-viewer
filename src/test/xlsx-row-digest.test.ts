import { describe, expect, it } from 'vitest';
import { ROW_DIGEST_PREFIX, row_xml_digest_reader, type WorksheetRelationshipsReader } from '../xlsx-row-digest';
import { writable_worksheet_sheet_data } from '../xlsx-cell-write';
import { parse_relationships } from '../ooxml-relationships';

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function rels(target: string): WorksheetRelationshipsReader {
    return () => parse_relationships('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + `<Relationship Id="rId1" Type="${R_NS}/hyperlink" Target="${target}" TargetMode="External"/>`
        + '</Relationships>');
}

/** Row 4 (source row 3) in a sheet holding `row` and `links`, read in both forms. */
function read(row: string, links = '', relationships: WorksheetRelationshipsReader = () => new Map()) {
    const sheet = Buffer.from(`<worksheet xmlns="${NS}" xmlns:r="${R_NS}"><sheetData>`
        + `<row r="3"><c r="A3"><v>1</v></c></row>${row}</sheetData>${links}</worksheet>`);
    const data = writable_worksheet_sheet_data(sheet).element;
    const reader = row_xml_digest_reader(sheet, data, new Set(), () => null, relationships);
    const start = sheet.indexOf('<row r="4"');
    const xml = sheet.subarray(start, sheet.indexOf('</row>', start) + '</row>'.length);
    return { current: reader.current(xml, 3), first_form: reader.first_form(xml, 3) };
}
const digest = (row: string, links?: string, relationships?: WorksheetRelationshipsReader) =>
    read(row, links, relationships).current;
const link = (attrs: string, ref = 'A4:A4') => `<hyperlinks><hyperlink ref="${ref}" ${attrs}/></hyperlinks>`;

describe('saved row XML digest', () => {
    const row = '<row r="4" ht="18" customHeight="1"><c r="A4"><v>2</v></c></row>';

    it('marks the digests it records now', () => {
        expect(digest(row)).toMatch(new RegExp(`^${ROW_DIGEST_PREFIX}[a-f0-9]{64}$`));
    });

    it('reads equal spellings of a row height and its flags alike', () => {
        expect(digest(row.replace('ht="18"', 'ht="18.0"'))).toBe(digest(row));
        expect(digest(row.replace('ht="18"', 'ht="1.8e1"'))).toBe(digest(row));
        expect(digest(row.replace('customHeight="1"', 'customHeight="true"'))).toBe(digest(row));
        expect(digest(row.replace('ht="18"', 'ht="19"'))).not.toBe(digest(row));
        expect(digest(row.replace('ht="18"', 'ht="18.01"'))).not.toBe(digest(row));
        // The writer prints a tiny inherited height as String(Number) does.
        const tiny = row.replace('ht="18"', 'ht="1e-7"');
        expect(digest(tiny.replace('ht="1e-7"', 'ht="0.0000001"'))).toBe(digest(tiny));
        expect(digest(tiny.replace('ht="1e-7"', 'ht="2e-7"'))).not.toBe(digest(tiny));
    });

    it('covers a one-cell range link on the row, with its destination and tooltip', () => {
        const plain = digest(row);
        const internal = digest(row, link('location="People!A1"'));
        expect(internal).not.toBe(plain);
        expect(digest(row, link('location="People!A1" tooltip="New"'))).not.toBe(internal);
        const external = digest(row, link('r:id="rId1"'), rels('https://example.com/a'));
        expect(external).not.toBeNull();
        expect(digest(row, link('r:id="rId1"'), rels('https://example.com/b'))).not.toBe(external);
        // A link on another row leaves this one's digest alone.
        expect(digest(row, link('location="People!A1"', 'A3:A3'))).toBe(plain);
    });

    it('reads equal heights alike around XML whitespace', () => {
        expect(digest(row.replace('ht="18"', 'ht=" 18.0 "'))).toBe(digest(row));
        expect(digest(row.replace('ht="18"', 'ht=" 19 "'))).not.toBe(digest(row));
    });

    it('reads unreadable relationships once for the whole worksheet', () => {
        let reads = 0;
        const unreadable: WorksheetRelationshipsReader = () => { reads += 1; throw new Error('unreadable'); };
        const links = '<hyperlinks>' + Array.from({ length: 50 }, (_, index) =>
            `<hyperlink ref="A${index + 4}:A${index + 4}" r:id="rId1"/>`).join('') + '</hyperlinks>';
        expect(digest(row, links, unreadable)).toBeNull();
        expect(reads).toBe(1);
    });

    it('leaves a row with a range link unreadable when the relationships part is', () => {
        const unreadable: WorksheetRelationshipsReader = () => { throw new Error('unreadable'); };
        expect(digest(row, link('r:id="rId1"'), unreadable)).toBeNull();
        expect(digest(row, '', unreadable)).not.toBeNull();
    });

    // Recorded by #479 (adf2239e's xlsx-row-digest.ts) for these exact rows.
    const first = '<row r="4" ht="1e-7" customHeight="true"><c r="A4" t="inlineStr"><is><t>Bob</t></is></c></row>';
    const labelled = link('display="Shown" location="People!A1"', 'A4');

    it('reads a row the way #479 did for a receipt it recorded', () => {
        expect(read(first).first_form).toBe('7578c82cc5a7301352b5790a69387ec06250b17891a3c2e3b5629b5392322d1b');
        expect(read(first, labelled).first_form)
            .toBe('f69c068bca696af602f34932f6cbb3e280f4ef0ce722f2329d8d76cc2ccd8378');
        // Lexical, as it was: a respelled height is a change to that form.
        expect(read(first.replace('ht="1e-7"', 'ht="0.0000001"')).first_form)
            .not.toBe('7578c82cc5a7301352b5790a69387ec06250b17891a3c2e3b5629b5392322d1b');
    });

    it('cannot vouch for a row with a range link by a #479 receipt', () => {
        expect(read(first, link('location="People!A1"')).first_form).toBe('unverifiable');
        expect(read(first, link('display="Shown" location="People!A1"')).first_form).toBe('unverifiable');
    });
});
