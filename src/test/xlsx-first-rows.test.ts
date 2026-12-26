// The cut-down read of a worksheet's first rows: the same rows, and the same
// sheet around them, as the whole workbook has, or nothing at all.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { read_xlsx_first_rows, xlsx_first_rows_signature } from '../xlsx-first-rows';
import { ZipPackage } from '../zip-package';
import { build_fixture_xlsx, cell, row, type FixtureSheet } from './helpers/xlsx-structure-fixture';

const FIXTURES = join(__dirname, 'fixtures');
/** Five grid pages, and the row a header takes from the first. */
const FIRST = 501;
const ROWS = 700;

const numbered = (from: number, to: number, make = (r: number) => row(r, [cell(`A${r}`, r)])) =>
    Array.from({ length: to - from + 1 }, (_, index) => make(from + index)).join('');
const sheet = (rows: string, { dimension = `A1:B${ROWS}`, before = '', after = '' } = {}) =>
    `${dimension === '' ? '' : `<dimension ref="${dimension}"/>`}${before}<sheetData>${rows}</sheetData>${after}`;
const workbook = (body: string, spec: { sharedStrings?: readonly string[]; more?: readonly FixtureSheet[] } = {}) => build_fixture_xlsx({
    sheets: [{ name: 'Data', body }, ...(spec.more ?? [])],
    ...(spec.sharedStrings === undefined ? {} : { sharedStrings: spec.sharedStrings }),
});
/** `raw` with its first worksheet part rewritten. */
function rewritten(raw: Uint8Array, part: string, rewrite: (xml: string) => string | Uint8Array): Uint8Array {
    const zip = ZipPackage.open(raw);
    const next = rewrite(Buffer.from(zip.read(part)!).toString('utf8'));
    zip.replace(part, typeof next === 'string' ? Buffer.from(next) : next);
    return zip.write();
}
const SHEET = '/xl/worksheets/sheet1.xml';

async function expect_first_rows_as_whole(raw: Uint8Array, sheet_index = 0) {
    const first = await read_xlsx_first_rows(raw, sheet_index);
    expect(first).toBeDefined();
    const whole = await XlsxDataSource.create(raw);
    expect(first!.source.meta().sheets[sheet_index]).toEqual(whole.meta().sheets[sheet_index]);
    expect(first!.source.read_rows(sheet_index, 0, first!.rows).rows)
        .toStrictEqual(whole.read_rows(sheet_index, 0, first!.rows).rows);
    expect(xlsx_first_rows_signature(first!)).toBe(xlsx_first_rows_signature({ ...first!, source: whole }));
    return first!;
}

