import CFB from 'cfb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { content_digest } from '../content-digest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { observe_xlsx_structure } from '../xlsx-structural-observation';
import { ZipPackage } from '../zip-package';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const RELATIONSHIPS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function workbook(sheets: string[], shared: string[] = [], xfs = '<xf numFmtId="0"/>'): Uint8Array {
    const parts: Record<string, string> = {
        '/[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        '/xl/workbook.xml': `<workbook xmlns="${MAIN}" xmlns:r="${RELATIONSHIPS}"><sheets>${sheets
            .map((_xml, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
        '/xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
            .map((_xml, i) => `<Relationship Id="rId${i + 1}" Type="${RELATIONSHIPS}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
            .join('')}</Relationships>`,
        '/xl/sharedStrings.xml': `<sst xmlns="${MAIN}">${shared.map((item) => `<si>${item}</si>`).join('')}</sst>`,
        '/xl/styles.xml': `<styleSheet xmlns="${MAIN}"><fonts><font/><font><b/></font></fonts><cellXfs>${xfs}</cellXfs></styleSheet>`,
    };
    sheets.forEach((xml, i) => {
        parts[`/xl/worksheets/sheet${i + 1}.xml`] = `<worksheet xmlns="${MAIN}">${xml}</worksheet>`;
    });
    const file = CFB.utils.cfb_new();
    for (const [path, xml] of Object.entries(parts)) CFB.utils.cfb_add(file, path, Buffer.from(xml));
    return new Uint8Array(CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true }) as Buffer);
}

/** `rows` x 20 distinct numbers. */
function dense_sheet(rows: number): string {
    const letters = 'ABCDEFGHIJKLMNOPQRST';
    const lines: string[] = [];
    for (let r = 1; r <= rows; r++) {
        lines.push(`<row r="${r}">${[...letters].map((c, i) => `<c r="${c}${r}"><v>${r * 20 + i}.5</v></c>`).join('')}</row>`);
    }
    return `<dimension ref="A1:T${rows}"/><sheetData>${lines.join('')}</sheetData>`;
}

describe('.xlsx cells held packed until a sheet is filled', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('opens a dense sheet without a keyed entry per cell', async () => {
        const raw = workbook([dense_sheet(500)]);
        const set = vi.spyOn(Map.prototype, 'set');
        const source = await XlsxDataSource.create(raw);
        const sets = set.mock.calls.length;
        set.mockRestore();
        // 10,000 cells. A map entry per cell, then one per distinct number,
        // made a 21 MB workbook take over a gigabyte to open.
        expect(sets).toBeLessThan(2_000);
        expect(source.read_rows(0, 499, 1).rows[0].map((cell) => cell?.raw))
            .toEqual(Array.from({ length: 20 }, (_unused, i) => `${500 * 20 + i}.5`));
    });

    it('writes a repeated date out once per style, and each style its own way', async () => {
        const xfs = '<xf numFmtId="14"/><xf numFmtId="22"/><xf numFmtId="0"/>';
        const rows = Array.from({ length: 300 }, (_unused, r) => `<row r="${r + 1}"><c r="A${r + 1}"><v>${45_000 + r % 3}</v></c>`
            + `<c r="B${r + 1}" s="1"><v>${45_000 + r % 3}</v></c><c r="C${r + 1}" s="2"><v>${45_000 + r % 3}</v></c>`
            + `<c r="D${r + 1}"><f>A1</f><v>45001</v></c></row>`);
        const raw = workbook([`<sheetData>${rows.join('')}</sheetData>`], [], xfs);
        const iso = vi.spyOn(Date.prototype, 'toISOString');
        const source = await XlsxDataSource.create(raw);
        const written = iso.mock.calls.length;
        iso.mockRestore();
        // 900 date cells of three dates in two styles.
        expect(written).toBe(6);
        const { rows: read } = source.read_rows(0, 0, 300);
        for (const r of [0, 1, 2, 298]) {
            const day = `2023-03-${15 + r % 3}T00:00:00.000Z`;
            expect(read[r].map((cell) => [cell?.raw, cell?.rawType, cell?.numericRaw])).toEqual([
                [day, 'date', 45_000 + r % 3], [day, 'date', 45_000 + r % 3], [String(45_000 + r % 3), 'number', undefined],
                ['2023-03-16T00:00:00.000Z', 'date', 45_001],
            ]);
            expect(read[r][0]?.formatted).toBe(`3/${15 + r % 3}/23`);
            expect(read[r][1]?.formatted).toBe(`3/${15 + r % 3}/23 0:00`);
        }
    });

    it('still reads every date of a sheet with more of them than it remembers', async () => {
        const rows = Array.from({ length: 5_000 }, (_unused, r) => `<row r="${r + 1}"><c r="A${r + 1}"><v>${30_000 + r}</v></c></row>`);
        const source = await XlsxDataSource.create(workbook([`<sheetData>${rows.join('')}</sheetData>`], [], '<xf numFmtId="14"/>'));
        const { rows: read } = source.read_rows(0, 0, 5_000);
        const wrong = read.filter(([cell], r) => cell?.numericRaw !== 30_000 + r
            || cell.raw !== new Date(Date.UTC(1899, 11, 30) + (30_000 + r) * 86_400_000).toISOString());
        expect(wrong).toEqual([]);
    });

    it('frees each inflated sheet but never the file it was given', async () => {
        const raw = workbook([dense_sheet(3_000), dense_sheet(10)]);
        const digest = content_digest(raw);
        const read = vi.spyOn(ZipPackage.prototype, 'read');
        const source = await XlsxDataSource.create(raw);
        const observed = observe_xlsx_structure(raw);
        const sheets = read.mock.results.filter((_result, i) => read.mock.calls[i][0].endsWith('sheet1.xml'));
        expect(sheets.length).toBeGreaterThanOrEqual(3);
        for (const { value } of sheets) expect((value as Uint8Array).length).toBe(0);
        expect(content_digest(raw)).toBe(digest);
        expect(observed.support).toHaveLength(2);
        expect(source.read_rows(1, 9, 1).rows[0][19]?.raw).toBe('219.5');
    });

    it('reads cells written out of order, twice, or linked', async () => {
        const source = await XlsxDataSource.create(workbook([
            '<sheetData>'
            + '<row r="3"><c r="B3"><v>3</v></c><c r="A3" t="s"><v>1</v></c></row>'
            + '<row r="1"><c r="A1"><f>1+1</f><v>2</v></c><c r="B1"><v>1</v></c><c r="A1"><v>45000.25</v></c>'
            + '<c r="C1" s="1" t="b"><v>1</v></c><c r="D1" t="str"><v>plain</v></c><c r="E1"><f>B1</f><v>1</v></c></row>'
            + '<row r="9"/>'
            + '</sheetData><hyperlinks><hyperlink ref="A3" location="S1!A1"/><hyperlink ref="B1" location="S1!B1"/>'
            + '<hyperlink ref="F2" location="S1!C1" display="shown"/><hyperlink ref="F2" location="S1!D1"/></hyperlinks>',
        ], ['<t>first</t>', '<r><rPr><b/></rPr><t>ri</t></r><r><t>ch</t></r>'], '<xf numFmtId="0"/><xf numFmtId="0" fontId="1"/>'));
        const sheet = source.meta().sheets[0];
        expect([sheet.rowCount, sheet.columnCount]).toEqual([9, 6]);
        // The later A1 is a plain number, so only E1 is a formula's cell.
        expect(Array.from(sheet.formulaCells ?? [])).toEqual([0, 4]);
        const { rows } = source.read_rows(0, 0, 3);
        expect(rows.map((row) => row.map((cell) => cell?.raw))).toEqual([
            ['45000.25', '1', 'true', 'plain', '1', ''],
            ['', '', '', '', '', 'shown'],
            ['rich', '3', '', '', '', ''],
        ]);
        expect(rows[0][0]).not.toHaveProperty('formula');
        expect(rows[0][1]).toMatchObject({ rawType: 'number', hyperlink: { location: 'S1!B1' } });
        expect(rows[0][2]).toMatchObject({ formatted: 'TRUE', bold: true, rawType: 'boolean' });
        expect(rows[0][4]).toMatchObject({ formula: '=B1', rawType: 'number' });
        expect(rows[1][5]).toMatchObject({ hyperlink: { location: 'S1!D1' } });
        expect(rows[2][0]).toMatchObject({ hyperlink: { location: 'S1!A1' } });
        expect(rows[2][0]?.richText?.runs.map((run) => run.text)).toEqual(['ri', 'ch']);
    });
});
