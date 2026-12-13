import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { ZipPackage } from '../zip-package';
import {
    first_changed_saved_row,
    persisted_saved_row_snapshot,
    physical_row_format,
    saved_row_snapshot_fingerprint,
    saved_row_unchanged,
    source_row_cells_for_fingerprint,
} from '../saved-append-row';
import type { DataSource } from '../data-source/interface';
import { own_saved_appended_row_snapshot } from '../pending-changes';

const enc = new TextEncoder();

/** What a save receipt records for the row at `source_row`, as it is now. */
function snapshot_of(
    source: DataSource,
    source_row: number,
    xlsx_bytes: Uint8Array | undefined,
) {
    const { cells, valueKinds } = source_row_cells_for_fingerprint(source, 0, source_row);
    return persisted_saved_row_snapshot(
        { cells },
        physical_row_format(source, 0, source_row, xlsx_bytes),
        cells,
        // A save reads kinds back only from a workbook.
        xlsx_bytes === undefined ? undefined : valueKinds,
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
        const { cells } = source_row_cells_for_fingerprint(source, 0, last);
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
         * another program would store it, plus a rich shared string at index 11.
         */
        function with_last_row(cells: string): Uint8Array {
            const zip = ZipPackage.open(basic);
            const sheet = Buffer.from(zip.read(SHEET)!).toString('utf8');
            const row = sheet.replace(/<row r="3" [^>]*>.*?<\/row>/u, `<row r="3" spans="1:4">${cells}</row>`);
            expect(row).not.toBe(sheet);
            zip.replace(SHEET, Buffer.from(row, 'utf8'));
            const sst = Buffer.from(zip.read('/xl/sharedStrings.xml')!).toString('utf8');
            zip.replace('/xl/sharedStrings.xml', Buffer.from(sst
                .replace('count="11" uniqueCount="11"', 'count="12" uniqueCount="12"')
                .replace('</sst>', '<si><r><rPr><b/></rPr><t>Bob</t></r></si></sst>'), 'utf8'));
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
            ];
            for (const [saved, now] of cases) {
                expect(await verifies(saved, saved), saved).toBe(true);
                expect(await verifies(saved, now), `${saved} -> ${now}`).toBe(false);
            }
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

        it('never verifies a workbook row from a receipt without kinds', async () => {
            // Receipts recorded before kinds can't tell 42 from "42".
            const source = await build_source_from_buffer(basic, 'book.xlsx');
            const { valueKinds, ...without_kinds } = snapshot_of(source, 2, basic);
            expect(valueKinds).toBe('tnbd');
            expect(saved_row_unchanged(source, 0, { sourceRow: 2, savedRow: without_kinds }, basic))
                .toBe(false);
            // CSV stores no kinds, so its receipts never had any.
            const csv = await build_source_from_buffer(enc.encode('name,qty\nadded,2\n'), 'table.csv');
            const csv_last = csv.meta().sheets[0].sourceRowCount - 1;
            const csv_row = snapshot_of(csv, csv_last, undefined);
            expect(csv_row.valueKinds).toBeUndefined();
            expect(saved_row_unchanged(csv, 0, { sourceRow: csv_last, savedRow: csv_row }, undefined))
                .toBe(true);
        });

        it('carries kinds through a stored receipt and its fingerprint', async () => {
            const source = await build_source_from_buffer(basic, 'book.xlsx');
            const savedRow = snapshot_of(source, 2, basic);
            const stored = own_saved_appended_row_snapshot(JSON.parse(JSON.stringify(savedRow)));
            expect(stored.valueKinds).toBe('tnbd');
            expect(saved_row_snapshot_fingerprint(stored)).toBe(saved_row_snapshot_fingerprint(savedRow));
            // A receipt whose kinds were stripped no longer matches its fingerprint.
            const { valueKinds: _, ...stripped } = savedRow;
            expect(saved_row_snapshot_fingerprint(stripped)).not.toBe(saved_row_snapshot_fingerprint(savedRow));
            expect(() => own_saved_appended_row_snapshot({ ...savedRow, valueKinds: 'x' }))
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
