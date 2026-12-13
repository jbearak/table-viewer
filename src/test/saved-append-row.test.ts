import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { write_xlsx_cell_edits } from '../xlsx-package';
import { ZipPackage } from '../zip-package';
import {
    first_changed_saved_row,
    first_unremovable_saved_row,
    persisted_saved_row_snapshot,
    physical_row_format,
    physical_row_receipt_reader,
    saved_row_snapshot_fingerprint,
    saved_row_unchanged,
    source_row_cells_for_fingerprint,
} from '../saved-append-row';
import type { DataSource } from '../data-source/interface';
import { own_saved_appended_row_snapshot, type SavedAppendedRowSnapshot } from '../pending-changes';

const enc = new TextEncoder();

/** What a save receipt records for the row at `source_row`, as it is now. */
function snapshot_of(
    source: DataSource,
    source_row: number,
    xlsx_bytes: Uint8Array | undefined,
) {
    const cells = source_row_cells_for_fingerprint(source, 0, source_row);
    // A save reads kinds back only from a workbook.
    if (xlsx_bytes === undefined) {
        return persisted_saved_row_snapshot({ cells }, physical_row_format(source, 0, source_row, undefined), cells);
    }
    const reader = physical_row_receipt_reader(source, 0, [source_row], xlsx_bytes);
    return persisted_saved_row_snapshot(
        { cells }, reader.format_at(0), cells, reader.value_kinds_at(0, cells), reader.digest_at(0),
    );
}

const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const COMMENTS_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments';
const THREADED_TYPE = 'http://schemas.microsoft.com/office/2017/10/relationships/threadedComment';

/**
 * `basic.xlsx` with its first worksheet's relationships replaced by `rels`
 * (no part when null), plus the given parts, as another program would leave it.
 */
function with_sheet_parts(
    bytes: Uint8Array,
    rels: string | null,
    parts: Record<string, string> = {},
): Uint8Array {
    const zip = ZipPackage.open(bytes);
    if (rels !== null) zip.add('/xl/worksheets/_rels/sheet1.xml.rels', enc.encode(rels));
    for (const [path, xml] of Object.entries(parts)) zip.add(path, enc.encode(xml));
    return zip.write();
}

