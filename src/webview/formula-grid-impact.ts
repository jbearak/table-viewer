import type { SheetMeta } from '../data-source/interface';
import type { FormulaSheetImpact, WorkbookCellAddress } from '../formula-dependencies';

/** Only formula owners are counted, enumerated and sent for calculation.
 * Grid membership also covers their outputs, in source coordinates. */
export interface GridFormulaImpact extends FormulaSheetImpact {
    readonly follower?: (row: number, column: number) => boolean;
}

const COLUMNS = 16_384;

// Worksheet order normally suffices. For out-of-order input, two stable
// passes over the 20-bit row number keep construction linear.
function in_row_order<T extends { firstRow: number }>(groups: T[]): T[] {
    if (groups.every((box, i) => i === 0 || groups[i - 1].firstRow <= box.firstRow)) return groups;
    for (const shift of [0, 10]) {
        const next = new Uint32Array(1025);
        const key = (box: T) => (box.firstRow >>> shift) & 1023;
        for (const box of groups) next[key(box) + 1]++;
        for (let i = 1; i < next.length; i++) next[i] += next[i - 1];
        const sorted = new Array<T>(groups.length);
        for (const box of groups) sorted[next[key(box)]++] = box;
        groups = sorted;
    }
    return groups;
}

/** Build only for the displayed worksheet, after the ordinary, layout
 * or all-formulas plan has picked its owners. Each rectangle contributes
 * row intervals to at most two nodes per level of the column tree.
 * Even an entire column costs one interval. */
export function grid_formula_impact(
    owners: FormulaSheetImpact,
    cache: SheetMeta['formulaCache'],
): GridFormulaImpact {
    if (!owners.size || !cache?.outputs.length) return owners;
    const groups = cache.outputs.filter(box => owners.has(box.firstRow, box.firstColumn));
    if (!groups.length) return owners;
    const nodes = new Map<number, number[]>();
    const add = (node: number, start: number, end: number) => {
        const rows = nodes.get(node);
        if (!rows) nodes.set(node, [start, end]);
        else if (start <= rows[rows.length - 1] + 1) rows[rows.length - 1] = Math.max(rows[rows.length - 1], end);
        else rows.push(start, end);
    };
    for (const box of in_row_order(groups)) {
        let left = COLUMNS + box.firstColumn, right = COLUMNS + box.lastColumn;
        while (left <= right) {
            if (left & 1) add(left++, box.firstRow, box.lastRow);
            if (!(right & 1)) add(right--, box.firstRow, box.lastRow);
            left >>= 1;
            right >>= 1;
        }
    }
    const covered = (row: number, column: number): boolean => {
        if (column < 0 || column >= COLUMNS) return false;
        for (let node = COLUMNS + column; node > 0; node >>= 1) {
            const rows = nodes.get(node);
            if (!rows) continue;
            let lo = 0, hi = rows.length / 2;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (rows[2 * mid + 1] < row) lo = mid + 1;
                else hi = mid;
            }
            if (rows[2 * lo] <= row) return true;
        }
        return false;
    };
    return {
        size: owners.size,
        cells: () => owners.cells(),
        keys: () => owners.keys(),
        has: (row, column) => owners.has(row, column) || covered(row, column),
        follower: (row, column) => !owners.has(row, column) && covered(row, column),
    };
}

/** Removing a contiguous tail can split a vertical hyperlink range.
 * A one-cell remnant can supply a display value to a formerly blank
 * cell. Like explicit link edits these are roots, never guessed values. */
export function tail_link_roots(
    sheets: readonly Pick<SheetMeta, 'hyperlinkRanges'>[],
    removed: readonly { sheetIndex: number; row: number }[],
): WorkbookCellAddress[] {
    const tails = new Map<number, { first: number; last: number }>();
    for (const { sheetIndex, row } of removed) {
        const tail = tails.get(sheetIndex);
        if (!tail) tails.set(sheetIndex, { first: row, last: row });
        else {
            tail.first = Math.min(tail.first, row);
            tail.last = Math.max(tail.last, row);
        }
    }
    const roots: WorkbookCellAddress[] = [];
    for (const [sheetIndex, { first, last }] of tails) {
        for (const range of sheets[sheetIndex]?.hyperlinkRanges ?? []) {
            const { firstRow, lastRow, firstColumn: column, lastColumn } = range;
            if (column !== lastColumn || firstRow > last || lastRow < first) continue;
            if (firstRow === first - 1) roots.push({ sheetIndex, row: firstRow, column });
            if (lastRow === last + 1) roots.push({ sheetIndex, row: lastRow, column });
        }
    }
    return roots;
}
