import { describe, it, expect, vi } from 'vitest';
import type { LoadedRow } from '../row-page-codec';
import { row_of_cells } from '../webview/loaded-row';
import {
    format_selection_tsv,
    copied_literal,
    copied_text_is_literal,
    copy_truncation_message,
    display_row_indices,
    copy_html_over_budget,
    max_copy_rows_for_columns,
    utf8_length,
} from '../webview/grid-copy-model';
import type { RenderedCell } from '../data-source/interface';
import type { MergeRange } from '../types';
import { MergeIndex } from '../webview/merge-index';

const cell = (raw: string, formatted = raw): RenderedCell => ({
    raw,
    formatted,
    bold: false,
    italic: false,
});

// A loader over a dense in-memory grid; rows outside `loaded` are "not resident".
function loader(
    grid: Record<number, (RenderedCell | null)[]>,
): (row: number) => LoadedRow | undefined {
    return (row) => grid[row] && row_of_cells(grid[row]);
}

const NO_MERGES = new MergeIndex([]);

describe('max_copy_rows_for_columns', () => {
    it('bounds whole-sheet copies by both rows and total cells', () => {
        expect(max_copy_rows_for_columns(1)).toBe(100_000);
        expect(max_copy_rows_for_columns(5_972)).toBe(167);
        expect(max_copy_rows_for_columns(2_000_000)).toBe(1);
        expect(max_copy_rows_for_columns(0)).toBe(0);
        expect(max_copy_rows_for_columns(1, undefined, undefined, 2_045)).toBe(16_408);
    });
});

describe('display_row_indices', () => {
    it('lazily expands ordered display-row intervals', () => {
        expect(Array.from(display_row_indices([
            { start: 1, end: 2 },
            { start: 5, end: 7 },
        ]))).toEqual([1, 2, 5, 6, 7]);
    });
});