function relationships(...entries: readonly [type: string, target: string][]): string {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${RELS_NS}">${
        entries.map(([type, target], index) =>
            `<Relationship Id="rId${index + 1}" Type="${type}" Target="${target}"/>`).join('')
    }</Relationships>`;
}

/** A notes part holding one note on each of `refs`. */
function notes(...refs: readonly string[]): string {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + '<authors><author>Maria</author></authors><commentList>'
        + refs.map((ref) => `<comment ref="${ref}" authorId="0"><text><r><t>Approved by Maria</t></r></text></comment>`).join('')
        + '</commentList></comments>';
}

/** A threaded-comments part: one thread with a reply on each of `refs`. */
function threads(...refs: readonly string[]): string {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments">'
        + refs.map((ref, index) => {
            const id = `{00000000-0000-0000-0000-00000000000${index}}`;
            return `<threadedComment ref="${ref}" dT="2026-01-01T00:00:00.00" personId="{00000000-0000-0000-0000-0000000000AA}" id="${id}"><text>Approved</text></threadedComment>`
                + `<threadedComment ref="${ref}" dT="2026-01-01T00:00:00.00" personId="{00000000-0000-0000-0000-0000000000AA}" id="{10000000-0000-0000-0000-00000000000${index}}" parentId="${id}"><text>Agreed</text></threadedComment>`;
        }).join('')
        + '</ThreadedComments>';
}

describe('saved appended rows', () => {
    it('recognizes an untouched CSV tail row and notices a changed one', async () => {
        const saved_source = await build_source_from_buffer(
            enc.encode('name,qty\nwidget,1\nadded,2\n'),
            'table.csv',
        );
        const last = saved_source.meta().sheets[0].sourceRowCount - 1;
        const saved = { sourceRow: last, savedRow: snapshot_of(saved_source, last, undefined) };
        expect(saved.savedRow.format).toEqual({ kind: 'none' });
        expect(saved_row_unchanged(saved_source, 0, saved, undefined)).toBe(true);

        const edited = await build_source_from_buffer(
            enc.encode('name,qty\nwidget,1\nadded,3\n'),
            'table.csv',
        );
        expect(saved_row_unchanged(edited, 0, saved, undefined)).toBe(false);
    });

    it('compares an XLSX tail row by its cells and its captured package format', async () => {
        const bytes = new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'basic.xlsx')));
        const source = await build_source_from_buffer(bytes, 'book.xlsx');
        const last = source.meta().sheets[0].sourceRowCount - 1;
        const savedRow = snapshot_of(source, last, bytes);
        expect(savedRow.format.kind).toBe('xlsx');
        expect(saved_row_unchanged(source, 0, { sourceRow: last, savedRow }, bytes)).toBe(true);

        // The same cells saved with no format (as a CSV save would record
        // them) no longer match the workbook's physical row.
        const unformatted = { ...savedRow, format: { kind: 'none' as const } };
        expect(saved_row_unchanged(
            source,
            0,
            { sourceRow: last, savedRow: unformatted },
            bytes,
        )).toBe(false);
        // Another row's content does not pass for the saved one.
        expect(saved_row_unchanged(source, 0, { sourceRow: last - 1, savedRow }, bytes))
            .toBe(false);
    });

    it('ignores viewer-only state when comparing', async () => {
        const source = await build_source_from_buffer(
            enc.encode('name\nadded\n'),
            'table.csv',
        );
        const last = source.meta().sheets[0].sourceRowCount - 1;
        const cells = source_row_cells_for_fingerprint(source, 0, last);
        const savedRow = persisted_saved_row_snapshot(
            { cells, viewerRowHeight: 40, highlights: { 0: 'yellow' } as never },
            { kind: 'none' },
            cells,
        );
        expect(saved_row_unchanged(source, 0, { sourceRow: last, savedRow }, undefined))
            .toBe(true);
    });

    it('refuses a row that no longer exists', async () => {
        const source = await build_source_from_buffer(enc.encode('name\nadded\n'), 'table.csv');
        const savedRow = snapshot_of(source, source.meta().sheets[0].sourceRowCount - 1, undefined);
        expect(() => saved_row_unchanged(source, 0, { sourceRow: 5, savedRow }, undefined))
            .toThrow(/no longer available/u);
    });

    it('checks many saved XLSX rows with one read of the worksheet', async () => {
        // Undo of a large paste checks every saved row; each check reopened
        // the package and scanned the whole worksheet.
        const bytes = new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'basic.xlsx')));
        const source = await build_source_from_buffer(bytes, 'book.xlsx');
        const rows = source.meta().sheets[0].sourceRowCount;
        const saved = Array.from({ length: rows }, (_, row) => ({
            sourceRow: row,
            savedRow: snapshot_of(source, row, bytes),
        }));
        expect(saved.length).toBeGreaterThan(1);
        const reads = vi.spyOn(ZipPackage.prototype, 'read');
        try {
            expect(first_changed_saved_row(source, 0, saved, bytes)).toBe(-1);
            // The worksheet, and its relationships (for notes), once each.
            const paths = reads.mock.calls.map(([path]) => path);
            expect(paths.filter((path) => path === '/xl/worksheets/sheet1.xml')).toHaveLength(1);
            expect(paths.filter((path) => path === '/xl/sharedStrings.xml')).toHaveLength(1);
            expect(paths.filter((path) => path === '/xl/worksheets/_rels/sheet1.xml.rels'))
                .toHaveLength(1);
        } finally {
            reads.mockRestore();
        }
        const changed = saved.map((entry, index) => index === 1
            ? { ...entry, savedRow: { ...entry.savedRow, format: { kind: 'none' as const } } }
            : entry);
        expect(first_changed_saved_row(source, 0, changed, bytes)).toBe(1);

        // A later row that can't be read doesn't hide an earlier change: the
        // rows are still compared in order.
        const zip = ZipPackage.open(bytes);
        const sheet = Buffer.from(zip.read('/xl/worksheets/sheet1.xml')!).toString('utf8');
        zip.replace('/xl/worksheets/sheet1.xml', Buffer.from(
            sheet.replace('<row r="3" ', '<row r="3" ht="-1" '),
            'utf8',
        ));
        const broken = zip.write();
        expect(() => first_changed_saved_row(source, 0, saved, broken)).toThrow(/invalid height/);
        expect(first_changed_saved_row(source, 0, changed, broken)).toBe(1);
    });
    describe('by what each stored cell is', () => {
        const basic = new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'basic.xlsx')));
        const SHEET = '/xl/worksheets/sheet1.xml';

        /**
         * `basic.xlsx` with worksheet row 3 (the last row) holding `cells`, as
         * another program would store it, plus a rich shared string at index 11
         * and a Text-formatted (`@`) cell style at index 2.
         */
        function with_last_row(cells: string, row_attributes = ''): Uint8Array {
            const zip = ZipPackage.open(basic);
            const sheet = Buffer.from(zip.read(SHEET)!).toString('utf8');
            const row = sheet.replace(
                /<row r="3" [^>]*>.*?<\/row>/u,
                `<row r="3" spans="1:4"${row_attributes}>${cells}</row>`,
            );
            expect(row).not.toBe(sheet);
            zip.replace(SHEET, Buffer.from(row, 'utf8'));
            const sst = Buffer.from(zip.read('/xl/sharedStrings.xml')!).toString('utf8');
            zip.replace('/xl/sharedStrings.xml', Buffer.from(sst
                .replace('count="11" uniqueCount="11"', 'count="12" uniqueCount="12"')
                .replace('</sst>', '<si><r><rPr><b/></rPr><t>Bob</t></r></si></sst>'), 'utf8'));
            const styles = Buffer.from(zip.read('/xl/styles.xml')!).toString('utf8');
            zip.replace('/xl/styles.xml', Buffer.from(styles
                .replace('<cellXfs count="2">', '<cellXfs count="3">')
                .replace('</cellXfs>', '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'), 'utf8'));
            return zip.write();
        }

        /** Whether the last row of `saved` still verifies once it reads as `now`. */
        async function verifies(saved: string, now: string): Promise<boolean> {
            const saved_bytes = with_last_row(saved);
            const before = await build_source_from_buffer(saved_bytes, 'book.xlsx');
            const savedRow = snapshot_of(before, 2, saved_bytes);
            const now_bytes = with_last_row(now);
            const after = await build_source_from_buffer(now_bytes, 'book.xlsx');
            return saved_row_unchanged(after, 0, { sourceRow: 2, savedRow }, now_bytes);
        }

        it('counts a value stored again as another kind with the same text as changed', async () => {
            const cases: readonly [saved: string, now: string][] = [
                // A product ID corrected from a number to text.
                ['<c r="A3"><v>42</v></c>', '<c r="A3" t="inlineStr"><is><t>42</t></is></c>'],
                ['<c r="A3" t="inlineStr"><is><t>42</t></is></c>', '<c r="A3"><v>42</v></c>'],
                ['<c r="A3" t="b"><v>1</v></c>', '<c r="A3" t="inlineStr"><is><t>true</t></is></c>'],
                ['<c r="A3" t="e"><v>#N/A</v></c>', '<c r="A3" t="inlineStr"><is><t>#N/A</t></is></c>'],
                ['<c r="A3"><f>1+1</f><v>2</v></c>', '<c r="A3" t="inlineStr"><is><t>=1+1</t></is></c>'],
                ['<c r="A3" s="1"><v>45078</v></c>', '<c r="A3" s="1" t="inlineStr"><is><t>2023-06-01T00:00:00.000Z</t></is></c>'],
                // A date serial and an ISO date cell show the same date.
                ['<c r="A3" s="1"><v>45078</v></c>', '<c r="A3" s="1" t="d"><v>2023-06-01T00:00:00.000Z</v></c>'],
                // The reader renders no formula for a What-If data table or a
                // shared formula whose master is gone; the stored cell has one.
                ['<c r="A3"><v>42</v></c>', '<c r="A3"><f t="dataTable" ref="A3" r1="A1"/><v>42</v></c>'],
                ['<c r="A3"><v>42</v></c>', '<c r="A3"><f t="shared" si="9"/><v>42</v></c>'],
                // A formula with no cached result, in a cell the row left blank.
                ['<c r="A3"><v>42</v></c>', '<c r="A3"><v>42</v></c><c r="B3"><f t="dataTable" ref="B3" r1="A1"/></c>'],
                ['<c r="A3"><v>42</v></c>', '<c r="A3"><v>42</v></c><c r="B3"><f t="shared" si="9"/></c>'],
            ];
            for (const [saved, now] of cases) {
                expect(await verifies(saved, saved), saved).toBe(true);
                expect(await verifies(saved, now), `${saved} -> ${now}`).toBe(false);
            }
        });

        it('keeps a styled blank whose value element is empty', async () => {
            for (const blank of [
                '<c r="B3" s="1"><v/></c>',
                '<c r="B3" s="1"><v></v></c>',
                '<c r="B3" t="inlineStr"><is/></c>',
                // A comment is no character data.
                '<c r="B3" s="1"><v><!-- blank --></v></c>',
                '<c r="B3" t="inlineStr"><is><t><!-- blank --></t></is></c>',
            ]) {
                const row = `<c r="A3"><v>42</v></c>${blank}`;
                expect(await verifies(row, row), row).toBe(true);
            }
            // A zero is a value, and a stored blank another program fills is a change.
            expect(await verifies('<c r="A3"><v>0</v></c>', '<c r="A3"><v>0</v></c>')).toBe(true);
            expect(await verifies(
                '<c r="A3"><v>42</v></c><c r="B3" s="1"><v><!-- blank --></v></c>',
                '<c r="A3"><v>42</v></c><c r="B3" s="1"><f t="dataTable" ref="B3" r1="A1"/></c>',
            )).toBe(false);
        });

        it('reads an inline string as text when any of its runs holds some', async () => {
            const row = '<c r="A3" t="inlineStr"><is><r><t></t></r><r><rPr><b/></rPr><t>Bob</t></r></is></c>';
            const bytes = with_last_row(row);
            const source = await build_source_from_buffer(bytes, 'book.xlsx');
            const savedRow = snapshot_of(source, 2, bytes);
            expect(savedRow.valueKinds).toBe('t');
            // As an older receipt records it, the text verifies.
            const { valueKinds: _, rowXmlDigest: _digest, ...older_row } = savedRow;
            expect(saved_row_unchanged(source, 0, { sourceRow: 2, savedRow: older_row }, bytes)).toBe(true);
            expect(await verifies(row, row)).toBe(true);
            expect(await verifies(row, '<c r="A3"><v>42</v></c>')).toBe(false);
        });

        it('keeps text the same kind however it is stored', async () => {
            expect(await verifies(
                '<c r="A3" t="s"><v>5</v></c>',
                '<c r="A3" t="inlineStr"><is><t>Bob</t></is></c>',
            )).toBe(true);
            expect(await verifies(
                '<c r="A3" t="s"><v>5</v></c>',
                '<c r="A3" t="str"><v>Bob</v></c>',
            )).toBe(true);
            expect(await verifies(
                '<c r="A3" t="s"><v>11</v></c>',
                '<c r="A3" t="inlineStr"><is><r><rPr><b/></rPr><t>Bob</t></r></is></c>',
            )).toBe(true);
        });

        it('follows the shared string even if only a run property changes in the strings part', async () => {
            const bytes = with_last_row('<c r="A3" t="s"><v>11</v></c>');
            const before = await build_source_from_buffer(bytes, 'book.xlsx');
            const savedRow = snapshot_of(before, 2, bytes);
            const zip = ZipPackage.open(bytes);
            const part = '/xl/sharedStrings.xml';
            const xml = Buffer.from(zip.read(part)!).toString('utf8');
            zip.replace(part, enc.encode(xml.replace('<b/>', '<b/><vertAlign val="superscript"/>')));
            const changed = zip.write();
            const after = await build_source_from_buffer(changed, 'book.xlsx');
            expect(saved_row_unchanged(after, 0, { sourceRow: 2, savedRow }, changed)).toBe(false);
        });

        it('compares expanded names, attributes and content beyond the display model', async () => {
            const cell = '<c r="A3" xmlns:x="urn:one" x:key="abc"><v>42</v></c>';
            expect(await verifies(cell, '<c xmlns:y="urn:one" y:key="a&#98;c" t="n" r="A3">\n<v>42</v></c>'))
                .toBe(true);
            expect(await verifies(cell, cell.replace('urn:one', 'urn:two'))).toBe(false);
            expect(await verifies(cell, cell.replace('abc', 'def'))).toBe(false);
            expect(await verifies(cell, cell.replace('</c>', '<extLst><ext uri="test"/></extLst></c>')))
                .toBe(false);
        });

        // Cut can carry a cell's opaque extension markup into a new row.
        // Change only its payload, without a workbook rewrite stripping it.
        function extension(payload: string): string {
            return '<c r="A3"><v>42</v><extLst><ext uri="test">' + payload + '</ext></extLst></c>';
        }

        it('preserves significant whitespace inside an extension', async () => {
            const cell = extension('<p:payload xmlns:p="urn:p" xml:space="preserve"> <p:field/></p:payload>');
            expect(await verifies(cell, cell)).toBe(true);
            expect(await verifies(cell, cell.replace('> <', '>  <'))).toBe(false);
        });

        it('compares the namespace of a type named in an extension', async () => {
            const cell = extension('<p:payload xmlns:p="urn:p" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
                + 'xmlns:t="urn:one" xsi:type="t:value"/>');
            expect(await verifies(cell, cell)).toBe(true);
            expect(await verifies(cell, cell.replace('urn:one', 'urn:two'))).toBe(false);
            expect(await verifies(cell, cell.replace('xmlns:t', 'xmlns:q').replace('t:value', 'q:value'))).toBe(true);
        });

        it('keeps namespace bindings used by opaque extension values', async () => {
            const cell = extension('<p:data xmlns:p="urn:p" xmlns:t="urn:one" kind="t:name">t:text</p:data>');
            expect(await verifies(cell, cell)).toBe(true);
            expect(await verifies(cell, cell.replace('urn:one', 'urn:two'))).toBe(false);
        });

        it.each(['kind="[t:name]"/>', 'kind="/p:x/t:name"/>', '>@t:name</p:data>', 'select="/root[1e1-t:item=7]"/>'])(
            'resolves prefixes inside punctuation in opaque extension data (%s)', async (payload) => {
                const cell = extension(`<p:data xmlns:p="urn:p" xmlns:t="urn:one" ${payload}`);
                expect(await verifies(cell, cell.replace('urn:one', 'urn:two'))).toBe(false);
                const renamed = cell.replaceAll('p:data', 'q:data').replace('xmlns:p', 'xmlns:q="urn:p" xmlns:p');
                expect(await verifies(cell, renamed)).toBe(true);
            },
        );

        it('bounds the serialized row when opaque fields share many namespace bindings', async () => {
            const prefixes = Array.from({ length: 60 }, (_, i) => 'a'.repeat(i + 1));
            const declarations = prefixes.map((prefix) => `xmlns:${prefix}="urn:${prefix}"`).join(' ');
            const field = `<p:field>${prefixes.at(-1)}</p:field>`;
            const cells = extension(`<p:data xmlns:p="urn:p" ${declarations}>${field.repeat(100)}</p:data>`);
            const bytes = with_last_row(cells);
            const source = await build_source_from_buffer(bytes, 'book.xlsx');
            const reader = physical_row_receipt_reader(source, 0, [2], bytes);
            const stringify = vi.spyOn(JSON, 'stringify');
            try {
                expect(reader.digest_at(0)).toMatch(/^2:[a-f0-9]{64}$/u);
                // Repeating all matching prefixes in every field makes this
                // row over half a million characters long during hashing.
                const sizes = stringify.mock.results.map((result) => result.value?.length ?? 0);
                expect(Math.max(...sizes)).toBeLessThan(cells.length * 4);
            } finally {
                stringify.mockRestore();
            }
            expect(await verifies(cells, cells.replace('urn:aaa"', 'urn:new"'))).toBe(false);
        });

        it('recognizes XML name characters beyond identifier letters in a selector', async () => {
            const cell = extension('<p:data xmlns:p="urn:p" xmlns:🍎="urn:one" select="/🍎:name"/>');
            expect(await verifies(cell, cell)).toBe(true);
            expect(await verifies(cell, cell.replace('urn:one', 'urn:two'))).toBe(false);
        });

        it.each(['mc:Ignorable', 'mc:MustUnderstand', 'Requires'])(
            'resolves the bare prefixes listed in %s', async (attribute) => {
                const cell = extension('<mc:Choice xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
                    + `xmlns:t="urn:one" xmlns:u="urn:one" ${attribute}="t u"><u:option/></mc:Choice>`);
                expect(await verifies(cell, cell.replace('xmlns:t="urn:one"', 'xmlns:t="urn:two"'))).toBe(false);
                const renamed = cell.replace('xmlns:t', 'xmlns:q').replace('"t u"', '"q u"');
                expect(await verifies(cell, renamed)).toBe(true);
            },
        );

        it('keeps the writer’s plain text equivalent when another program shares it', async () => {
            expect(await verifies(
                '<c r="A3" t="inlineStr"><is><t xml:space="preserve">Bob</t></is></c>',
                '<c r="A3" t="s"><v>5</v></c>',
            )).toBe(true);
        });

        it('preserves exact stored decimals even when they round to the same number', async () => {
            const number = (value: string) => `<c r="A3"><v>${value}</v></c>`;
            expect(await verifies(number('1.0e-3'), number('0.001'))).toBe(true);
            expect(await verifies(number('1e-320'), number('1.00001e-320'))).toBe(false);
        });

        it('resolves string escapes once across inline and shared strings', async () => {
            const shared = '<c r="A3" t="s"><v>5</v></c>';
            const inline = (text: string) => `<c r="A3" t="inlineStr"><is><t>${text}</t></is></c>`;
            expect(await verifies(shared, inline('Bo_x0062_'))).toBe(true);
            expect(await verifies(shared, inline('Bo_x005F_x0062_'))).toBe(false);
            expect(await verifies(inline('_xD800_'), inline('�'))).toBe(false);
        });

        it('ignores regenerated row hints only in their own namespaces', async () => {
            const cell = '<c r="A3"><v>0.001</v></c>';
            const original = with_last_row(cell);
            const zip = ZipPackage.open(original);
            const xml = Buffer.from(zip.read(SHEET)!).toString('utf8');
            zip.replace(SHEET, enc.encode(xml.replace('<row r="3" spans="1:4">', '<row r="3">')));
            const bytes = zip.write();
            const before = await build_source_from_buffer(bytes, 'book.xlsx');
            const savedRow = snapshot_of(before, 2, bytes);
            const verifies_hints = async (uri: string) => {
                const now = with_last_row('<c r="A3" t="n"><v>1E-3</v></c>', ` xmlns:a="${uri}" a:dyDescent="0.25"`);
                const after = await build_source_from_buffer(now, 'book.xlsx');
                return saved_row_unchanged(after, 0, { sourceRow: 2, savedRow }, now);
            };
            expect(await verifies_hints('http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac')).toBe(true);
            expect(await verifies_hints('urn:other')).toBe(false);
        });

        it('can verify rows with template flags, rich text, escaped text and different stored types', async () => {
            for (const cells of [
                '<c r="A3" t="inlineStr"><is><t xml:space="preserve"> a\nb_x005F_x1234_ </t></is></c>',
                '<c r="A3" t="inlineStr"><is><r><rPr><b/></rPr><t>字</t></r><rPh sb="0" eb="1"><t>ジ</t></rPh></is></c>',
                '<c r="A3"><f>1+1</f><v>2</v></c><c r="B3" s="1"/>',
                '<c r="A3" t="b"><v>1</v></c><c r="B3" t="e"><v>#N/A</v></c>',
                '<c r="A3" t="d"><v>2023-06-01T00:00:00.000Z</v></c>',
            ]) {
                const bytes = with_last_row(cells,
                    ' ht="20" customHeight="1" s="1" customFormat="1" thickTop="1" thickBot="1" ph="1"');
                const source = await build_source_from_buffer(bytes, 'book.xlsx');
                const savedRow = snapshot_of(source, 2, bytes);
                expect(savedRow.rowXmlDigest, cells).toMatch(/^2:[a-f0-9]{64}$/u);
                expect(saved_row_unchanged(source, 0, { sourceRow: 2, savedRow }, bytes), cells).toBe(true);
            }
        });

        it('keeps an unverifiable receipt distinct from a legacy receipt', async () => {
            const source = await build_source_from_buffer(basic, 'book.xlsx');
            const saved = snapshot_of(source, 2, basic);
            const { rowXmlDigest: _, ...legacy } = saved;
            const marker = own_saved_appended_row_snapshot({ ...saved, rowXmlDigest: null });
            expect(marker.rowXmlDigest).toBeNull();
            expect(saved_row_snapshot_fingerprint(marker)).not.toBe(saved_row_snapshot_fingerprint(legacy));
            expect(saved_row_snapshot_fingerprint(saved)).not.toBe(saved_row_snapshot_fingerprint(legacy));
            expect(saved_row_unchanged(source, 0, { sourceRow: 2, savedRow: legacy }, basic)).toBe(true);
            expect(first_unremovable_saved_row(source, 0, [{ sourceRow: 2, savedRow: marker }], basic))
                .toEqual({ index: 0, reason: 'changed' });
            expect(() => own_saved_appended_row_snapshot({ ...saved, rowXmlDigest: 'bad' })).toThrow();
        });

        it('keeps the row when only a hyperlink outside its XML changed', async () => {
            const original = with_last_row('<c r="A3"><v>42</v></c>');
            const linked = (ref: string, location: string) => {
                const zip = ZipPackage.open(original);
                const xml = Buffer.from(zip.read(SHEET)!).toString();
                zip.replace(SHEET, enc.encode(xml.replace('</sheetData>',
                    `</sheetData><hyperlinks><hyperlink ref="${ref}" location="${location}"/></hyperlinks>`)));
                return zip.write();
            };
            for (const [before, after] of [
                [original, linked('B3', 'People!A1')],
                [linked('B3', 'People!A1'), original],
                [linked('A3', 'People!A1'), linked('A3', 'People!A2')],
            ]) {
                const savedRow = snapshot_of(await build_source_from_buffer(before, 'book.xlsx'), 2, before);
                const source = await build_source_from_buffer(after, 'book.xlsx');
                expect(snapshot_of(source, 2, after).rowXmlDigest).toBe(savedRow.rowXmlDigest);
                expect(saved_row_unchanged(source, 0, { sourceRow: 2, savedRow }, after)).toBe(false);
            }
        });

        it.each([
            ['B3', ''],
            // A pre-existing label becomes visible when the empty cell goes
            // away, even if the hyperlink spells its coordinate differently.
            ['b03', ' display="Approved by Maria"'],
        ])('keeps a link-only label at %s when the empty cell disappears', async (ref, original_label) => {
            const linked = (cell: string, label: string) => {
                const zip = ZipPackage.open(with_last_row('<c r="A3"><v>42</v></c>' + cell));
                const xml = Buffer.from(zip.read(SHEET)!).toString();
                zip.replace(SHEET, enc.encode(xml.replace('</sheetData>',
                    `</sheetData><hyperlinks><hyperlink ref="${ref}" location="People!A1"${label}/></hyperlinks>`)));
                return zip.write();
            };
            const before = linked('<c r="B3"/>', original_label);
            const savedRow = snapshot_of(await build_source_from_buffer(before, 'book.xlsx'), 2, before);
            const after = linked('', ' display="Approved by Maria"');
            const source = await build_source_from_buffer(after, 'book.xlsx');
            expect(source_row_cells_for_fingerprint(source, 0, 2)[1].value).toBe('Approved by Maria');
            expect(saved_row_unchanged(source, 0, { sourceRow: 2, savedRow }, after)).toBe(false);
        });

        it.each([
            ['<hyperlink ref="B3:C3" location="People!A1" display="Approved"/>', 'Original'],
            ['<hyperlink ref="B03" location="People!A1"/>', ''],
        ])('keeps a row when the visible label changes after %s', async (first, original) => {
            const linked = (links: string) => {
                const zip = ZipPackage.open(with_last_row('<c r="A3"><v>42</v></c>'));
                const xml = Buffer.from(zip.read(SHEET)!).toString();
                zip.replace(SHEET, enc.encode(xml.replace('</sheetData>', '</sheetData><hyperlinks>'
                    + links + '<hyperlink ref="B3" location="People!A1" display="Original"/></hyperlinks>')));
                return zip.write();
            };
            const approved = '<hyperlink ref="B03" location="People!A1" display="Approved"/>';
            // A multi-cell range cannot supply cell text. An earlier, unlabelled
            // singleton can also hide another label at the same coordinate.
            const before = linked(first + (original === '' ? approved : ''));
            const savedRow = snapshot_of(await build_source_from_buffer(before, 'book.xlsx'), 2, before);
            expect(savedRow.cells[1].value).toBe(original);
            const after = linked(approved);
            const source = await build_source_from_buffer(after, 'book.xlsx');
            expect(source_row_cells_for_fingerprint(source, 0, 2)[1].value).toBe('Approved');
            expect(saved_row_unchanged(source, 0, { sourceRow: 2, savedRow }, after)).toBe(false);
        });

        it.each([' B03 ', 'B3:B3'])('keeps an edited label on a one-cell rectangle %s', async (ref) => {
            // The reader treats these as ranges, and the writer never spells
            // a one-cell link this way: one on a saved row was there before
            // the row, and Undo keeps it. A receipt that recorded it (written
            // by a version that appended onto it) still reads an edited
            // label, which appears nowhere as the stored cell value, as a change.
            const linked = (label: string) => {
                const zip = ZipPackage.open(with_last_row('<c r="A3"><v>42</v></c><c r="B3"><v>7</v></c>'));
                const xml = Buffer.from(zip.read(SHEET)!).toString();
                zip.replace(SHEET, enc.encode(xml.replace('</sheetData>',
                    `</sheetData><hyperlinks><hyperlink ref="${ref}" location="People!A1" display="${label}"/></hyperlinks>`)));
                return zip.write();
            };
            const before = linked('Original');
            const source = await build_source_from_buffer(before, 'book.xlsx');
            const savedRow = snapshot_of(source, 2, before);
            expect(first_unremovable_saved_row(source, 0, [{ sourceRow: 2, savedRow }], before))
                .toEqual({ index: 0, reason: 'olderReceipt' });
            const after = linked('Approved');
            const changed = await build_source_from_buffer(after, 'book.xlsx');
            expect(first_unremovable_saved_row(changed, 0, [{ sourceRow: 2, savedRow }], after))
                .toEqual({ index: 0, reason: 'changed' });
        });

        it.each([
            ['a stored value', '<c r="B3"><v>7</v></c>'],
            ['no cell of its own', ''],
        ])('reads a digest-less receipt over a B3:B3 link on %s as the version that wrote it did', async (_name, b3) => {
            // Those versions showed neither the link nor its label, and a
            // receipt they wrote records the row without them.
            const row = (cell: string, link: boolean) => {
                const zip = ZipPackage.open(with_last_row('<c r="A3"><v>42</v></c>' + cell));
                const xml = Buffer.from(zip.read(SHEET)!).toString();
                if (link) zip.replace(SHEET, enc.encode(xml.replace('</sheetData>', '</sheetData><hyperlinks>'
                    + '<hyperlink ref="B3:B3" location="People!A1" display="Label"/></hyperlinks>')));
                return zip.write();
            };
            const plain = row(b3, false);
            const { rowXmlDigest: _digest, valueKinds: _kinds, ...savedRow } =
                snapshot_of(await build_source_from_buffer(plain, 'book.xlsx'), 2, plain);
            const linked = row(b3, true);
            const source = await build_source_from_buffer(linked, 'book.xlsx');
            expect(source_row_cells_for_fingerprint(source, 0, 2)[1]).toMatchObject({
                value: b3 === '' ? 'Label' : '7',
                link: { kind: 'internal', location: 'People!A1' },
            });
            expect(first_unremovable_saved_row(source, 0, [{ sourceRow: 2, savedRow }], linked))
                .toEqual({ index: 0, reason: 'olderReceipt' });
            const edited = row('<c r="B3"><v>8</v></c>', true);
            expect(first_unremovable_saved_row(
                await build_source_from_buffer(edited, 'book.xlsx'), 0, [{ sourceRow: 2, savedRow }], edited,
            )).toEqual({ index: 0, reason: 'changed' });
        });

        it('ignores an empty default cell but keeps a cell with style or metadata', async () => {
            const cell = '<c r="A3"><v>42</v></c>';
            expect(await verifies(cell, cell + '<c r="B3" t="n" s="0"/>')).toBe(true);
            expect(await verifies(cell, cell + '<c r="B3" s="1"/>')).toBe(false);
            expect(await verifies(cell, cell + '<c r="B3" cm="1"/>')).toBe(false);
        });

        it('can remove a row after a save invalidates its cached formula result', async () => {
            const original = with_last_row('<c r="A3"><f>B2*2</f><v>50</v></c>');
            const savedRow = snapshot_of(await build_source_from_buffer(original, 'book.xlsx'), 2, original);
            const after = write_xlsx_cell_edits(original, 0, [{ row: 1, col: 1, value: '17' }]);
            expect(Buffer.from(ZipPackage.open(after).read(SHEET)!).toString()).not.toContain('<v>50</v>');
            const source = await build_source_from_buffer(after, 'book.xlsx');
            expect(saved_row_unchanged(source, 0, { sourceRow: 2, savedRow }, after)).toBe(true);
        });

        it('keeps a formula whose cached result alone changed', async () => {
            // Excel's recalculation and the viewer's later saves rewrite or
            // drop a cache without changing what the cell is.
            const saved = '<c r="A3"><f>B3*2</f><v>50</v></c><c r="B3"><v>25</v></c>';
            for (const now of [
                '<c r="A3"><f>B3*2</f><v>60</v></c><c r="B3"><v>25</v></c>',
                '<c r="A3"><f>B3*2</f></c><c r="B3"><v>25</v></c>',
                '<c r="A3" t="str"><f>B3*2</f><v>fifty</v></c><c r="B3"><v>25</v></c>',
                '<c r="A3" t="e"><f>B3*2</f><v>#VALUE!</v></c><c r="B3"><v>25</v></c>',
            ]) {
                expect(await verifies(saved, now), now).toBe(true);
            }
            expect(await verifies(saved, '<c r="A3"><f>B3*3</f><v>50</v></c><c r="B3"><v>25</v></c>'))
                .toBe(false);
        });

        it('reads kinds the same way for a row the view does not show', async () => {
            const saved_bytes = with_last_row('<c r="A3"><v>42</v></c>');
            const before = await build_source_from_buffer(saved_bytes, 'book.xlsx');
            const savedRow = snapshot_of(before, 2, saved_bytes);
            const unprojected = async (bytes: Uint8Array) => Object.assign(
                Object.create(await build_source_from_buffer(bytes, 'book.xlsx')) as DataSource,
                { projected_row_index: () => undefined },
            );
            expect(saved_row_unchanged(await unprojected(saved_bytes), 0, { sourceRow: 2, savedRow }, saved_bytes))
                .toBe(true);
            const text = with_last_row('<c r="A3" t="inlineStr"><is><t>42</t></is></c>');
            expect(saved_row_unchanged(await unprojected(text), 0, { sourceRow: 2, savedRow }, text))
                .toBe(false);
        });

        describe('from a receipt an older version recorded, without kinds', () => {
            /** How a removal of the last row reads when its receipt has no kinds. */
            async function older(
                saved: string,
                now = saved,
                change: (row: SavedAppendedRowSnapshot) => SavedAppendedRowSnapshot = (row) => row,
                row_attributes = '',
            ) {
                const saved_bytes = with_last_row(saved, row_attributes);
                const before = await build_source_from_buffer(saved_bytes, 'book.xlsx');
                const { valueKinds: _, rowXmlDigest: _digest, ...older_row } = snapshot_of(before, 2, saved_bytes);
                const now_bytes = with_last_row(now, row_attributes);
                const after = await build_source_from_buffer(now_bytes, 'book.xlsx');
                return first_unremovable_saved_row(
                    after,
                    0,
                    [{ sourceRow: 2, savedRow: change(older_row) }],
                    now_bytes,
                )?.reason ?? 'unchanged';
            }

            it('verifies only what every version of Save wrote the same way', async () => {
                for (const row of [
                    // A number in a General cell, and text that reads as nothing else.
                    '<c r="A3"><v>42</v></c>',
                    '<c r="A3"><v>-1.5</v></c>',
                    '<c r="A3" t="s"><v>5</v></c>',
                    '<c r="A3" t="s"><v>11</v></c>',
                    '<c r="A3" t="inlineStr"><is><t>#N/A</t></is></c>',
                    // A number starts it, but the whole value is text.
                    '<c r="A3" t="inlineStr"><is><t>42 widgets</t></is></c>',
                    '<c r="A3" s="1" t="inlineStr"><is><t>6 Main St</t></is></c>',
                    // A styled cell that holds nothing beside a value.
                    '<c r="A3"><v>42</v></c><c r="B3" s="1"/>',
                    // Text that is no date or number under a Text or date format.
                    '<c r="A3" s="2" t="inlineStr"><is><t>Bob</t></is></c>',
                    '<c r="A3" s="1" t="inlineStr"><is><t>Bob</t></is></c>',
                ]) {
                    expect(await older(row), row).toBe('unchanged');
                }
            });

            it('still sees a value stored again as another kind', async () => {
                expect(await older('<c r="A3"><v>42</v></c>', '<c r="A3" t="inlineStr"><is><t>42</t></is></c>'))
                    .toBe('changed');
                expect(await older('<c r="A3"><v>42</v></c>', '<c r="A3"><f t="dataTable" ref="A3" r1="A1"/><v>42</v></c>'))
                    .toBe('changed');
                expect(await older(
                    '<c r="A3"><v>42</v></c>',
                    '<c r="A3"><v>42</v></c><c r="B3"><f t="dataTable" ref="B3" r1="A1"/></c>',
                )).toBe('changed');
                // Save writes #N/A typed into a new row as text.
                expect(await older('<c r="A3" t="inlineStr"><is><t>#N/A</t></is></c>', '<c r="A3" t="e"><v>#N/A</v></c>'))
                    .toBe('changed');
            });

            it('refuses, as saved by an older version, any value it can\u2019t be sure of', async () => {
                for (const row of [
                    // Number-, boolean-, date- or formula-like text.
                    '<c r="A3" t="inlineStr"><is><t>00123</t></is></c>',
                    '<c r="A3" t="inlineStr"><is><t>TRUE</t></is></c>',
                    '<c r="A3" t="inlineStr"><is><t>2023-06-01</t></is></c>',
                    '<c r="A3" s="1" t="inlineStr"><is><t>6/1/2023</t></is></c>',
                    // A pasted literal `=1+1` is text, a typed one a formula.
                    '<c r="A3" t="inlineStr"><is><t>=1+1</t></is></c>',
                    '<c r="A3"><f>B3*2</f><v>50</v></c><c r="B3"><v>25</v></c>',
                    // Anything stored under a date or Text format.
                    '<c r="A3" s="1"><v>45078</v></c>',
                    '<c r="A3" s="1"><v>-5</v></c>',
                    '<c r="A3" s="1"><v>60</v></c>',
                    '<c r="A3" s="2" t="inlineStr"><is><t>42</t></is></c>',
                    '<c r="A3" s="2"><v>42</v></c>',
                    // A boolean reads back as boolean-like text.
                    '<c r="A3" t="b"><v>1</v></c>',
                    // 10^18 has 19 digits counting its zeros: text before 2026-11-14.
                    '<c r="A3"><v>1000000000000000000</v></c>',
                ]) {
                    expect(await older(row), row).toBe('olderReceipt');
                }
                // A number under a date style its row lends it.
                expect(await older('<c r="A3"><v>42</v></c>', undefined, undefined, ' s="1" customFormat="1"'))
                    .toBe('olderReceipt');
                // A moved cell keeps the kind it had where it came from.
                expect(await older('<c r="A3"><v>42</v></c>', undefined, (row) => ({
                    ...row,
                    cells: { ...row.cells, 0: { ...row.cells[0]!, movedFrom: { sourceRow: 1, sourceColumn: 1 } as never } },
                }))).toBe('olderReceipt');
            });

            it('leaves CSV receipts, which never had kinds, as they were', async () => {
                const csv = await build_source_from_buffer(enc.encode('name,qty\nadded,2\n'), 'table.csv');
                const csv_last = csv.meta().sheets[0].sourceRowCount - 1;
                const csv_row = snapshot_of(csv, csv_last, undefined);
                expect(csv_row.valueKinds).toBeUndefined();
                expect(saved_row_unchanged(csv, 0, { sourceRow: csv_last, savedRow: csv_row }, undefined))
                    .toBe(true);
            });
        });

        it('carries kinds through a stored receipt and its fingerprint', async () => {
            const source = await build_source_from_buffer(basic, 'book.xlsx');
            const savedRow = snapshot_of(source, 2, basic);
            const stored = own_saved_appended_row_snapshot(JSON.parse(JSON.stringify(savedRow)));
            expect(stored.valueKinds).toBe('tnbn');
            expect(stored.rowXmlDigest).toMatch(/^2:[a-f0-9]{64}$/u);
            expect(saved_row_snapshot_fingerprint(stored)).toBe(saved_row_snapshot_fingerprint(savedRow));
            // A receipt whose kinds were stripped no longer matches its fingerprint.
            const { valueKinds: _, ...stripped } = savedRow;
            expect(saved_row_snapshot_fingerprint(stripped)).not.toBe(saved_row_snapshot_fingerprint(savedRow));
            expect(() => own_saved_appended_row_snapshot({ ...savedRow, valueKinds: 'd' }))
                .toThrow(/value kinds/u);
            // One kind per stored cell.
            expect(() => own_saved_appended_row_snapshot({ ...savedRow, valueKinds: 'tnb' }))
                .toThrow(/value kinds/u);
        });
    });

    describe('with a note another program added', () => {
        const basic = new Uint8Array(readFileSync(join(__dirname, 'fixtures', 'basic.xlsx')));

        /** The last row's saved snapshot, then a check against `bytes`. */
        async function changed_with(bytes: Uint8Array): Promise<number> {
            const source = await build_source_from_buffer(basic, 'book.xlsx');
            const last = source.meta().sheets[0].sourceRowCount - 1;
            // Worksheet row 3 holds the last row; the snapshot is from the
            // file as saved, before the note.
            expect(last).toBe(2);
            const saved = [{ sourceRow: last, savedRow: snapshot_of(source, last, basic) }];
            const now = await build_source_from_buffer(bytes, 'book.xlsx');
            return first_changed_saved_row(now, 0, saved, bytes);
        }

        it('counts a saved row that gained a note as changed, and not one whose neighbour did', async () => {
            // Removing the row would leave the note on the empty cell, and the
            // next row written there would carry it.
            const rels = relationships([COMMENTS_TYPE, '../comments1.xml']);
            expect(await changed_with(with_sheet_parts(basic, rels, { '/xl/comments1.xml': notes('A3') })))
                .toBe(0);
            expect(await changed_with(with_sheet_parts(basic, rels, { '/xl/comments1.xml': notes('$D$3') })))
                .toBe(0);
            expect(await changed_with(with_sheet_parts(basic, rels, { '/xl/comments1.xml': notes('A2', 'B1') })))
                .toBe(-1);
            expect(await changed_with(with_sheet_parts(basic, rels, { '/xl/comments1.xml': notes() })))
                .toBe(-1);
        });

        it('counts a threaded comment the same way', async () => {
            const rels = relationships([THREADED_TYPE, '../threadedComments/threadedComment1.xml']);
            const part = '/xl/threadedComments/threadedComment1.xml';
            expect(await changed_with(with_sheet_parts(basic, rels, { [part]: threads('C3') }))).toBe(0);
            expect(await changed_with(with_sheet_parts(basic, rels, { [part]: threads('C2') }))).toBe(-1);
        });

        it('refuses when the notes cannot be read', async () => {
            const comments = relationships([COMMENTS_TYPE, '../comments1.xml']);
            await expect(changed_with(with_sheet_parts(basic, comments))).rejects.toThrow(/could not read the notes/);
            await expect(changed_with(with_sheet_parts(basic, comments, {
                '/xl/comments1.xml': notes('A3:B3'),
            }))).rejects.toThrow(/could not read the notes/);
            await expect(changed_with(with_sheet_parts(basic, comments, {
                '/xl/comments1.xml': notes('').replace(' ref=""', ''),
            }))).rejects.toThrow(/could not read the notes/);
            await expect(changed_with(with_sheet_parts(
                basic,
                relationships([THREADED_TYPE, '../threadedComments/threadedComment1.xml']),
                { '/xl/threadedComments/threadedComment1.xml': '<other/>' },
            ))).rejects.toThrow(/could not read the notes/);
            // Relationships that don't parse could name a notes part.
            await expect(changed_with(with_sheet_parts(basic, '<Relationships>')))
                .rejects.toThrow(/could not read the notes/);
            // Markup that breaks off partway could hide the note after it.
            const malformed = [
                with_sheet_parts(
                    basic,
                    comments.replace('/></Relationships>', '></Relationships>'),
                    { '/xl/comments1.xml': notes('A3') },
                ),
                // A relationship that doesn't parse, or a later one reusing its Id.
                with_sheet_parts(basic, comments.replace('Id="rId1"', 'Id=rId1'), {
                    '/xl/comments1.xml': notes('A3'),
                }),
                with_sheet_parts(
                    basic,
                    comments.replace(
                        '</Relationships>',
                        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/" TargetMode="External"/></Relationships>',
                    ),
                    { '/xl/comments1.xml': notes('A3') },
                ),
                with_sheet_parts(basic, comments, {
                    '/xl/comments1.xml': notes('A2', 'A3').replace('</commentList>', ''),
                }),
                with_sheet_parts(basic, comments, {
                    '/xl/comments1.xml': notes('A2', 'A3').replace(/<\/comment>(?=<\/commentList>)/, ''),
                }),
            ];
            for (const bytes of malformed) {
                await expect(changed_with(bytes)).rejects.toThrow(/could not read the notes/);
            }
            // Scanned as UTF-8, a UTF-16 part looks like it holds no notes.
            const utf16 = (xml: string) => new Uint8Array(Buffer.from(`\ufeff${xml}`, 'utf16le'));
            const zip = ZipPackage.open(with_sheet_parts(basic, comments));
            zip.add('/xl/comments1.xml', utf16(notes('A3')));
            await expect(changed_with(zip.write())).rejects.toThrow(/could not read the notes/);
            const rels_zip = ZipPackage.open(basic);
            rels_zip.add('/xl/worksheets/_rels/sheet1.xml.rels', utf16(comments));
            rels_zip.add('/xl/comments1.xml', enc.encode(notes('A3')));
            await expect(changed_with(rels_zip.write())).rejects.toThrow(/could not read the notes/);
        });
    });
});
