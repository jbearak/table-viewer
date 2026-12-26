import { LinkReplayLimitError, replay_rectangle_links, split_link_rows } from '../cut-link-replay';
import { MAX_SHEET_HYPERLINKS } from '../spreadsheet-safety';
import type { A1FormulaReference, XlsxFormulaCellMove } from '../xlsx-formula';
import type { SheetMeta } from '../data-source/interface';
import type { FormulaSheetImpact, WorkbookCellAddress } from '../formula-dependencies';

/** Only formula owners are counted, enumerated and sent for calculation.
 * Grid membership also covers their outputs, in source coordinates. */
export interface GridFormulaImpact extends FormulaSheetImpact {
    readonly follower?: (row: number, column: number) => boolean;
    /** The rectangles of those outputs, owners included. */
    readonly outputs?: readonly A1FormulaReference[];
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
    const groups = cache.outputs.filter(box => !box.unowned && owners.has(box.firstRow, box.firstColumn));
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
        outputs: groups,
    };
}

/** A cut or row removal may leave a single link whose display becomes
 * the value of a blank cell. Replay the same rectangles Save will write. */
export function tail_link_roots(
    sheets: readonly Pick<SheetMeta, 'hyperlinkRanges'>[],
    removed: readonly { sheetIndex: number; row: number }[],
    moves: readonly XlsxFormulaCellMove[] = [],
): WorkbookCellAddress[] {
    const by_sheet = new Map<number, { rows: number[]; cuts: XlsxFormulaCellMove[] }>();
    const changes = (sheetIndex: number) => {
        let sheet = by_sheet.get(sheetIndex);
        if (!sheet) {
            sheet = { rows: [], cuts: [] };
            by_sheet.set(sheetIndex, sheet);
        }
        return sheet;
    };
    for (const { sheetIndex, row } of removed) changes(sheetIndex).rows.push(row);
    for (const move of moves) changes(move.sheetIndex).cuts.push(move);
    const roots: WorkbookCellAddress[] = [];
    for (const [sheetIndex, { rows, cuts }] of by_sheet) {
        const ranges = sheets[sheetIndex]?.hyperlinkRanges;
        if (!ranges?.length) continue;
        const split = split_link_rows(rows);
        const starting = ranges.map(area => ({ rects: split(area) }));
        let links;
        try {
            ({ links } = replay_rectangle_links(starting, cuts, count => {
                if (count > MAX_SHEET_HYPERLINKS) throw new LinkReplayLimitError();
            }));
        } catch (error) {
            // This sheet's link remnants are left out. Other sheets and
            // the ordinary edit roots still recalculate.
            if (error instanceof LinkReplayLimitError) continue;
            throw error;
        }
        for (const { origin, changed, rects } of links) {
            if (!changed && starting[origin].rects[0] === ranges[origin]) continue;
            for (const rect of rects) {
                if (rect.firstRow === rect.lastRow && rect.firstColumn === rect.lastColumn) {
                    roots.push({ sheetIndex, row: rect.firstRow, column: rect.firstColumn });
                }
            }
        }
    }
    return roots;
}