describe('format_selection_tsv', () => {
    it('copies unrounded XLSX numbers and counts the text actually copied', () => {
        const row: RenderedCell[] = [
            { ...cell('1.2345', '1.23'), rawType: 'number' },
            { ...cell('0.125', '13%'), rawType: 'number', formula: '=1/8' },
            { ...cell('2023-06-01', '6/1/23'), rawType: 'date', numericRaw: 45078 },
            { ...cell('001'), rawType: 'string' },
            { ...cell('#DIV/0!'), rawType: 'error' },
        ];
        const selection = { y: 0, height: 2, source_columns: [0, 1, 2, 3, 4] };
        const get_row = loader({ 0: row, 1: row });
        const line = '1.2345\t0.125\t6/1/23\t001\t#DIV/0!';
        const budget = { max_bytes: utf8_length(line) * 2 };
        const result = format_selection_tsv(selection, get_row, NO_MERGES, 'exceptNumbers', 2, undefined, budget);
        expect(result.text).toBe(line);
        expect(result.rowCapped).toBe(true);
        // Other formats can use a number's display text for a label.
        const labeled = format_selection_tsv(selection, get_row, NO_MERGES, true, 2, undefined, budget);
        expect(labeled.text.split('\n')).toEqual(Array(2).fill('1.23\t13%\t6/1/23\t001\t#DIV/0!'));
    });

    it('copies a single cell', () => {
        const get_row = loader({ 0: [cell('a'), cell('b')] });
        const out = format_selection_tsv(
            { y: 0, height: 1, source_columns: [1] },
            get_row,
            NO_MERGES,
            true,
        );
        expect(out).toEqual({
            text: 'b',
            rowCapped: false,
            nonResident: false,
            rowCap: 100_000,
        });
    });

    it('joins columns with tabs and rows with newlines', () => {
        const get_row = loader({
            0: [cell('a'), cell('b'), cell('c')],
            1: [cell('d'), cell('e'), cell('f')],
        });
        const out = format_selection_tsv(
            { y: 0, height: 2, source_columns: [0, 1, 2] },
            get_row,
            NO_MERGES,
            true,
        );
        expect(out.text).toBe('a\tb\tc\nd\te\tf');
        expect(out.rowCapped).toBe(false);
        expect(out.nonResident).toBe(false);
    });

    it('copies an ordered non-contiguous source-column list', () => {
        const get_row = loader({
            0: [cell('a'), cell('hidden-b'), cell('c'), cell('hidden-d'), cell('e')],
        });
        const out = format_selection_tsv(
            { y: 0, height: 1, source_columns: [0, 2, 4] },
            get_row,
            NO_MERGES,
            true,
        );
        expect(out.text).toBe('a\tc\te');
    });

    it('preserves the supplied source-column order', () => {
        const get_row = loader({ 0: [cell('a'), cell('b'), cell('c')] });
        const out = format_selection_tsv(
            { y: 0, height: 1, source_columns: [2, 0] },
            get_row,
            NO_MERGES,
            true,
        );
        expect(out.text).toBe('c\ta');
    });

    it('copies explicit noncontiguous rows without expanding their bounding range', () => {
        const get_row = loader({
            0: [cell('row-0')],
            1: [cell('row-1')],
            3: [cell('row-3')],
        });
        const out = format_selection_tsv(
            { row_indices: [0, 3], row_count: 2, source_columns: [0] },
            get_row,
            NO_MERGES,
            true,
        );
        expect(out.text).toBe('row-0\nrow-3');
        expect(out.nonResident).toBe(false);
    });

    it('caps explicit selected rows without materializing trailing rows', () => {
        let yielded = 0;
        const rows = {
            *[Symbol.iterator]() {
                for (let row = 0; row < 10; row++) {
                    yielded += 1;
                    yield row;
                }
            },
        };
        const out = format_selection_tsv(
            { row_indices: rows, row_count: 10, source_columns: [0] },
            (row) => row_of_cells([cell(`row-${row}`)]),
            NO_MERGES,
            true,
            3,
        );
        expect(out.text).toBe('row-0\nrow-1\nrow-2');
        expect(out.rowCapped).toBe(true);
        expect(yielded).toBe(3);
    });

    it('copies raw text when formatting is off', () => {
        const get_row = loader({ 0: [cell('1000', '$1,000')] });
        const out = format_selection_tsv(
            { y: 0, height: 1, source_columns: [0] },
            get_row,
            NO_MERGES,
            false,
        );
        expect(out.text).toBe('1000');
    });

    it('copies formatted text when formatting is on', () => {
        const get_row = loader({ 0: [cell('1000', '$1,000')] });
        const out = format_selection_tsv(
            { y: 0, height: 1, source_columns: [0] },
            get_row,
            NO_MERGES,
            true,
        );
        expect(out.text).toBe('$1,000');
    });

    it('blanks merge-hidden cells, keeping the anchor text', () => {
        // A 1x2 horizontal merge over (0,0)-(0,1): col 1 is hidden.
        const get_row = loader({ 0: [cell('merged'), cell('shadow'), cell('x')] });
        const merges: MergeRange[] = [
            { startRow: 0, startCol: 0, endRow: 0, endCol: 1 },
        ];
        const out = format_selection_tsv(
            { y: 0, height: 1, source_columns: [0, 1, 2] },
            get_row,
            new MergeIndex(merges),
            true,
        );
        expect(out.text).toBe('merged\t\tx');
    });

    it('blanks vertically covered cells in a multi-row merge', () => {
        // A 2x1 vertical merge over (0,0)-(1,0): the cell at (1,0) is covered
        // (inside the merge, not the anchor) and must copy as blank.
        const get_row = loader({
            0: [cell('merged'), cell('a')],
            1: [cell('shadow'), cell('b')],
        });
        const merges: MergeRange[] = [
            { startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
        ];
        const out = format_selection_tsv(
            { y: 0, height: 2, source_columns: [0, 1] },
            get_row,
            new MergeIndex(merges),
            true,
        );
        expect(out.text).toBe('merged\ta\n\tb');
    });

    it('finds each copied row\'s merges once, not once per cell', () => {
        // 64 disjoint vertical merges, one per column, down rows 0..9.
        const merges: MergeRange[] = Array.from({ length: 64 }, (_, col) => ({
            startRow: 0, startCol: col, endRow: 9, endCol: col,
        }));
        const index = new MergeIndex(merges);
        const lookups = vi.spyOn(index, 'row_lookup');
        const covered = vi.spyOn(index, 'is_covered');
        const columns = Array.from({ length: 64 }, (_, col) => col);
        const grid = Object.fromEntries(Array.from({ length: 10 }, (_, r) => [r, columns.map((col) => cell(`${r}:${col}`))]));

        const out = format_selection_tsv({ y: 0, height: 10, source_columns: columns }, loader(grid), index, true);

        const lines = out.text.split('\n');
        expect(lines[0]).toBe(columns.map((col) => `0:${col}`).join('\t'));
        expect(lines.slice(1).every((line) => line === '\t'.repeat(63))).toBe(true);
        expect(lookups).toHaveBeenCalledTimes(10);
        expect(covered).not.toHaveBeenCalled();
    });

    it('blanks a covered cell reached via the rect x/y offset', () => {
        // Selecting only the bottom-right 1x1 covered cell of a 2x2 merge
        // anchored at (5,5) proves abs coords (not rect-relative) drive
        // is_covered: (6,6) is covered, so it copies blank.
        const get_row = loader({
            6: [null, null, null, null, null, null, cell('shadow')],
        });
        const merges: MergeRange[] = [
            { startRow: 5, startCol: 5, endRow: 6, endCol: 6 },
        ];
        const out = format_selection_tsv(
            { y: 6, height: 1, source_columns: [6] },
            get_row,
            new MergeIndex(merges),
            true,
        );
        expect(out.text).toBe('');
    });

    it('emits blanks and flags truncated when a row is not loaded', () => {
        const get_row = loader({ 0: [cell('a'), cell('b')] }); // row 1 missing
        const out = format_selection_tsv(
            { y: 0, height: 2, source_columns: [0, 1] },
            get_row,
            NO_MERGES,
            true,
        );
        expect(out.text).toBe('a\tb\n\t');
        expect(out.nonResident).toBe(true);
        expect(out.rowCapped).toBe(false);
    });

    it('caps the row count at max_rows and flags truncated', () => {
        const grid: Record<number, (RenderedCell | null)[]> = {};
        for (let r = 0; r < 10; r++) grid[r] = [cell(`r${r}`)];
        const out = format_selection_tsv(
            { y: 0, height: 10, source_columns: [0] },
            loader(grid),
            NO_MERGES,
            true,
            3,
        );
        expect(out.text).toBe('r0\nr1\nr2');
        expect(out.rowCapped).toBe(true);
        expect(out.nonResident).toBe(false);
    });

    it('reports no truncation reason for a complete copy', () => {
        const out = format_selection_tsv(
            { y: 0, height: 1, source_columns: [0] },
            loader({ 0: [cell('a')] }),
            NO_MERGES,
            true,
        );
        expect(out.rowCapped).toBe(false);
        expect(out.nonResident).toBe(false);
    });

    it('reports only row-cap when the selection overflows the cap but every copied row is resident', () => {
        // height 5 > cap 2, and both copied rows (0, 1) are loaded, so no
        // emitted row is blank: the cap is the only applicable condition.
        const out = format_selection_tsv(
            { y: 0, height: 5, source_columns: [0] },
            loader({ 0: [cell('a')], 1: [cell('b')] }),
            NO_MERGES,
            true,
            2,
        );
        expect(out.rowCapped).toBe(true);
        expect(out.nonResident).toBe(false);
    });

    it('reports both row-cap and non-resident when an emitted row was blank-filled and trailing rows were dropped', () => {
        // height 5 > cap 2, and copied row 1 is non-resident (blank in the TSV).
        // Both conditions are independently true and both are reported.
        const out = format_selection_tsv(
            { y: 0, height: 5, source_columns: [0] },
            loader({ 0: [cell('a')] }), // row 1 missing
            NO_MERGES,
            true,
            2,
        );
        expect(out.text).toBe('a\n');
        expect(out.rowCapped).toBe(true);
        expect(out.nonResident).toBe(true);
    });
});

describe('format_selection_tsv copy limits', () => {
    const grid = Object.fromEntries(Array.from({ length: 5 }, (_, row) => [row, [cell('x'.repeat(10)), cell('é')]]));
    const selection = { y: 0, height: 5, source_columns: [0, 1] };

    it('counts UTF-8 bytes as the clipboard holds them', () => {
        expect(utf8_length('abc')).toBe(3);
        expect(utf8_length('é')).toBe(2);
        expect(utf8_length('中')).toBe(3);
        expect(utf8_length('😀')).toBe(4);
    });

    it('stops before the row that would pass the byte budget, and names the rows copied', () => {
        // Each line is 13 bytes ("x" x 10, a tab, two for é), plus a newline between lines.
        const out = format_selection_tsv(selection, loader(grid), NO_MERGES, true, 100, undefined, { max_bytes: 41 });
        expect(out.text.split('\n')).toHaveLength(3);
        expect(out.rowCapped).toBe(true);
        expect(out.rowCap).toBe(3);
        expect(copy_truncation_message(out)).toBe(
            'Copied data was clipped: only the first 3 rows of the selection were copied (copy limit).',
        );
    });

    it('charges the header once without counting it as a data row', () => {
        // Four header bytes, then 14 per record including its leading newline.
        const out = format_selection_tsv(selection, loader(grid), NO_MERGES, true, 100, undefined, {
            header: ['é', 'B'], max_bytes: 31,
        });
        expect(out.text).toBe('é\tB\nxxxxxxxxxx\té');
        expect(out.rowCap).toBe(1);
    });

    it('copies at least one row however small the budget', () => {
        const out = format_selection_tsv(selection, loader(grid), NO_MERGES, true, 100, undefined, { max_bytes: 1 });
        expect(out.text).toBe(`${'x'.repeat(10)}\té`);
        expect(out.rowCap).toBe(1);
    });

    it('reports a withheld row copied blank, and nothing for copies that do not check', () => {
        const blank = { ...grid, 2: [null, null] };
        const checked = format_selection_tsv(selection, loader(blank), NO_MERGES, true, 100, undefined, {
            is_withheld: (row) => row === 2,
        });
        expect(checked.withheld).toBe(true);
        expect(copy_truncation_message(checked)).toBe('Copied data was clipped: rows too large to display were copied blank.');
        const unchecked = format_selection_tsv(selection, loader(blank), NO_MERGES, true, 100);
        expect(unchecked).not.toHaveProperty('withheld');
        expect(copy_truncation_message(unchecked)).toBeNull();
    });
});

describe('copy_html_over_budget', () => {
    it('bounds what escaping takes without building the HTML', () => {
        // Sol's review case: ampersands take five characters each in HTML.
        expect(copy_html_over_budget([['&'.repeat(100)]], 400)).toBe(true);
        expect(copy_html_over_budget([['a'.repeat(100)]], 400)).toBe(false);
        expect(copy_html_over_budget([['&'.repeat(7_000_000)]])).toBe(true);
        expect(copy_html_over_budget([['a'.repeat(7_000_000)]])).toBe(false);
    });

    it('is named in a copy warning only beside another clause', () => {
        const clean = { rowCapped: false, nonResident: false, rowCap: 10, plainTextOnly: true };
        expect(copy_truncation_message(clean)).toBeNull();
        expect(copy_truncation_message({ ...clean, rowCapped: true })).toBe(
            'Copied data was clipped: only the first 10 rows of the selection were copied (copy limit); '
                + 'it was copied as plain text only, too large to carry formatting.',
        );
    });
});

describe('copy_truncation_message', () => {
    it('returns null when nothing was clipped', () => {
        expect(
            copy_truncation_message({
                rowCapped: false,
                nonResident: false,
                rowCap: 100_000,
            }),
        ).toBeNull();
    });

    it('explains a non-resident clip (rows beyond the loaded range)', () => {
        const msg = copy_truncation_message({
            rowCapped: false,
            nonResident: true,
            rowCap: 100_000,
        });
        expect(msg).toMatch(/copied/i);
        expect(msg).toMatch(/loaded/i);
    });

    it('explains a row-cap clip mentioning the 100,000-row limit', () => {
        const msg = copy_truncation_message({
            rowCapped: true,
            nonResident: false,
            rowCap: 100_000,
        });
        expect(msg).toMatch(/copied/i);
        expect(msg).toMatch(/100,000/);
    });

    it('reports both conditions in one message when both apply', () => {
        const msg = copy_truncation_message({
            rowCapped: true,
            nonResident: true,
            rowCap: 100_000,
        });
        expect(msg).toMatch(/100,000/);
        expect(msg).toMatch(/loaded/i);
    });

    it('names the effective cap, not the default, when a smaller cap was used', () => {
        const get_row = loader({ 0: [cell('a')], 1: [cell('b')] });
        const out = format_selection_tsv(
            { y: 0, height: 2, source_columns: [0] },
            get_row,
            NO_MERGES,
            true,
            1,
        );
        const msg = copy_truncation_message(out);
        expect(msg).toMatch(/first 1 rows/);
        expect(msg).not.toMatch(/100,000/);
    });

    it('treats null cells as empty', () => {
        const get_row = loader({ 0: [cell('a'), null] });
        const out = format_selection_tsv(
            { y: 0, height: 1, source_columns: [0, 1] },
            get_row,
            NO_MERGES,
            true,
        );
        expect(out.text).toBe('a\t');
    });
});

describe('copied_text_is_literal', () => {
    it('is true for a plain string, loaded or pending, and for a blank cell', () => {
        expect(copied_text_is_literal(cell('Budget *draft* v2'), undefined)).toBe(true);
        expect(copied_text_is_literal(null, undefined)).toBe(true);
        expect(copied_text_is_literal(cell('old'), { value: 'a *b*' })).toBe(true);
    });

    it('is false for formulas and formatted runs', () => {
        expect(copied_text_is_literal({ ...cell('6'), formula: '=C2*2' }, undefined)).toBe(false);
        expect(copied_text_is_literal({
            ...cell('bold word'),
            richText: { runs: [{ text: 'bold', style: { bold: true } }, { text: ' word' }] },
        }, undefined)).toBe(false);
        expect(copied_text_is_literal(cell('x'), { value: '=A1' })).toBe(false);
        // A pasted literal `=1+1` is kept as explicit unstyled runs: still literal.
        expect(copied_text_is_literal(cell('x'), {
            value: '=1+1',
            valueRuns: { runs: [{ text: '=1+1' }] },
        })).toBe(true);
        // A whole-cell style is formatting too, as the editor reads it.
        expect(copied_text_is_literal({ ...cell('*x*'), bold: true }, undefined)).toBe(false);
        expect(copied_text_is_literal(cell('x'), {
            value: 'draft',
            valueRuns: { runs: [{ text: 'draft', style: { italic: true } }] },
        })).toBe(false);
    });
});

describe('copied_literal', () => {
    it('keeps a string cell a string, and other plain values literal', () => {
        expect(copied_literal({ ...cell(' 123 '), rawType: 'string' }, undefined)).toBe('string');
        expect(copied_literal({ ...cell('123'), rawType: 'number' }, undefined)).toBe(true);
        // A pending literal string (explicit plain runs) is a string; typed text is not.
        expect(copied_literal(cell('x'), { value: '00123', valueRuns: { runs: [{ text: '00123' }] } }))
            .toBe('string');
        expect(copied_literal(cell('x'), { value: '00123' })).toBe(true);
        expect(copied_literal({ ...cell('6'), formula: '=A1' }, undefined)).toBeUndefined();
    });
});
