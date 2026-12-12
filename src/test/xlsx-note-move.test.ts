import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { ZipPackage } from '../zip-package';
import { write_xlsx_workbook_cell_edits } from '../xlsx-package';
import type { XlsxCellEdit } from '../xlsx-cell-write';
import {
    anchor_text,
    inferred_digit_width,
    moved_anchor,
    moved_shape_style,
    scan_comment_refs,
    scan_vml_notes,
    worksheet_geometry,
} from '../xlsx-note-move';

// Built with XlsxWriter: notes at A1, B2, D5 (shown, twice as wide), G7 (a
// 40-point row) and XFD1048576; column E two characters wide; a button at F8
// in the same VML drawing.
const zip = ZipPackage.open(new Uint8Array(readFileSync('src/test/fixtures/notes.xlsx')));
const part = (path: string) => zip.read(path)!;

describe('legacy note readers', () => {
    it('reads every comment ref and every Note shape, skipping the button', () => {
        expect(scan_comment_refs(part('/xl/comments1.xml'))!.map(({ row, col }) => [row, col])).toEqual([
            [0, 0], [1, 1], [4, 3], [6, 6], [1_048_575, 16_383],
        ]);
        const notes = scan_vml_notes(part('/xl/drawings/vmlDrawing1.vml'))!;
        expect(notes.map(({ row, col, visible }) => [row, col, visible])).toEqual([
            [0, 0, false], [1, 1, false], [4, 3, true], [6, 6, false], [1_048_575, 16_383, false],
        ]);
    });

    it('lays the sheet out as XlsxWriter does, so a note kept in place keeps its anchor', () => {
        const geometry = worksheet_geometry(part('/xl/worksheets/sheet1.xml'));
        for (const note of scan_vml_notes(part('/xl/drawings/vmlDrawing1.vml'))!) {
            const cell = { row: note.row, col: note.col };
            expect(moved_anchor(note.anchor!.values, geometry, cell, cell), `${note.row}:${note.col}`).toEqual(note.anchor!.values);
            const vml = part('/xl/drawings/vmlDrawing1.vml');
            const style = Buffer.from(vml.subarray(note.style!.start, note.style!.end)).toString('utf8');
            expect(moved_shape_style(style, note.anchor!.values, geometry)).toBe(style);
        }
    });

    it('counts a row with no number after the one before it, and rows hidden by default', () => {
        const sheet = (format: string, rows: string) => Buffer.from(
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            + `<sheetFormatPr defaultRowHeight="15"${format}/><sheetData>${rows}</sheetData></worksheet>`);
        // Row 3 (no `r`) is 40 pt, 53 px.
        const unnumbered = worksheet_geometry(sheet('', '<row r="2"/><row ht="40" customHeight="1"/>'));
        expect(unnumbered.row_y(3) - unnumbered.row_y(2)).toBe(53);
        expect(unnumbered.row_y(2)).toBe(40);
        // Only rows with their own height show.
        const zero = worksheet_geometry(sheet(' zeroHeight="1"', '<row r="3" ht="30"/>'));
        expect([zero.row_y(2), zero.row_y(3), zero.row_y(100)]).toEqual([0, 40, 40]);
        expect(zero.row_at(10)).toEqual({ row: 2, offset: 10 });
        // A row written with no height of its own still shows.
        const written = worksheet_geometry(sheet(' zeroHeight="1"', '<row r="1"/><row r="3" ht="30"/>'));
        expect([written.row_y(1), written.row_y(2), written.row_y(3)]).toEqual([20, 20, 60]);
    });

    it('moves a box by pixels, keeping its size, and slides it inside the sheet', () => {
        const geometry = worksheet_geometry(part('/xl/worksheets/sheet1.xml'));
        const [a1] = scan_vml_notes(part('/xl/drawings/vmlDrawing1.vml'))!;
        const width = (values: readonly number[]) =>
            geometry.column_x(values[4]) + values[5] - geometry.column_x(values[0]) - values[1];
        const height = (values: readonly number[]) =>
            geometry.row_y(values[6]) + values[7] - geometry.row_y(values[2]) - values[3];
        // A1's box spans B-D; moved to D1 its left edge crosses the narrow
        // column E without turning inside out.
        const to_d1 = moved_anchor(a1.anchor!.values, geometry, { row: 0, col: 0 }, { row: 0, col: 3 })!;
        expect(width(to_d1)).toBe(width(a1.anchor!.values));
        expect(height(to_d1)).toBe(height(a1.anchor!.values));
        expect(to_d1[0]).toBe(4);
        // To the last cell: slid back inside, same size.
        const to_end = moved_anchor(a1.anchor!.values, geometry, { row: 0, col: 0 }, { row: 1_048_575, col: 16_383 })!;
        expect(to_end[4]).toBeLessThanOrEqual(16_383);
        expect(to_end[6]).toBeLessThanOrEqual(1_048_575);
        expect(width(to_end)).toBe(width(a1.anchor!.values));
        expect(height(to_end)).toBe(height(a1.anchor!.values));
        expect(anchor_text('1, 15, 0, 2, 3, 15, 3, 16', to_d1)).toMatch(/^\d+, \d+, \d+, \d+, \d+, \d+, \d+, \d+$/);
    });

    it('refuses what it cannot prove', () => {
        const vml = (body: string) => Buffer.from(
            '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:x="urn:schemas-microsoft-com:office:excel">'
            + `${body}</xml>`);
        const note = (inner: string) => `<v:shape><x:ClientData ObjectType="Note">${inner}</x:ClientData></v:shape>`;
        expect(scan_vml_notes(vml(note('<x:Row>1</x:Row><x:Column>2</x:Column>')))).toEqual([
            expect.objectContaining({ row: 1, col: 2 }),
        ]);
        // Missing Column, a bad Anchor, unpaired tags: unreadable.
        expect(scan_vml_notes(vml(note('<x:Row>1</x:Row>')))).toBeUndefined();
        expect(scan_vml_notes(vml(note('<x:Row>1</x:Row><x:Column>2</x:Column><x:Anchor>1, 2</x:Anchor>')))).toBeUndefined();
        expect(scan_vml_notes(vml(`${note('<x:Row>1</x:Row><x:Column>2</x:Column>')}<v:shape>`))).toBeUndefined();
        // A shape or ClientData in another namespace is no note, and a fake
        // closing tag in a comment changes nothing.
        expect(scan_vml_notes(Buffer.from(
            '<xml xmlns:v="urn:other" xmlns:x="urn:schemas-microsoft-com:office:excel">'
            + '<v:shape><x:ClientData ObjectType="Note"><x:Row>1</x:Row><x:Column>2</x:Column></x:ClientData></v:shape></xml>',
        ))).toEqual([]);
        expect(scan_vml_notes(vml(`<!-- </v:shape> -->${note('<x:Row>1</x:Row><x:Column>2</x:Column>')}`))).toHaveLength(1);
        // A comments part with a ref Table Viewer can't read.
        expect(scan_comment_refs(Buffer.from(
            '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><commentList>'
            + '<comment ref="nope"/></commentList></comments>',
        ))).toBeUndefined();
    });
});

