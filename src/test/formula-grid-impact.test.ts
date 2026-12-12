import { describe, expect, it } from 'vitest';
import { all_workbook_formula_cells_impact } from '../formula-dependencies';
import { grid_formula_impact, tail_link_roots } from '../webview/formula-grid-impact';

describe('grid output masks', () => {
    it('covers the last cell of a worksheet-sized output with only one calculation target', () => {
        const owners = all_workbook_formula_cells_impact([{ formulaCells: [0, 0] }]).forSheet(0);
        const impact = grid_formula_impact(owners, {
            onEdit: [], outputs: [{ firstRow: 0, lastRow: 1_048_575, firstColumn: 0, lastColumn: 16_383 }],
        });
        expect(impact.size).toBe(1);
        expect([...impact.keys()]).toEqual(['0:0']);
        expect([...impact.cells()]).toEqual([{ row: 0, column: 0 }]);
        expect(impact.follower?.(0, 0)).toBe(false);
        expect(impact.follower?.(1_048_575, 16_383)).toBe(true);
        expect(impact.has(1_048_576, 0)).toBe(false);
        expect(impact.has(0, 16_384)).toBe(false);
    });

    it('keeps gaps and unaffected groups out of the mask for out-of-order output records', () => {
        const outputs = [1024, 2, 1, 6, 12].map(firstRow =>
            ({ firstRow, lastRow: firstRow + 2, firstColumn: 1, lastColumn: 8 }));
        const owners = all_workbook_formula_cells_impact([{ formulaCells: [1, 1, 2, 1, 6, 1, 1024, 1] }]).forSheet(0);
        const impact = grid_formula_impact(owners, { onEdit: [], outputs });
        for (const row of [0, 1, 2, 3, 4, 5, 6, 8, 9, 12, 1023, 1024, 1026, 1027]) {
            for (const column of [0, 1, 2, 5, 8, 9]) {
                const covered = outputs.some(box => owners.has(box.firstRow, box.firstColumn)
                    && row >= box.firstRow && row <= box.lastRow && column >= box.firstColumn && column <= box.lastColumn);
                expect(impact.has(row, column)).toBe(covered);
                expect(impact.follower?.(row, column)).toBe(covered && !owners.has(row, column));
            }
        }
    });

    it('finds single-cell link remnants on both sides of the tail without expanding ranges', () => {
        const link = { kind: 'internal' as const, location: 'Data!B1' };
        const hyperlinkRanges = [
            { firstRow: 1, lastRow: 4, firstColumn: 2, lastColumn: 2, link },
            { firstRow: 1, lastRow: 4, firstColumn: 3, lastColumn: 4, link },
            { firstRow: 0, lastRow: 1_048_575, firstColumn: 5, lastColumn: 5, link },
        ];
        expect(tail_link_roots([{ hyperlinkRanges }], [{ sheetIndex: 0, row: 3 }, { sheetIndex: 0, row: 2 }]))
            .toEqual([{ sheetIndex: 0, row: 1, column: 2 }, { sheetIndex: 0, row: 4, column: 2 }]);
    });
});
