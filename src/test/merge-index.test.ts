import { describe, it, expect } from 'vitest';
import { MergeIndex } from '../webview/merge-index';
import type { MergeRange } from '../types';

// Mirrors merged.xlsx: a horizontal merge across row 0 cols 0-2 ("Merged
// Header") and a vertical merge down col 0 rows 2-3 ("Tall"), plus a synthetic
// 2D merge so the mixed rows×cols case is covered.
const merges: MergeRange[] = [
    { startRow: 0, startCol: 0, endRow: 0, endCol: 2 }, // horizontal
    { startRow: 2, startCol: 0, endRow: 3, endCol: 0 }, // vertical
    { startRow: 5, startCol: 1, endRow: 6, endCol: 2 }, // 2D
];

describe('MergeIndex', () => {
    it('is_anchor returns the entry at a merge top-left, null elsewhere', () => {
        const idx = new MergeIndex(merges);
        const h = idx.is_anchor(0, 0);
        expect(h).not.toBeNull();
        expect(h!.endCol).toBe(2);
        expect(h!.endRow).toBe(0);

        // A covered cell is not an anchor.
        expect(idx.is_anchor(0, 1)).toBeNull();
        // A plain cell is not an anchor.
        expect(idx.is_anchor(1, 1)).toBeNull();
    });

    it('is_anchor carries the bounds of vertical and 2D merges', () => {
        const idx = new MergeIndex(merges);
        const v = idx.is_anchor(2, 0)!;
        expect(v.endRow).toBe(3);
        expect(v.endCol).toBe(0);

        const d = idx.is_anchor(5, 1)!;
        expect(d.endRow).toBe(6);
        expect(d.endCol).toBe(2);
    });

    it('is_covered is true for interior cells, false for anchors and plain cells', () => {
        const idx = new MergeIndex(merges);
        expect(idx.is_covered(0, 1)).toBe(true); // covered by horizontal anchor
        expect(idx.is_covered(0, 2)).toBe(true);
        expect(idx.is_covered(3, 0)).toBe(true); // covered by vertical anchor
        expect(idx.is_covered(6, 2)).toBe(true); // covered by 2D anchor

        expect(idx.is_covered(0, 0)).toBe(false); // anchor itself
        expect(idx.is_covered(2, 0)).toBe(false); // anchor itself
        expect(idx.is_covered(1, 1)).toBe(false); // plain cell
    });

    it('handles an empty merge list', () => {
        const idx = new MergeIndex([]);
        expect(idx.is_anchor(0, 0)).toBeNull();
        expect(idx.is_covered(0, 0)).toBe(false);
    });
});

describe('MergeIndex over large ranges', () => {
    it('answers lookups in a sheet-sized merge without expanding it', () => {
        const idx = new MergeIndex([{ startRow: 0, startCol: 0, endRow: 999_999, endCol: 255 }]);
        expect(idx.is_anchor(0, 0)?.endRow).toBe(999_999);
        expect(idx.is_covered(999_999, 255)).toBe(true);
        expect(idx.is_covered(0, 0)).toBe(false);
        expect(idx.entry_at(500_000, 17)?.startRow).toBe(0);
        expect(idx.entry_at(1_000_000, 0)).toBeNull();
        expect(idx.entry_at(0, 256)).toBeNull();
    });

    it('finds each of many merges stacked down the rows and across the columns', () => {
        const merges: MergeRange[] = [];
        for (let r = 0; r < 1000; r += 1) {
            for (let c = 0; c < 10; c += 1) {
                merges.push({ startRow: r * 3, startCol: c * 2, endRow: r * 3 + 1, endCol: c * 2 + 1 });
            }
        }
        // A tall merge listed first must not hide the later, shorter ones.
        merges.unshift({ startRow: 0, startCol: 30, endRow: 2999, endCol: 30 });
        const idx = new MergeIndex(merges);
        for (let r = 0; r < 3000; r += 1) {
            for (let c = 0; c < 32; c += 1) {
                const expected = c === 30
                    ? merges[0]
                    : c < 20 && r % 3 !== 2
                        ? merges[1 + Math.floor(r / 3) * 10 + Math.floor(c / 2)]
                        : null;
                expect(idx.entry_at(r, c)).toEqual(expected);
            }
        }
    });

    it('lets the last listed of overlapping merges win, as before', () => {
        const idx = new MergeIndex([
            { startRow: 0, startCol: 0, endRow: 3, endCol: 3 },
            { startRow: 2, startCol: 2, endRow: 5, endCol: 5 },
        ]);
        expect(idx.entry_at(3, 3)?.endRow).toBe(5);
        expect(idx.entry_at(1, 1)?.endRow).toBe(3);
        expect(idx.is_anchor(2, 2)?.endRow).toBe(5);
        expect(idx.is_covered(2, 2)).toBe(false);
    });
    it('row_lookup agrees with is_covered, overlapping merges included', () => {
        const overlapping: MergeRange[] = [...merges, { startRow: 5, startCol: 0, endRow: 6, endCol: 1 }];
        for (const list of [merges, overlapping]) {
            const idx = new MergeIndex(list);
            for (let row = 0; row < 8; row++) {
                const covered = idx.row_lookup(row);
                for (let col = 0; col < 4; col++) expect(covered(col)).toBe(idx.is_covered(row, col));
            }
        }
    });
});