describe('a cut moves its notes', () => {
    const raw = new Uint8Array(readFileSync('src/test/fixtures/notes.xlsx'));
    const save = (edits: XlsxCellEdit[], workbook: Uint8Array = raw) => ZipPackage.open(
        write_xlsx_workbook_cell_edits(workbook, [{ sheetIndex: 0, edits }]),
    );
    const text = (saved: ZipPackage, path: string) => Buffer.from(saved.read(path)!).toString('utf8');
    const refs = (saved: ZipPackage) => [...text(saved, '/xl/comments1.xml').matchAll(/<comment ref="([^"]+)"/g)].map((m) => m[1]);
    const shapes = (saved: ZipPackage) => text(saved, '/xl/drawings/vmlDrawing1.vml').split('<v:shape ').slice(1)
        .map((shape) => ({
            type: /ObjectType="(\w+)"/.exec(shape)?.[1],
            anchor: /<x:Anchor>([^<]*)</.exec(shape)?.[1],
            row: /<x:Row>([^<]*)</.exec(shape)?.[1],
            col: /<x:Column>([^<]*)</.exec(shape)?.[1],
            left: /margin-left:([\d.]+)pt/.exec(shape)?.[1],
            top: /margin-top:([\d.]+)pt/.exec(shape)?.[1],
        }));
    const cut = (from: [number, number], to: [number, number], value: string, order?: number): XlsxCellEdit[] => [
        { row: from[0], col: from[1], value: '' },
        { row: to[0], col: to[1], value, movedFrom: { row: from[0], col: from[1], ...(order === undefined ? {} : { order }) } },
    ];
    const unchanged = (saved: ZipPackage, ...except: string[]) => {
        const original = ZipPackage.open(raw);
        for (const name of original.part_names()) {
            if (except.includes(`/${name.replace(/^\//, '')}`)) continue;
            expect(Buffer.compare(Buffer.from(saved.read(name)!), Buffer.from(original.read(name)!)), name).toBe(0);
        }
    };

    it('moves the comment, its shape\'s cell and its box by the cell\'s offset', () => {
        // B2 to C10: one column right (64 px), eight rows down past the
        // 53-pixel row 7 (193 px); the box keeps its 128 x 74 px, its right
        // edge now in F past the 19-pixel column E.
        const saved = save(cut([1, 1], [9, 2], 'hello'));
        expect(refs(saved)).toEqual(['A1', 'C10', 'D5', 'G7', 'XFD1048576']);
        const b2 = shapes(saved)[2];
        expect(b2).toEqual({ type: 'Note', anchor: '3, 15, 8, 10, 5, 60, 12, 4', row: '9', col: '2', left: '155.25', top: '152.25' });
        // The button and every other note stay where they were.
        expect(shapes(saved)[0]).toEqual(shapes(ZipPackage.open(raw))[0]);
        expect(shapes(saved).filter((_, i) => i !== 2)).toEqual(shapes(ZipPackage.open(raw)).filter((_, i) => i !== 2));
        unchanged(saved, '/xl/comments1.xml', '/xl/drawings/vmlDrawing1.vml', '/xl/worksheets/sheet1.xml', '/xl/sharedStrings.xml');
    });

    it('swaps two notes cut together, and follows a chain of cuts', () => {
        // One gesture: A1 to B2 and B2 to A1 at once.
        const swapped = save([
            { row: 1, col: 1, value: 'x', movedFrom: { row: 0, col: 0 } },
            { row: 0, col: 0, value: 'hello', movedFrom: { row: 1, col: 1 } },
        ]);
        expect(refs(swapped)).toEqual(['B2', 'A1', 'D5', 'G7', 'XFD1048576']);
        // B2 to C3, then C3 to H20: the note ends on H20.
        const chained = save([
            { row: 1, col: 1, value: '' },
            { row: 2, col: 2, value: '', valueEditOrder: 2, movedFrom: { row: 1, col: 1, order: 1 } },
            { row: 19, col: 7, value: 'hello', valueEditOrder: 2,
                movedFrom: { row: 2, col: 2, order: 2 } },
        ]);
        expect(refs(chained)).toEqual(['A1', 'H20', 'D5', 'G7', 'XFD1048576']);
        expect(shapes(chained)[2]).toMatchObject({ row: '19', col: '7' });
    });

    it('keeps a shown note shown and slides a box at the sheet\'s edge back inside', () => {
        const shown = save(cut([4, 3], [0, 9], 'x'));
        expect(refs(shown)).toContain('J1');
        expect(text(shown, '/xl/drawings/vmlDrawing1.vml').match(/<x:Visible\/>/g)).toHaveLength(1);
        const last = save(cut([0, 0], [1_048_574, 16_382], 'x'));
        const a1 = shapes(last)[1];
        expect(a1).toMatchObject({ row: '1048574', col: '16382' });
        const values = a1.anchor!.split(', ').map(Number);
        expect(values[4]).toBeLessThanOrEqual(16_383);
        expect(values[6]).toBeLessThanOrEqual(1_048_575);
    });

    it('changes nothing for a cut pasted back, or one that moves no note', () => {
        const back = save([{ row: 1, col: 1, value: 'hello', movedFrom: { row: 1, col: 1 } }]);
        unchanged(back, '/xl/worksheets/sheet1.xml', '/xl/sharedStrings.xml');
        // C3 has no note; G7's stays where it is (Excel would delete it).
        const plain = save(cut([2, 2], [6, 6], 'plain'));
        unchanged(plain, '/xl/worksheets/sheet1.xml', '/xl/sharedStrings.xml');
    });

    it('refuses rather than lands a note on another or moves what it can\'t read', () => {
        expect(() => save(cut([1, 1], [6, 6], 'hello'))).toThrow(/note on B2 on "Notes" would land on G7/);
        // A box with no note left on the destination.
        const orphan = ZipPackage.open(raw);
        orphan.replace('/xl/drawings/vmlDrawing1.vml', Buffer.from(text(orphan, '/xl/drawings/vmlDrawing1.vml')
            .replace('</xml>', '<v:shape><x:ClientData ObjectType="Note"><x:Row>9</x:Row><x:Column>2</x:Column></x:ClientData></v:shape></xml>')));
        expect(() => save(cut([1, 1], [9, 2], 'hello'), orphan.write())).toThrow(/would land on C10, which has a note box/);
        // The notes part shared with the other worksheet.
        const shared = ZipPackage.open(raw);
        shared.add('/xl/worksheets/_rels/sheet2.xml.rels', Buffer.from(
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../COMMENTS1.xml"/>'
            + '</Relationships>'));
        expect(() => save(cut([1, 1], [9, 2], 'hello'), shared.write())).toThrow(/another worksheet shares/);
        // Two shapes for one note.
        const doubled = ZipPackage.open(raw);
        doubled.replace('/xl/drawings/vmlDrawing1.vml', Buffer.from(text(doubled, '/xl/drawings/vmlDrawing1.vml')
            .replace('</xml>', '<v:shape><x:ClientData ObjectType="Note"><x:Row>1</x:Row><x:Column>1</x:Column></x:ClientData></v:shape></xml>')));
        expect(() => save(cut([1, 1], [9, 2], 'hello'), doubled.write())).toThrow(/B2 on "Notes" is kept in a drawing/);
        // Those same files save when no note moves.
        expect(() => save(cut([2, 2], [9, 3], 'x'), doubled.write())).not.toThrow();
    });
    it('lays the sheet out in the font its boxes were placed with', () => {
        // XlsxWriter with Calibri 18 (an 11-pixel digit): columns 96 px, B
        // 150 px. Its own note on C1 sits at 3, 15, 0, 2, 4, 47, 2, 12.
        const large = new Uint8Array(readFileSync('src/test/fixtures/notes-large-font.xlsx'));
        const saved = ZipPackage.open(write_xlsx_workbook_cell_edits(large, [{ sheetIndex: 0, edits: cut([0, 0], [0, 2], 'x') }]));
        const vml = text(saved, '/xl/drawings/vmlDrawing1.vml');
        expect(/<x:Anchor>([^<]*)</.exec(vml)?.[1]).toBe('3, 15, 0, 2, 4, 47, 2, 12');
        expect(/margin-left:([\d.]+)pt/.exec(vml)?.[1]).toBe('267.75');
    });

    it('ignores row and column markup outside where SpreadsheetML keeps it', () => {
        const extended = ZipPackage.open(raw);
        extended.replace('/xl/worksheets/sheet1.xml', Buffer.from(text(extended, '/xl/worksheets/sheet1.xml').replace(
            '</worksheet>',
            '<extLst><ext uri="{x}"><example:row xmlns:example="urn:example" r="9" ht="300"/>'
            + '<row r="9" ht="300"/></ext></extLst><!-- <row r="9" ht="300"/> --></worksheet>',
        )));
        expect(shapes(save(cut([1, 1], [9, 2], 'hello'), extended.write()))[2])
            .toMatchObject({ anchor: '3, 15, 8, 10, 5, 60, 12, 4', top: '152.25' });
    });

    it('reads an unclosed <br> in a textbox, as Excel writes it', () => {
        const br = ZipPackage.open(raw);
        br.replace('/xl/drawings/vmlDrawing1.vml', Buffer.from(text(br, '/xl/drawings/vmlDrawing1.vml')
            .replace('>Press</font>', '>Pr<br>ess</font>')));
        const saved = save(cut([1, 1], [9, 2], 'hello'), br.write());
        expect(shapes(saved)[2]).toMatchObject({ row: '9', col: '2' });
        expect(text(saved, '/xl/drawings/vmlDrawing1.vml')).toContain('>Pr<br>ess</font>');
    });

    it('refuses a threaded comment\'s placeholder, a hidden drawing and a box it can\'t place', () => {
        // The placeholder's `tc=` author ties it to a thread kept elsewhere.
        const threaded = ZipPackage.open(raw);
        threaded.replace('/xl/comments1.xml', Buffer.from(text(threaded, '/xl/comments1.xml')
            .replace('<authors><author></author></authors>', '<authors><author></author><author>tc={0A1B}</author></authors>')
            .replace('<comment ref="B2" authorId="0">', '<comment ref="B2" authorId="1">')));
        expect(() => save(cut([1, 1], [9, 2], 'hello'), threaded.write())).toThrow(/B2 on "Notes" is a threaded comment/);
        // The drawing's link wrapped in markup compatibility.
        const wrapped = ZipPackage.open(raw);
        wrapped.replace('/xl/worksheets/sheet1.xml', Buffer.from(text(wrapped, '/xl/worksheets/sheet1.xml').replace(
            /<legacyDrawing r:id="(\w+)"\/>/,
            '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
            + '<mc:Choice Requires="r"><legacyDrawing r:id="$1"/></mc:Choice>'
            + '<mc:Fallback><legacyDrawing r:id="$1"/></mc:Fallback></mc:AlternateContent>',
        )));
        expect(text(wrapped, '/xl/worksheets/sheet1.xml')).toContain('mc:AlternateContent');
        expect(() => save(cut([1, 1], [9, 2], 'hello'), wrapped.write())).toThrow(/B2 on "Notes" is kept in a drawing/);
        // A box whose right edge is left of its left one, or past the sheet.
        for (const anchor of ['4, 15, 0, 10, 2, 15, 4, 4', '2, 15, 0, 10, 16384, 15, 4, 4', '2, 15, 0, 10, 4, 99999999, 4, 4']) {
            const bad = ZipPackage.open(raw);
            bad.replace('/xl/drawings/vmlDrawing1.vml', Buffer.from(text(bad, '/xl/drawings/vmlDrawing1.vml')
                .replace('<x:Anchor>2, 15, 0, 10, 4, 15, 4, 4</x:Anchor>', `<x:Anchor>${anchor}</x:Anchor>`)));
            expect(() => save(cut([1, 1], [9, 2], 'hello'), bad.write()), anchor).toThrow(/B2 on "Notes" is kept in a drawing/);
        }
    });

    it('refuses many shapes for one note in linear time', () => {
        const crowded = ZipPackage.open(raw);
        const shape = '<v:shape><x:ClientData ObjectType="Note"><x:Row>1</x:Row><x:Column>1</x:Column></x:ClientData></v:shape>';
        crowded.replace('/xl/drawings/vmlDrawing1.vml', Buffer.from(text(crowded, '/xl/drawings/vmlDrawing1.vml')
            .replace('</xml>', `${shape.repeat(100_000)}</xml>`)));
        const workbook = crowded.write();
        const started = performance.now();
        expect(() => save(cut([1, 1], [9, 2], 'hello'), workbook)).toThrow(/kept in a drawing/);
        expect(performance.now() - started).toBeLessThan(5_000);
    });
    it('tells the font from a box\'s width when its left edge can\'t', () => {
        // Calibri 18, 96-pixel columns, B 20 px: a box starting in column A
        // fits any font by its left edge. XlsxWriter's own note on C1 sits
        // at 2, 15, 0, 2, 3, 47, 2, 12, 98.25 pt from the left.
        const narrow = new Uint8Array(readFileSync('src/test/fixtures/notes-large-font-narrow.xlsx'));
        const saved = ZipPackage.open(write_xlsx_workbook_cell_edits(narrow, [{ sheetIndex: 0, edits: cut([0, 0], [0, 2], 'x') }]));
        const vml = text(saved, '/xl/drawings/vmlDrawing1.vml');
        expect(/<x:Anchor>([^<]*)</.exec(vml)?.[1]).toBe('2, 15, 0, 2, 3, 47, 2, 12');
        expect(/margin-left:([\d.]+)pt/.exec(vml)?.[1]).toBe('98.25');
    });

    it('refuses sizes past Excel\'s limits and offsets past their cell, and moves a box in hidden rows by cells', () => {
        const patched = (path: string, from: string, to: string) => {
            const zip = ZipPackage.open(raw);
            const before = text(zip, path);
            expect(before).toContain(from);
            zip.replace(path, Buffer.from(before.replace(from, to)));
            return zip.write();
        };
        for (const workbook of [
            patched('/xl/worksheets/sheet1.xml', '<sheetFormatPr defaultRowHeight="15"', '<sheetFormatPr defaultColWidth="1e308" defaultRowHeight="15"'),
            patched('/xl/worksheets/sheet1.xml', '<sheetFormatPr defaultRowHeight="15"', '<sheetFormatPr defaultRowHeight="1e308"'),
            patched('/xl/drawings/vmlDrawing1.vml', '<x:Anchor>2, 15, 0, 10, 4, 15, 4, 4', '<x:Anchor>2, 15, 0, 10, 4, 9999999, 4, 4'),
            patched('/xl/drawings/vmlDrawing1.vml', '<x:Anchor>2, 15, 0, 10, 4, 15, 4, 4', '<x:Anchor>2, 1000, 0, 10, 4, 15, 4, 4'),
        ]) expect(() => save(cut([1, 1], [9, 2], 'hello'), workbook)).toThrow(/B2 on "Notes" is kept in/);
        // XlsxWriter's hide_unused_rows: only row 1 shows, so the box's
        // lower corner sits in a hidden row and it moves by whole cells.
        const hidden = new Uint8Array(readFileSync('src/test/fixtures/notes-hidden-rows.xlsx'));
        const move = (to: [number, number]) => text(ZipPackage.open(write_xlsx_workbook_cell_edits(hidden, [{
            sheetIndex: 0, edits: [{ row: 0, col: 0, value: '' }, { row: to[0], col: to[1], value: 'x', movedFrom: { row: 0, col: 0 } }],
        }])), '/xl/drawings/vmlDrawing1.vml');
        const before = /<x:Anchor>([^<]*)</.exec(text(ZipPackage.open(hidden), '/xl/drawings/vmlDrawing1.vml'))![1].split(', ').map(Number);
        const after = (vml: string) => /<x:Anchor>([^<]*)</.exec(vml)![1].split(', ').map(Number);
        expect(after(move([10, 0]))).toEqual(before.map((value, index) => value + [0, 0, 10, 0, 0, 0, 10, 0][index]));
        expect(after(move([0, 3]))).toEqual(before.map((value, index) => value + [3, 0, 0, 0, 3, 0, 0, 0][index]));
    });

    it('reads a threaded placeholder\'s author through CDATA and comments', () => {
        for (const author of ['<![CDATA[tc={0A1B}]]>', 't<!-- x -->c={0A1B}', 'tc&#x3D;{0A1B}']) {
            const threaded = ZipPackage.open(raw);
            threaded.replace('/xl/comments1.xml', Buffer.from(text(threaded, '/xl/comments1.xml')
                .replace('<authors><author></author></authors>', `<authors><author></author><author>${author}</author></authors>`)
                .replace('<comment ref="B2" authorId="0">', '<comment ref="B2" authorId="1">')));
            expect(() => save(cut([1, 1], [9, 2], 'hello'), threaded.write()), author).toThrow(/is a threaded comment/);
        }
    });

    it('lays out overlapping column spans once', () => {
        const spans = ZipPackage.open(raw);
        spans.replace('/xl/worksheets/sheet1.xml', Buffer.from(text(spans, '/xl/worksheets/sheet1.xml').replace(
            /<cols>[\s\S]*?<\/cols>/, `<cols>${'<col min="1" max="16384" width="8.5" customWidth="1"/>'.repeat(100_000)}</cols>`)));
        const workbook = spans.write();
        const started = performance.now();
        expect(refs(save(cut([1, 1], [9, 2], 'hello'), workbook))).toContain('C10');
        expect(performance.now() - started).toBeLessThan(5_000);
    });
    it('takes a full-width column, a margin every box shares, and clips offsets a cell shift overruns', () => {
        // 255 characters is stored as 255.7109375.
        const wide = ZipPackage.open(raw);
        wide.replace('/xl/worksheets/sheet1.xml', Buffer.from(text(wide, '/xl/worksheets/sheet1.xml')
            .replace('<cols>', '<cols><col min="9" max="9" width="255.7109375" customWidth="1"/>')));
        expect(refs(save(cut([1, 1], [9, 2], 'hello'), wide.write()))).toContain('C10');
        // Apache POI's 59.25pt and 108pt on every box fit no font: Calibri 11.
        const geometry = worksheet_geometry(Buffer.from(
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>'));
        const reader = (digit_width: number) => digit_width === 7 ? geometry : worksheet_geometry(Buffer.from(
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>'), digit_width);
        expect(inferred_digit_width(reader, [0, 1, 4, 5].map((col) => ({
            values: [col + 1, 15, 0, 2, col + 3, 15, 3, 16], left_points: 59.25, width_points: 108,
        })))).toBe(7);
        // A box with a corner in hidden column D moves by cells; its left
        // offset of 40 is clipped to the 19-pixel column E it lands in.
        const sheet = worksheet_geometry(Buffer.from(
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>'
            + '<col min="4" max="4" hidden="1"/><col min="5" max="5" width="2.7109375" customWidth="1"/></cols><sheetData/></worksheet>'));
        expect(moved_anchor([1, 40, 0, 2, 3, 15, 3, 16], sheet, { row: 0, col: 0 }, { row: 0, col: 3 }))
            .toEqual([4, 19, 0, 2, 6, 15, 3, 16]);
    });
});