describe('the first rows of an .xlsx', () => {
    it('are five pages and a header row, however many follow', async () => {
        const raw = workbook(sheet(numbered(1, ROWS)));
        const first = await expect_first_rows_as_whole(raw);
        expect(first.rows).toBe(FIRST);
        expect(first.source.populated_canonical_rows(0)).toHaveLength(FIRST);
    });

    it('bring the merges, links, formats, rich text and strings of those rows', async () => {
        const strings = Array.from({ length: 900 }, (_, index) => `text ${index}`);
        const raw = rewritten(workbook(sheet(numbered(1, ROWS, (r) => row(r, [
            `<c r="A${r}" t="s"><v>${r === 3 ? 899 : r}</v></c>`,
            r === 4 ? cell('B4', { f: 'A1&"x"' }) : cell(`B${r}`, r / 4, 2),
        ])), {
            after: `<mergeCells count="2"><mergeCell ref="A6:B7"/><mergeCell ref="A600:B601"/></mergeCells>`
                + '<hyperlinks><hyperlink ref="A8" location="Data!A1"/><hyperlink ref="A9:B600" location="Data!A2"/></hyperlinks>',
        }), { sharedStrings: strings }), '/xl/sharedStrings.xml', (xml) => xml.replace(
            '<si><t>text 2</t></si>', '<si><r><rPr><b/></rPr><t>bold</t></r><r><t> plain</t></r></si>'));
        const first = await expect_first_rows_as_whole(raw);
        const { rows } = first.source.read_rows(0, 0, 10);
        expect(rows[1]![0]!.raw).toBe('bold plain');
        expect(rows[2]![0]!.raw).toBe('text 899');
        expect(first.source.meta().sheets[0]!.merges).toHaveLength(2);
        expect(first.source.meta().sheets[0]!.hyperlinkRanges).toHaveLength(1);
    });

    it('keep their strings beside a cell that names none', async () => {
        const raw = workbook(sheet(row(1, ['<c r="A1" t="s"><v>1</v></c>', '<c r="B1" t="s"><v/></c>']) + numbered(2, ROWS)),
            { sharedStrings: ['other', 'head'] });
        expect((await expect_first_rows_as_whole(raw)).source.read_rows(0, 0, 1).rows[0]![0]!.raw).toBe('head');
    });

    it('leave the other worksheets named, and empty', async () => {
        const other = { name: 'Other', body: sheet(numbered(1, 3), { dimension: 'A1:A3' }) };
        const raw = workbook(sheet(numbered(1, 4), { dimension: 'A1:B4' }), { more: [other] });
        const first = await expect_first_rows_as_whole(raw, 1);
        expect(first.source.meta().sheets.map(({ name, rowCount }) => [name, rowCount])).toEqual([['Data', 0], ['Other', 3]]);
    });

    it('are fewer of a wide sheet, and still a page', async () => {
        // 250 columns: 50,000 cells are two pages.
        const raw = workbook(sheet(numbered(1, ROWS - 1) + row(ROWS, [cell(`IP${ROWS}`, 1)]), { dimension: `A1:IP${ROWS}` }));
        expect((await expect_first_rows_as_whole(raw)).rows).toBe(201);
    });

    it('allow a row to number itself after another attribute, and rows to be missing', async () => {
        const raw = workbook(sheet(
            '<row spans="1:2" r="2"><c r="B2"><v>2</v></c></row><row r="9" ht="30"><c r="A9"><v>9</v></c></row>'
            + row(ROWS, [cell(`A${ROWS}`, 1)])));
        await expect_first_rows_as_whole(raw);
    });

    it('give a sheet declared larger than its cells the extent the whole of it has', async () => {
        const first = await expect_first_rows_as_whole(workbook(sheet(numbered(1, 400), { dimension: 'A1:D900' })));
        expect(first.source.meta().sheets[0]).toMatchObject({ rowCount: 900, columnCount: 4 });
    });

    const plain = () => workbook(sheet(numbered(1, ROWS)));
    it.each<[string, () => Uint8Array]>([
        ['no <dimension>', () => workbook(sheet(numbered(1, ROWS), { dimension: '' }))],
        ['a <dimension> of one cell', () => workbook(sheet(numbered(1, ROWS), { dimension: 'A1' }))],
        ['a <dimension> that ends above the last row', () => workbook(sheet(numbered(1, ROWS), { dimension: 'A1:B699' }))],
        ['a <dimension> narrower than the first rows', () => workbook(sheet(numbered(1, ROWS, (r) => row(r, [cell(`C${r}`, 1)]))))],
        ['rows out of order', () => workbook(sheet(numbered(1, 650) + numbered(660, ROWS) + row(655, [cell('A655', 1)])))],
        ['a row given twice, far down', () => workbook(sheet(numbered(1, ROWS - 1) + row(2, [cell('B2', 7)])))],
        ['a row without a number, far down', () => workbook(sheet(numbered(1, 698) + '<row><c><v>1</v></c></row>'))],
        ['no numbers on its rows', () => workbook(sheet(numbered(1, ROWS, () => '<row><c><v>1</v></c></row>')))],
        ['a prefixed root', () => rewritten(plain(), SHEET, (xml) => xml
            .replace(/<(\/?)([a-z])/gi, '<$1x:$2').replace('xmlns=', 'xmlns:x='))],
        ['UTF-16', () => rewritten(plain(), SHEET, (xml) =>
            Buffer.from(`\uFEFF${xml.replace('UTF-8', 'UTF-16')}`, 'utf16le'))],
        ['another declared encoding', () => rewritten(plain(), SHEET, (xml) => xml.replace('UTF-8', 'ISO-8859-1'))],
        ['a comment holding a row', () => workbook(sheet(numbered(1, 600) + '<!-- <row r="1"> -->' + numbered(601, ROWS)))],
        ['CDATA holding an end tag', () => workbook(sheet(numbered(1, ROWS, (r) => row(r,
            [`<c r="A${r}" t="inlineStr"><is><t><![CDATA[</sheetData>]]></t></is></c>`]))))],
        ['a processing instruction', () => workbook(sheet(numbered(1, ROWS), { after: '<?note </sheetData> ?>' }))],
        ['an alternative block', () => workbook(sheet(numbered(1, ROWS), {
            after: '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"/>',
        }))],
        ['a shared formula written in full below them', () => workbook(sheet(numbered(1, ROWS, (r) => row(r, [
            r === 5 ? `<c r="A5"><f t="shared" si="0"/><v>1</v></c>`
                : r === 650 ? `<c r="A650"><f t="shared" ref="A5:A650" si="0">B650+1</f><v>1</v></c>` : cell(`A${r}`, r),
        ]))))],
        ['no rows', () => workbook(sheet(''))],
        ['bytes that are no package', () => new Uint8Array([1, 2, 3])],
    ])('are not guessed at in a worksheet with %s', async (_name, bytes) => {
        expect(await read_xlsx_first_rows(bytes(), 0)).toBeUndefined();
    });

    it('are none for a worksheet the workbook does not have', async () => {
        expect(await read_xlsx_first_rows(plain(), 0)).toBeDefined();
        expect(await read_xlsx_first_rows(plain(), 1)).toBeUndefined();
    });

    it('are seen to differ when a cell further down replaces one of theirs', async () => {
        // Its row is numbered in order; only the whole read sees the cell.
        const raw = workbook(sheet(numbered(1, ROWS - 1) + `<row r="${ROWS}"><c r="A2"><v>99</v></c><c r="A${ROWS}"><v>1</v></c></row>`));
        const first = (await read_xlsx_first_rows(raw, 0))!;
        const whole = await XlsxDataSource.create(raw);
        expect(whole.read_rows(0, 1, 1).rows[0]![0]!.raw).toBe('99');
        expect(xlsx_first_rows_signature({ ...first, source: whole })).not.toBe(xlsx_first_rows_signature(first));
    });

    it('match the whole of every fixture they are given for', async () => {
        const given: string[] = [];
        const names = (readdirSync(FIXTURES, { recursive: true }) as string[]).filter((name) => name.endsWith('.xlsx'));
        for (const name of names) {
            const raw = new Uint8Array(readFileSync(join(FIXTURES, name)));
            const first = await read_xlsx_first_rows(raw, 0);
            if (first === undefined) continue;
            given.push(name);
            const whole = await XlsxDataSource.create(raw);
            expect(xlsx_first_rows_signature({ ...first, source: whole }), name).toBe(xlsx_first_rows_signature(first));
        }
        expect(given.length).toBeGreaterThan(names.length / 2);
    }, 60_000);
});

