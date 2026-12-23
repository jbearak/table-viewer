import { describe, it, expect } from 'vitest';
import { get_raw_cell_text } from '../cell-display';
import { packed_has_formatting, type PackedSheet } from '../data-source/cell-fill';
import { MergeIndex } from '../webview/merge-index';
import type { CellData } from '../types';
import { packed_table } from './helpers/packed-cells';

function cell(raw: CellData['raw'], formatted: string, bold = false, italic = false): CellData {
    return { raw, formatted, bold, italic };
}

/** A single sheet of one row of cells. */
function sheet(cells: CellData[]): PackedSheet {
    return {
        table: packed_table(cells.map((c, i) => [0, i, c])),
        merged_cells: new MergeIndex([]),
        row_count: 1,
        col_count: cells.length,
    };
}

describe('get_raw_cell_text', () => {
    it('matches the raw display text for boolean cells', () => {
        expect(get_raw_cell_text(true)).toBe('true');
        expect(get_raw_cell_text(false)).toBe('false');
    });
});

describe('packed_has_formatting', () => {
    it('treats uppercase formatted booleans as formatting differences', () => {
        expect(packed_has_formatting([sheet([cell(true, 'TRUE'), cell(false, 'FALSE')])])).toBe(true);
    });

    it('ignores cells whose formatted values already match raw display text', () => {
        expect(packed_has_formatting([sheet([cell(true, 'true'), cell(42, '42')])])).toBe(false);
    });

    it('detects bold cells as having formatting', () => {
        expect(packed_has_formatting([sheet([cell('text', 'text', true, false)])])).toBe(true);
    });

    it('detects italic cells as having formatting', () => {
        expect(packed_has_formatting([sheet([cell('text', 'text', false, true)])])).toBe(true);
    });

    it('counts a retained number format even when the current value looks raw', () => {
        const formatted = cell(1, '1');
        formatted.numberFormat = { code: '0' };
        expect(packed_has_formatting([sheet([formatted])])).toBe(true);
    });
});
