import { describe, expect, it } from 'vitest';
import { make_streaming_sheet, packed_has_formatting } from '../data-source/cell-fill';
import { MergeIndex } from '../webview/merge-index';
import type { CellData, MergeRange } from '../types';
import { packed_table } from './helpers/packed-cells';

function fastest_ms(run: () => unknown, repeats = 3): number {
    let best = Infinity;
    for (let i = 0; i < repeats; i++) {
        const start = performance.now();
        run();
        best = Math.min(best, performance.now() - start);
    }
    return best;
}

/**
 * `columns - 1` disjoint one-column merges, each spanning every row, and a
 * value in the first column of each row (or in every column, `full`): what a
 * sparse open fills, and the covered cells it returns.
 */
function sheet(rows: number, columns: number, full = false) {
    const merges: MergeRange[] = [];
    for (let c = 1; c < columns; c++) merges.push({ startRow: 0, startCol: c, endRow: rows - 1, endCol: c });
    const cells: [number, number, CellData][] = [];
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < (full ? columns : 1); c++) {
            cells.push([r, c, { raw: r, formatted: String(r), bold: false, italic: false }]);
        }
    }
    const table = packed_table(cells);
    return () => {
        let covered = 0;
        make_streaming_sheet('S', {
            table,
            merged_cells: new MergeIndex(merges),
            row_count: rows,
            col_count: columns,
        }, merges).fill_present!({
            rows() {},
            set(_r, _c, cell) { if (cell === null) covered++; },
        });
        return covered;
    };
}

describe('sparse fill over many merges', () => {
    it('resolves the cells of a populated row without querying every merge per column', () => {
        expect(sheet(4, 5)()).toBe(4 * 4 - 4);
        expect(sheet(4, 5, true)()).toBe(4 * 4 - 4);
        // Each column's or cell's lookup walked every merge active on its row:
        // columns x merges per row, quadratic in the merge count. Linear work
        // grows about 8x here; the bound sits well below the old 64x.
        for (const full of [false, true]) {
            const small = sheet(1_000, 32, full);
            const large = sheet(1_000, 256, full);
            small();
            large();
            expect(fastest_ms(large) / Math.max(fastest_ms(small), 2)).toBeLessThan(24);
        }
    });
});

describe('formatting scan over many merges', () => {
    /** As `sheet`, full; `bold` styles every covered (non-anchor) cell, which must not count. */
    function scan(rows: number, columns: number, bold: boolean) {
        const merges: MergeRange[] = [];
        for (let c = 1; c < columns; c++) merges.push({ startRow: 0, startCol: c, endRow: rows - 1, endCol: c });
        const cells: [number, number, CellData][] = [];
        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < columns; c++) {
                cells.push([r, c, { raw: r, formatted: String(r), bold: bold && r > 0 && c > 0, italic: false }]);
            }
        }
        const working = { table: packed_table(cells), merged_cells: new MergeIndex(merges), row_count: rows, col_count: columns };
        return () => packed_has_formatting([working]);
    }

    it('does not walk every merge on a row for each stored cell', () => {
        expect(scan(4, 5, false)()).toBe(false);
        expect(scan(4, 5, true)()).toBe(false);
        for (const bold of [false, true]) {
            const small = scan(1_000, 32, bold);
            const large = scan(1_000, 256, bold);
            small();
            large();
            expect(fastest_ms(large) / Math.max(fastest_ms(small), 2)).toBeLessThan(24);
        }
    });
});
