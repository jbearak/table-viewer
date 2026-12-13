import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { ZipPackage } from '../zip-package';
import { write_xlsx_workbook_cell_edits } from '../xlsx-package';
import type { XlsxCellEdit } from '../xlsx-cell-write';
import {
    anchor_text,
    default_font_digit_width,
    moved_note_box,
    moved_shape_style,
    scan_comment_refs,
    scan_vml_notes,
    layout_range_matcher,
    worksheet_geometry,
    worksheet_layout,
} from '../xlsx-note-move';
import type { MovedNoteBox } from '../xlsx-note-move';

// Built with XlsxWriter: notes at A1, B2, D5 (shown, twice as wide), G7 (a
// 40-point row) and XFD1048576; column E two characters wide; a button at F8
// in the same VML drawing.
const zip = ZipPackage.open(new Uint8Array(readFileSync('src/test/fixtures/notes.xlsx')));
const part = (path: string) => zip.read(path)!;
const SHEET = (body: string) => Buffer.from(
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${body}</worksheet>`);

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

    it('lays the sheet out as XlsxWriter does: each box\'s margins are its anchor\'s pixels', () => {
        const geometry = worksheet_geometry(part('/xl/worksheets/sheet1.xml'));
        const vml = part('/xl/drawings/vmlDrawing1.vml');
        for (const note of scan_vml_notes(vml)!) {
            const style = Buffer.from(vml.subarray(note.style!.start, note.style!.end)).toString('utf8');
            const [left_col, left_off, top_row, top_off] = note.anchor!.values;
            const left = (geometry.column_x(left_col) + left_off) * 0.75;
            const top = (geometry.row_y(top_row) + top_off) * 0.75;
            expect(style, `${note.row}:${note.col}`).toContain(`margin-left:${left}pt;margin-top:${top}pt`);
            expect(moved_shape_style(style, 0, 0)).toBe(style);
        }
    });

    it('pads the default column as Excel does for each digit width', () => {
        // XlsxWriter's table of default column widths by digit width.
        expect([6, 7, 8, 9, 11, 12, 13].map((digit_width) => worksheet_geometry(SHEET('<sheetData/>'), digit_width).column_x(1)))
            .toEqual([56, 64, 72, 80, 96, 104, 120]);
    });

    it('knows the digit width of the default fonts whose layout is documented', () => {
        expect(default_font_digit_width(part('/xl/styles.xml'))).toEqual({ font: 'Calibri 11', digit_width: 7 });
        expect(default_font_digit_width(null)).toEqual({ font: 'Calibri 11', digit_width: 7 });
        const large = ZipPackage.open(new Uint8Array(readFileSync('src/test/fixtures/notes-large-font.xlsx')));
        expect(default_font_digit_width(large.read('/xl/styles.xml'))).toEqual({ font: 'Calibri 18' });
        const styles = (font: string) => Buffer.from(
            '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            + `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>${font}</fonts>`
            + '<cellStyleXfs count="1"><xf fontId="1"/></cellStyleXfs></styleSheet>');
        // The Normal style's font, not simply the first.
        expect(default_font_digit_width(styles('<font><sz val="11"/><name val="Arial"/></font>')))
            .toEqual({ font: 'Arial 11', digit_width: 8 });
        expect(default_font_digit_width(styles('<font><sz val="11"/><name val="ＭＳ Ｐゴシック"/></font>')).digit_width).toBe(8);
        expect(default_font_digit_width(styles('<font><sz val="10"/><name val="Arial"/></font>')).digit_width).toBeUndefined();
    });

    it('counts a row with no number after the one before it, and rows hidden by default', () => {
        const sheet = (format: string, rows: string) =>
            SHEET(`<sheetFormatPr defaultRowHeight="15"${format}/><sheetData>${rows}</sheetData>`);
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

    it('moves a box by pixels, by whole cells past same-sized cells, and each axis on its own', () => {
        const layout = worksheet_layout(part('/xl/worksheets/sheet1.xml'))!;
        const geometry = layout.geometry(7);
        const [a1] = scan_vml_notes(part('/xl/drawings/vmlDrawing1.vml'))!;
        const size = (values: readonly number[]) => [
            geometry.column_x(values[4]) + values[5] - geometry.column_x(values[0]) - values[1],
            geometry.row_y(values[6]) + values[7] - geometry.row_y(values[2]) - values[3],
        ];
        const move = (to: { row: number; col: number }) =>
            moved_note_box(a1.anchor!.values, layout, 7, { row: 0, col: 0 }, to) as MovedNoteBox;
        // A1's box spans B-D; moved to D1 it crosses the narrow column E by
        // pixels, keeping its size and its rows.
        const to_d1 = move({ row: 0, col: 3 });
        expect(size(to_d1.values)).toEqual(size(a1.anchor!.values));
        expect(to_d1.values[0]).toBe(4);
        expect([to_d1.values[2], to_d1.values[3], to_d1.values[6], to_d1.values[7]]).toEqual([0, 2, 3, 16]);
        expect(to_d1.dy).toBe(0);
        // Down past rows as tall as its own, it shifts by whole rows.
        const to_a2 = move({ row: 1, col: 0 });
        expect(to_a2.values).toEqual([1, 15, 1, 2, 3, 15, 4, 16]);
        expect([to_a2.dx, to_a2.dy]).toEqual([0, 20]);
        // To the last cell: slid back inside, same size.
        const to_end = move({ row: 1_048_575, col: 16_383 });
        expect(to_end.values[4]).toBeLessThanOrEqual(16_383);
        expect(to_end.values[6]).toBeLessThanOrEqual(1_048_575);
        expect(size(to_end.values)).toEqual(size(a1.anchor!.values));
        // Columns in pixels need the font; rows don't.
        expect(moved_note_box(a1.anchor!.values, layout, undefined, { row: 0, col: 0 }, { row: 0, col: 3 })).toBe('font');
        expect(moved_note_box(a1.anchor!.values, layout, undefined, { row: 0, col: 0 }, { row: 5, col: 0 })).not.toBe('font');
        // Past columns as wide as its own it shifts exactly without the font,
        // its left margin, in pixels, left as written.
        const plain = worksheet_layout(SHEET('<sheetData/>'))!;
        expect(moved_note_box([1, 15, 0, 10, 3, 15, 4, 4], plain, undefined, { row: 0, col: 0 }, { row: 0, col: 5 }))
            .toEqual({ values: [6, 15, 0, 10, 8, 15, 4, 4], dx: undefined, dy: 0 });
        expect(moved_shape_style('margin-left:59.25pt;margin-top:1.5pt', undefined, 20)).toBe('margin-left:59.25pt;margin-top:16.5pt');
        expect(moved_shape_style('position:absolute;margin-top:1.5pt', undefined, 20)).toBe('position:absolute;margin-top:16.5pt');
        expect(anchor_text('1, 15, 0, 2, 3, 15, 3, 16', to_d1.values)).toMatch(/^\d+, \d+, \d+, \d+, \d+, \d+, \d+, \d+$/);
        // A corner offset in a hidden column has no pixels to move by, and
        // the cells it would shift past aren't the same size.
        const hidden = worksheet_layout(SHEET(
            '<cols><col min="4" max="4" hidden="1"/><col min="5" max="5" width="2.7109375" customWidth="1"/></cols><sheetData/>'))!;
        expect(moved_note_box([1, 40, 0, 2, 3, 15, 3, 16], hidden, 7, { row: 0, col: 0 }, { row: 0, col: 3 })).toBeUndefined();
        // Moved down only, a right offset already past its column is left
        // as written.
        expect(moved_note_box([0, 15, 0, 10, 0, 90, 4, 4], worksheet_layout(SHEET('<sheetData/>'))!, 7, { row: 0, col: 0 }, { row: 3, col: 0 }))
            .toEqual({ values: [0, 15, 3, 10, 0, 90, 7, 4], dx: 0, dy: 60 });
        expect(moved_shape_style('margin-left:0.00000000001pt', 0.0000000001, 0)).toBe('margin-left:0.000000000085pt');
        // Stored sizes decide a whole-cell shift: 15.15 pt is not 15 pt,
        // though both round to 20 px (the box's first corner still moves
        // one row), and a column given the default's width is the
        // default's width.
        const rows_differ = worksheet_layout(SHEET(
            '<sheetFormatPr defaultRowHeight="15"/><sheetData><row r="1" ht="40"/><row r="15" ht="15.15"/></sheetData>'))!;
        expect((moved_note_box([2, 15, 10, 2, 4, 15, 13, 16], rows_differ, 7, { row: 0, col: 0 }, { row: 1, col: 0 }) as MovedNoteBox).dy)
            .toBe(20);
        const same_width = worksheet_layout(SHEET(
            '<sheetFormatPr defaultColWidth="9.140625" defaultRowHeight="15"/><cols><col min="1" max="1" width="2"/>'
            + '<col min="3" max="3" width="9.140625"/></cols><sheetData/>'))!;
        expect((moved_note_box([2, 15, 0, 2, 4, 15, 3, 16], same_width, 7, { row: 0, col: 0 }, { row: 0, col: 1 }) as MovedNoteBox).values)
            .toEqual([3, 15, 0, 2, 5, 15, 3, 16]);
        // Margins keep their precision and unit; one behind a character
        // reference isn't read.
        expect(moved_shape_style('margin-left:1in', 64, 0)).toBe('margin-left:1.666666666666667in');
        expect(moved_shape_style('margin&#45;left:107.25pt', 64, 0)).toBeUndefined();
        // An unchanged anchor value keeps its spelling.
        expect(anchor_text('002, 015, 0, 10, 004, 15, 4, 4', [2, 15, 9, 10, 4, 15, 13, 4])).toBe('002, 015, 9, 10, 004, 15, 13, 4');
        // Margins move by the box's own shift, whatever convention they had.
        expect(moved_shape_style('position:absolute;margin-left:59.25pt;margin-top:1.5pt;width:96pt', 64, 20))
            .toBe('position:absolute;margin-left:107.25pt;margin-top:16.5pt;width:96pt');
    });

    it('refuses what it cannot prove', () => {
        const vml = (body: string) => Buffer.from(
            '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:x="urn:schemas-microsoft-com:office:excel">'
            + `${body}</xml>`);
        const note = (inner: string) => `<v:shape><x:ClientData ObjectType="Note">${inner}</x:ClientData></v:shape>`;
        expect(scan_vml_notes(vml(note('<x:Row>1</x:Row><x:Column>2</x:Column>')))).toEqual([
            expect.objectContaining({ row: 1, col: 2 }),
        ]);
        // Missing Column, unpaired tags: unreadable. A bad Anchor makes only
        // that note's box unmovable.
        expect(scan_vml_notes(vml(note('<x:Row>1</x:Row>')))).toBeUndefined();
        expect(scan_vml_notes(vml(note('<x:Row><x:Bad>1</x:Bad></x:Row><x:Column>2</x:Column>')))).toBeUndefined();
        expect(scan_vml_notes(vml(note('<x:Row>1</x:Row><x:Column>2</x:Column><x:Anchor>1, 2</x:Anchor>')))![0].anchor!.valid).toBe(false);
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
        // Sizes that aren't numbers within Excel's limits lay out nothing.
        expect(worksheet_layout(SHEET('<cols><col min="1" max="1" width="1e309"/></cols><sheetData/>'))).toBeUndefined();
        expect(worksheet_layout(SHEET('<sheetData><row r="1" ht="410"/></sheetData>'))).toBeUndefined();
        expect(worksheet_layout(SHEET('<cols><col min="1" max="1" width=""/></cols><sheetData/>'))).toBeUndefined();
        expect(worksheet_layout(SHEET('<cols><col min="1" max="1" width="0x10"/></cols><sheetData/>'))).toBeUndefined();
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
    const patched = (path: string, from: string | RegExp, to: string) => {
        const zip = ZipPackage.open(raw);
        const before = text(zip, path);
        expect(before).toMatch(from);
        zip.replace(path, Buffer.from(before.replace(from, to)));
        return zip.write();
    };

    it('moves the comment, its shape\'s cell and its box by the cell\'s offset', () => {
        // B2 to C10: across the 19-pixel column E by pixels, so the box keeps
        // its 128 px and ends in F; down eight rows as tall as its own, by
        // whole rows. Its margins move as far as the box: 64 px and 193 px.
        const saved = save(cut([1, 1], [9, 2], 'hello'));
        expect(refs(saved)).toEqual(['A1', 'C10', 'D5', 'G7', 'XFD1048576']);
        const b2 = shapes(saved)[2];
        expect(b2).toEqual({ type: 'Note', anchor: '3, 15, 8, 10, 5, 60, 12, 4', row: '9', col: '2', left: '155.25', top: '152.25' });
        // The button and every other note stay where they were.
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
            { row: 19, col: 7, value: 'hello', valueEditOrder: 2, movedFrom: { row: 2, col: 2, order: 2 } },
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
        const extra = (row: number, col: number) => patched('/xl/drawings/vmlDrawing1.vml', '</xml>',
            `<v:shape><x:ClientData ObjectType="Note"><x:Row>${row}</x:Row><x:Column>${col}</x:Column></x:ClientData></v:shape></xml>`);
        // A box with no note left on the destination.
        expect(() => save(cut([1, 1], [9, 2], 'hello'), extra(9, 2))).toThrow(/would land on C10, which has a note box/);
        // The notes part shared with the other worksheet.
        const shared = ZipPackage.open(raw);
        shared.add('/xl/worksheets/_rels/sheet2.xml.rels', Buffer.from(
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../COMMENTS1.xml"/>'
            + '</Relationships>'));
        expect(() => save(cut([1, 1], [9, 2], 'hello'), shared.write())).toThrow(/another worksheet shares/);
        // Two shapes for one note; the same file saves when no note moves.
        const doubled = extra(1, 1);
        expect(() => save(cut([1, 1], [9, 2], 'hello'), doubled)).toThrow(/B2 on "Notes" is kept in a drawing/);
        expect(() => save(cut([2, 2], [9, 3], 'x'), doubled)).not.toThrow();
    });

    it('moves a note down in any font, and refuses a sideways move in a font it can\'t lay out', () => {
        // XlsxWriter with Calibri 18: its column widths in pixels aren't known.
        const large = new Uint8Array(readFileSync('src/test/fixtures/notes-large-font.xlsx'));
        const moved = (to: [number, number]) => write_xlsx_workbook_cell_edits(large, [{ sheetIndex: 0, edits: cut([0, 0], to, 'x') }]);
        expect(() => moved([0, 2])).toThrow(/note on A1 on "S" can't be placed on C1: .* font, Calibri 18/);
        // Rows are in points: down five rows of the same height.
        const vml = text(ZipPackage.open(moved([5, 0])), '/xl/drawings/vmlDrawing1.vml');
        expect(/<x:Anchor>([^<]*)</.exec(vml)?.[1]).toBe('1, 15, 5, 2, 1, 143, 7, 12');
        expect(/margin-left:([\d.]+)pt/.exec(vml)?.[1]).toBe('83.25');
        expect(/margin-top:([\d.]+)pt/.exec(vml)?.[1]).toBe(String(1.5 + 5 * 32 * 0.75));
    });

    it('ignores row and column markup outside where SpreadsheetML keeps it', () => {
        const extended = patched('/xl/worksheets/sheet1.xml', '</worksheet>',
            '<extLst><ext uri="{x}"><example:row xmlns:example="urn:example" r="9" ht="300"/>'
            + '<row r="9" ht="300"/></ext></extLst><!-- <row r="9" ht="300"/> --></worksheet>');
        expect(shapes(save(cut([1, 1], [9, 2], 'hello'), extended))[2])
            .toMatchObject({ anchor: '3, 15, 8, 10, 5, 60, 12, 4', top: '152.25' });
    });

    it('reads an unclosed <br> in a textbox, as Excel writes it', () => {
        const br = patched('/xl/drawings/vmlDrawing1.vml', '>Press</font>', '>Pr<br>ess</font>');
        const saved = save(cut([1, 1], [9, 2], 'hello'), br);
        expect(shapes(saved)[2]).toMatchObject({ row: '9', col: '2' });
        expect(text(saved, '/xl/drawings/vmlDrawing1.vml')).toContain('>Pr<br>ess</font>');
    });

    it('refuses a hidden drawing and a box it cannot place', () => {
        // With no thread to detach from, a `tc=` author is only a name.
        const named = patched('/xl/comments1.xml', '<authors><author></author></authors>', '<authors><author>tc={00000000-0000-0000-0000-000000000001}</author></authors>');
        expect(refs(save(cut([1, 1], [9, 2], 'hello'), named))).toContain('C10');
        // The drawing's link wrapped in markup compatibility.
        const wrapped = patched('/xl/worksheets/sheet1.xml', /<legacyDrawing r:id="(\w+)"\/>/,
            '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
            + '<mc:Choice Requires="r"><legacyDrawing r:id="$1"/></mc:Choice>'
            + '<mc:Fallback><legacyDrawing r:id="$1"/></mc:Fallback></mc:AlternateContent>');
        expect(() => save(cut([1, 1], [9, 2], 'hello'), wrapped)).toThrow(/B2 on "Notes" is kept in a drawing/);
        // A box whose right edge is left of its left one, or past the sheet.
        for (const anchor of ['4, 15, 0, 10, 2, 15, 4, 4', '2, 15, 0, 10, 16384, 15, 4, 4', '2, 15, 0, 10, 4, 99999999, 4, 4']) {
            const bad = patched('/xl/drawings/vmlDrawing1.vml', '<x:Anchor>2, 15, 0, 10, 4, 15, 4, 4</x:Anchor>', `<x:Anchor>${anchor}</x:Anchor>`);
            expect(() => save(cut([1, 1], [9, 2], 'hello'), bad), anchor).toThrow(/B2 on "Notes" is kept in a drawing/);
        }
    });

    it('refuses sizes it can\'t read and offsets past their cell, and keeps hidden rows when moving sideways', () => {
        const format = '<sheetFormatPr defaultRowHeight="15"';
        for (const workbook of [
            patched('/xl/worksheets/sheet1.xml', format, '<sheetFormatPr defaultColWidth="1e308" defaultRowHeight="15"'),
            patched('/xl/worksheets/sheet1.xml', format, '<sheetFormatPr defaultRowHeight="1e308"'),
            patched('/xl/worksheets/sheet1.xml', 'width="2.7109375"', 'width="1e309"'),
            patched('/xl/worksheets/sheet1.xml', 'width="2.7109375"', 'width="wide"'),
            patched('/xl/drawings/vmlDrawing1.vml', '<x:Anchor>2, 15, 0, 10, 4, 15, 4, 4', '<x:Anchor>2, 15, 0, 10, 4, 9999999, 4, 4'),
            patched('/xl/drawings/vmlDrawing1.vml', '<x:Anchor>2, 15, 0, 10, 4, 15, 4, 4', '<x:Anchor>2, 1000, 0, 10, 4, 15, 4, 4'),
        ]) expect(() => save(cut([1, 1], [9, 2], 'hello'), workbook)).toThrow(/B2 on "Notes" is kept in/);
        // XlsxWriter's hide_unused_rows: only row 1 shows. Sideways, the
        // box's rows stay as written; down into hidden rows it can't keep
        // its size.
        const hidden = new Uint8Array(readFileSync('src/test/fixtures/notes-hidden-rows.xlsx'));
        const move = (to: [number, number]) => text(ZipPackage.open(write_xlsx_workbook_cell_edits(hidden, [{
            sheetIndex: 0, edits: [{ row: 0, col: 0, value: '' }, { row: to[0], col: to[1], value: 'x', movedFrom: { row: 0, col: 0 } }],
        }])), '/xl/drawings/vmlDrawing1.vml');
        const anchor = (vml: string) => /<x:Anchor>([^<]*)</.exec(vml)![1].split(', ').map(Number);
        const before = anchor(text(ZipPackage.open(hidden), '/xl/drawings/vmlDrawing1.vml'));
        expect(anchor(move([0, 3]))).toEqual(before.map((value, index) => value + [3, 0, 0, 0, 3, 0, 0, 0][index]));
        expect(() => move([10, 0])).toThrow(/A1 on "S" is kept in a drawing/);
    });

    it('takes a full-width column', () => {
        // 255 characters is stored as 255.7109375.
        const wide = patched('/xl/worksheets/sheet1.xml', '<cols>', '<cols><col min="9" max="9" width="255.7109375" customWidth="1"/>');
        expect(refs(save(cut([1, 1], [9, 2], 'hello'), wide))).toContain('C10');
    });

    it('stays linear in duplicate shapes, overlapping column spans and namespace scopes', () => {
        const timed = (workbook: Uint8Array, check: (run: () => ZipPackage) => void) => {
            const started = performance.now();
            check(() => save(cut([1, 1], [9, 2], 'hello'), workbook));
            expect(performance.now() - started).toBeLessThan(5_000);
        };
        const shape = '<v:shape><x:ClientData ObjectType="Note"><x:Row>1</x:Row><x:Column>1</x:Column></x:ClientData></v:shape>';
        timed(patched('/xl/drawings/vmlDrawing1.vml', '</xml>', `${shape.repeat(100_000)}</xml>`),
            (run) => expect(run).toThrow(/kept in a drawing/));
        timed(patched('/xl/worksheets/sheet1.xml', /<cols>[\s\S]*?<\/cols>/,
            `<cols>${'<col min="1" max="16384" width="8.5" customWidth="1"/>'.repeat(100_000)}</cols>`),
        (run) => expect(refs(run())).toContain('C10'));
        const siblings = Array.from({ length: 16_000 }, (_, index) =>
            `<conditionalFormatting xmlns:p${index}="urn:p${index}" sqref="Z1"/>`).join('');
        timed(patched('/xl/worksheets/sheet1.xml', '<legacyDrawing', `${siblings}<legacyDrawing`),
            (run) => expect(refs(run())).toContain('C10'));
    }, 30_000);
    it('checks a box moved by whole columns in pixels, and reads an unreadable box as only that note\'s', () => {
        // A left offset of 1000 px puts the left edge past the right one.
        const inside_out = patched('/xl/drawings/vmlDrawing1.vml', '<x:Anchor>1, 15, 0, 2, 3, 15, 3, 16', '<x:Anchor>1, 1000, 0, 2, 3, 15, 3, 16');
        expect(() => save(cut([0, 0], [0, 8], 'x'), inside_out)).toThrow(/A1 on "Notes" is kept in a drawing/);
        // An offset Excel never writes (a sign) makes only that box
        // unmovable.
        const signed = patched('/xl/drawings/vmlDrawing1.vml', '<x:Anchor>7, 15, 5, 10, 9, 15, 7, 11', '<x:Anchor>7, 15, 5, 10, 9, 15, 7, -3');
        expect(refs(save(cut([0, 0], [0, 8], 'x'), signed))).toContain('I1');
        expect(() => save(cut([6, 6], [20, 6], 'x'), signed)).toThrow(/G7 on "Notes" is kept in a drawing/);
    });

    it('lays columns out in the Normal style\'s font, from the styles part the workbook names', () => {
        // Normal is the second cell style entry, in Arial 11 (8-pixel digits).
        const arial = ZipPackage.open(raw);
        arial.replace('/xl/styles.xml', Buffer.from(text(arial, '/xl/styles.xml')
            .replace('<fonts count="2">', '<fonts count="3">')
            .replace('</fonts>', '<font><sz val="11"/><name val="Arial"/></font></fonts>')
            .replace('<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
                '<cellStyleXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0"/></cellStyleXfs>')
            .replace('<cellStyle name="Normal" xfId="0" builtinId="0"/>', '<cellStyle name="Normal" xfId="1" builtinId="0"/>')));
        expect(shapes(save(cut([1, 1], [9, 2], 'hello'), arial.write()))[2])
            .toMatchObject({ anchor: '3, 15, 8, 10, 5, 65, 12, 4', left: '161.25' });
        // The styles part moved elsewhere, in Calibri 18: refused, not read
        // as Calibri 11 from where it used to be.
        const large = ZipPackage.open(new Uint8Array(readFileSync('src/test/fixtures/notes-large-font.xlsx')));
        const moved = ZipPackage.open(raw);
        moved.remove('/xl/styles.xml');
        moved.add('/xl/custom/styles2.xml', large.read('/xl/styles.xml')!);
        moved.replace('/xl/_rels/workbook.xml.rels', Buffer.from(text(moved, '/xl/_rels/workbook.xml.rels')
            .replace('Target="styles.xml"', 'Target="custom/styles2.xml"')));
        moved.replace('/[Content_Types].xml', Buffer.from(text(moved, '/[Content_Types].xml')
            .replace('PartName="/xl/styles.xml"', 'PartName="/xl/custom/styles2.xml"')));
        expect(() => save(cut([1, 1], [9, 2], 'hello'), moved.write())).toThrow(/font, Calibri 18/);
    });

    it('moves margins in their own unit and refuses one it can\'t read', () => {
        const margin = (value: string) => patched('/xl/drawings/vmlDrawing1.vml', 'margin-left:107.25pt', `margin-left:${value}`);
        const left = (workbook: Uint8Array) =>
            /margin-left:([^;]*)/.exec(text(save(cut([1, 1], [9, 2], 'hello'), workbook), '/xl/drawings/vmlDrawing1.vml')
                .split('<v:shape ')[3])![1];
        expect(left(margin('143px'))).toBe('207px');
        expect(left(margin('107.25390625pt'))).toBe('155.25390625pt');
        expect(() => save(cut([1, 1], [9, 2], 'hello'), margin('NaNpt'))).toThrow(/B2 on "Notes" is kept in a drawing/);
    });

    it('moves the margins of an openpyxl note, which has no anchor', () => {
        const workbook = new Uint8Array(readFileSync('src/test/fixtures/notes-openpyxl.xlsx'));
        const saved = ZipPackage.open(write_xlsx_workbook_cell_edits(workbook, [{ sheetIndex: 0, edits: cut([1, 1], [3, 2], 'v') }]));
        const vml = text(saved, '/xl/drawings/commentsDrawing1.vml');
        expect(vml).toContain('margin-left:107.25pt;margin-top:31.5pt');
        expect(vml).toContain('<ns2:Row>3</ns2:Row><ns2:Column>2</ns2:Column>');
        expect(text(saved, '/xl/comments/comment1.xml')).toContain('ref="C4"');
    });

    it('refuses on an external threaded-comment link, and reads many drawing links quickly', () => {
        const external = patched('/xl/worksheets/_rels/sheet1.xml.rels', '</Relationships>',
            '<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" '
            + 'Target="https://example.invalid/t.xml" TargetMode="External"/></Relationships>');
        expect(() => save(cut([1, 1], [9, 2], 'hello'), external)).toThrow(/B2 on "Notes" has an external threaded-comment link that Table Viewer can't read/);
        const declarations = Array.from({ length: 3_500 }, (_, index) => ` xmlns:q${index}="urn:q${index}"`).join('');
        const sheet = ZipPackage.open(raw);
        const xml = text(sheet, '/xl/worksheets/sheet1.xml');
        const drawing = /<legacyDrawing [^>]*\/>/.exec(xml)![0];
        sheet.replace('/xl/worksheets/sheet1.xml', Buffer.from(xml
            .replace('<worksheet ', `<worksheet${declarations} `)
            .replace(drawing, drawing.repeat(3_500))));
        const workbook = sheet.write();
        const started = performance.now();
        expect(() => save(cut([1, 1], [9, 2], 'hello'), workbook)).toThrow(/B2 on "Notes" is kept in/);
        expect(performance.now() - started).toBeLessThan(2_000);
    });
    it('reads the Normal style however its id is spelled, refuses a missing styles part, and caps widths', () => {
        const arial = ZipPackage.open(raw);
        arial.replace('/xl/styles.xml', Buffer.from(text(arial, '/xl/styles.xml')
            .replace('<fonts count="2">', '<fonts count="3">')
            .replace('</fonts>', '<font><sz val="11"/><name val="Arial"/></font></fonts>')
            .replace('<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
                '<cellStyleXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0"/></cellStyleXfs>')
            .replace('<cellStyle name="Normal" xfId="0" builtinId="0"/>', '<cellStyle name="Normal" xfId="1" builtinId="00"/>')));
        expect(shapes(save(cut([1, 1], [9, 2], 'hello'), arial.write()))[2]).toMatchObject({ left: '161.25' });
        const missing = patched('/xl/_rels/workbook.xml.rels', 'Target="styles.xml"', 'Target="gone/styles.xml"');
        expect(() => save(cut([1, 1], [9, 2], 'hello'), missing)).toThrow(/font, an unreadable font/);
        expect(() => save(cut([1, 1], [9, 2], 'hello'), patched('/xl/worksheets/sheet1.xml', '<cols>',
            '<cols><col min="9" max="9" width="256" customWidth="1"/>'))).toThrow(/B2 on "Notes" is kept in a worksheet/);
    });

    it('keeps a duplicate box on another note from stopping this one, and reads long drawing links quickly', () => {
        const doubled = patched('/xl/drawings/vmlDrawing1.vml', '<x:Anchor>7, 15, 5, 10, 9, 15, 7, 11</x:Anchor>',
            '<x:Anchor>7, 15, 5, 10, 9, 15, 7, 11</x:Anchor><x:Anchor>7, 15, 5, 10, 9, 15, 7, 11</x:Anchor>');
        expect(refs(save(cut([1, 1], [9, 2], 'hello'), doubled))).toContain('C10');
        expect(() => save(cut([6, 6], [20, 6], 'x'), doubled)).toThrow(/G7 on "Notes" is kept in a drawing/);
        const declarations = Array.from({ length: 20_000 }, (_, index) => ` xmlns:q${index}="urn:q${index}" q${index}:id="x"`).join('');
        const sheet = ZipPackage.open(raw);
        sheet.replace('/xl/worksheets/sheet1.xml', Buffer.from(text(sheet, '/xl/worksheets/sheet1.xml')
            .replace('<legacyDrawing ', `<legacyDrawing${declarations} `)));
        const workbook = sheet.write();
        const started = performance.now();
        expect(refs(save(cut([1, 1], [9, 2], 'hello'), workbook))).toContain('C10');
        expect(performance.now() - started).toBeLessThan(2_000);
    });
    it('places the box beside its new cell as XlsxWriter places a note there', () => {
        // B2 to E2, past the 19-pixel column E: XlsxWriter's own E2 note
        // starts 15 px into F, 217.5 pt from the left.
        const saved = save(cut([1, 1], [1, 4], 'hello'));
        expect(shapes(saved)[2]).toMatchObject({ anchor: '5, 15, 0, 10, 7, 15, 4, 4', left: '217.5', top: '7.5' });
    });

    it('reads an Excel-style shape tag, single-quoted over several lines', () => {
        const excel = patched('/xl/drawings/vmlDrawing1.vml',
            'style="position:absolute;margin-left:107.25pt;margin-top:7.5pt;width:96pt;height:55.5pt;z-index:3;visibility:hidden"',
            "style='position:absolute;\n  margin-left:107.25pt;margin-top:7.5pt;width:96pt;height:55.5pt;\n  z-index:3;visibility:hidden'");
        const vml = text(save(cut([1, 1], [9, 2], 'hello'), excel), '/xl/drawings/vmlDrawing1.vml');
        expect(vml).toContain("style='position:absolute;\n  margin-left:155.25pt;margin-top:152.25pt;width:96pt;height:55.5pt;\n  z-index:3;visibility:hidden'");
    });

    it('moves an openpyxl note sideways in a font it can\'t measure, its left margin as written', () => {
        const courier = ZipPackage.open(new Uint8Array(readFileSync('src/test/fixtures/notes-openpyxl.xlsx')));
        courier.replace('/xl/styles.xml', Buffer.from(text(courier, '/xl/styles.xml').replace('<name val="Calibri" />', '<name val="Courier New" />')));
        const saved = ZipPackage.open(write_xlsx_workbook_cell_edits(courier.write(), [{ sheetIndex: 0, edits: cut([1, 1], [3, 2], 'v') }]));
        expect(text(saved, '/xl/drawings/commentsDrawing1.vml')).toContain('margin-left:59.25pt;margin-top:31.5pt');
        expect(text(saved, '/xl/comments/comment1.xml')).toContain('ref="C4"');
    });
    it('moves an XlsxWriter box with a fractional offset', () => {
        // Row 3 is 20.5 px: XlsxWriter ends B2's box 3.5 px into row 5.
        const fractional = new Uint8Array(readFileSync('src/test/fixtures/notes-fractional-row.xlsx'));
        const anchor = (to: [number, number]) => /<x:Anchor>([^<]*)</.exec(text(ZipPackage.open(write_xlsx_workbook_cell_edits(
            fractional, [{ sheetIndex: 0, edits: cut([1, 1], to, 'x') }])), '/xl/drawings/vmlDrawing1.vml'))![1];
        // Sideways, as XlsxWriter places its own C2 note.
        expect(anchor([1, 2])).toBe('3, 15, 0, 10, 5, 15, 4, 3.5');
        // Down a row, past the 20.5-pixel row, as XlsxWriter places its own
        // B3 note.
        expect(anchor([2, 1])).toBe('2, 15, 1, 10, 4, 15, 5, 3.5');
    });

    it('keeps an openpyxl box on the sheet when its note moves to A1', () => {
        const workbook = new Uint8Array(readFileSync('src/test/fixtures/notes-openpyxl.xlsx'));
        const saved = ZipPackage.open(write_xlsx_workbook_cell_edits(workbook, [{ sheetIndex: 0, edits: cut([1, 1], [0, 0], 'v') }]));
        expect(text(saved, '/xl/drawings/commentsDrawing1.vml')).toContain('margin-left:11.25pt;margin-top:0pt');
    });

    it('rejects long malformed numbers in one pass', () => {
        const digits = '1'.repeat(200_000);
        const started = performance.now();
        expect(worksheet_layout(SHEET(`<cols><col min="1" max="1" width="${digits}x"/></cols><sheetData/>`))).toBeUndefined();
        expect(moved_shape_style(`margin-left:${digits}pt!`, 64, 0)).toBeUndefined();
        expect(performance.now() - started).toBeLessThan(1_000);
    });
    it('replays a chain of cuts gesture by gesture, the box clamped where a cut clamped it', () => {
        const g7 = (edits: XlsxCellEdit[]) => shapes(save(edits))[4];
        // G7 to G1 slides the box down onto the sheet; G1 to G3 then moves
        // that box two rows, not the one row a direct G7 to G3 would.
        expect(g7(cut([6, 6], [0, 6], 'x'))).toMatchObject({ anchor: '7, 15, 0, 10, 9, 15, 4, 4', top: '7.5' });
        expect(g7([
            { row: 6, col: 6, value: '' },
            { row: 0, col: 6, value: '', valueEditOrder: 2, movedFrom: { row: 6, col: 6, order: 1 } },
            { row: 2, col: 6, value: 'x', valueEditOrder: 2, movedFrom: { row: 0, col: 6, order: 2 } },
        ])).toMatchObject({ anchor: '7, 15, 2, 10, 9, 15, 6, 4', row: '2', top: '37.5' });
        expect(g7(cut([6, 6], [2, 6], 'x'))).toMatchObject({ anchor: '7, 15, 1, 10, 9, 15, 5, 4' });
        // Separate saves commit the clamp at G1. Within one Save the note
        // ends at home, so its original box must survive byte for byte.
        const separate = shapes(ZipPackage.open(write_xlsx_workbook_cell_edits(
            new Uint8Array(Buffer.from(write_xlsx_workbook_cell_edits(raw, [{ sheetIndex: 0, edits: cut([6, 6], [0, 6], 'x') }]))),
            [{ sheetIndex: 0, edits: cut([0, 6], [6, 6], 'x') }],
        )))[4];
        const combined = g7([
            { row: 6, col: 6, value: '' },
            { row: 0, col: 6, value: '', valueEditOrder: 2, movedFrom: { row: 6, col: 6, order: 1 } },
            { row: 6, col: 6, value: 'x', valueEditOrder: 2, movedFrom: { row: 0, col: 6, order: 2 } },
        ]);
        expect(combined).not.toEqual(separate);
        expect(combined).toEqual(shapes(ZipPackage.open(raw))[4]);
        expect(refs(save([
            { row: 6, col: 6, value: '' },
            { row: 0, col: 6, value: '', valueEditOrder: 2, movedFrom: { row: 6, col: 6, order: 1 } },
            { row: 6, col: 6, value: 'x', valueEditOrder: 2, movedFrom: { row: 0, col: 6, order: 2 } },
        ]))).toEqual(['A1', 'B2', 'D5', 'G7', 'XFD1048576']);
    });

    it('refuses while another worksheet\'s links can\'t be read whole', () => {
        for (const rels of [
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1"',
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + '<Relationship Id="rId1" Type="t" Target="../comments1.xml"/><!-- --><Relationship Id="rId2" Target=</Relationships>',
        ]) {
            const broken = ZipPackage.open(raw);
            broken.add('/xl/worksheets/_rels/sheet2.xml.rels', Buffer.from(rels));
            expect(() => save(cut([1, 1], [9, 2], 'hello'), broken.write()), rels).toThrow(/another worksheet's links can't be read/);
        }
    });

    it('counts every link to a notes part, a repeated Id included', () => {
        const shared = ZipPackage.open(raw);
        shared.add('/xl/worksheets/_rels/sheet2.xml.rels', Buffer.from(
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments1.xml"/>'
            + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/x.png"/>'
            + '</Relationships>'));
        expect(() => save(cut([1, 1], [9, 2], 'hello'), shared.write())).toThrow(/another worksheet shares/);
    });

    it('keeps fractional offsets inside a cell and writes them as the reader reads them', () => {
        const geometry = worksheet_geometry(SHEET('<sheetData/>'));
        expect(geometry.row_at(39.5)).toEqual({ row: 1, offset: 19.5 });
        expect(geometry.column_at(127.25)).toEqual({ col: 1, offset: 63.25 });
        // Across the narrow column E by pixels: offsets of 0.1 and 1.1 stay
        // within a millionth.
        const narrow = worksheet_layout(SHEET('<cols><col min="5" max="5" width="2.7109375" customWidth="1"/></cols><sheetData/>'))!;
        const box = moved_note_box([1, 0.1, 0, 2, 3, 1.1, 3, 16], narrow, 7, { row: 0, col: 0 }, { row: 0, col: 3 }) as MovedNoteBox;
        for (const value of box.values) expect(String(value)).toMatch(/^\d+(\.\d{1,6})?$/);
        expect(box.values).toEqual([4, 0.1, 0, 2, 6, 46.1, 3, 16]);
    });
});

it('indexes wide anchors once across nine repeating shifts and checks both ends of the span', () => {
    const size = 16_384;
    let visits = 0;
    const same = layout_range_matcher(size, index => {
        visits++;
        return index === size - 1 || index === 0 ? 'wide' : 'normal';
    });
    for (let i = 0; i < size; i++) {
        const shift = i % 9 + 1;
        expect(same(1, 1 + shift, size - 11)).toBe(true);
        expect(same(1, 1 + shift, size - 1 - shift)).toBe(false);
        expect(same(shift, 0, size - 11)).toBe(false);
    }
    expect(visits).toBeLessThan(6 * size);
    const layout = worksheet_layout(SHEET('<sheetData/>'))!;
    for (let shift = 1; shift <= 9; shift++) {
        expect(moved_note_box([1, 0, 0, 0, 16374, 0, 1, 0], layout, 7, { row: 0, col: 0 }, { row: 0, col: shift }))
            .toMatchObject({ values: [1 + shift, 0, 0, 0, 16374 + shift, 0, 1, 0] });
    }
});

it('compares shifted custom heights and their gaps even across many distinct shifts', () => {
    const rows = Array.from({ length: 1024 }, (_, i) => `<row r="${2 * i + 1}" ht="${i === 800 ? 30 : 15}"/>`);
    const tall = worksheet_layout(SHEET('<sheetData>' + rows.join('') + '</sheetData>'))!;
    for (let i = 0; i < 100; i++) {
        const shift = 2 * (i % 17 + 1);
        expect(tall.rows_same(0, 1400, shift)).toBe(true);
        expect(tall.rows_same(0, 1600 - shift, shift)).toBe(false);
        expect(tall.rows_same(shift, 1400 + shift, -shift)).toBe(true);
    }
    // Shifted spans can have the same custom count but differ in position.
    const layout = worksheet_layout(SHEET('<sheetData>'
        + '<row r="2" ht="20"/><row r="4" ht="20"/><row r="8" ht="20"/></sheetData>'))!;
    for (let i = 0; i < 10; i++) {
        expect(layout.rows_same(0, 1, 2)).toBe(true);
        expect(layout.rows_same(0, 1, 7)).toBe(false);
        expect(layout.rows_same(2, 3, -2)).toBe(true);
    }
});
