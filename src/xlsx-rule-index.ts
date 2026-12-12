import type { RuleCellRange as Box } from './formula-rule-split';
import type { RuleMoves } from './xlsx-rule-move';

export function bounds(boxes: readonly Box[]): Box {
    let firstRow = Infinity, firstColumn = Infinity, lastRow = -1, lastColumn = -1;
    for (const b of boxes) {
        firstRow = Math.min(firstRow, b.firstRow);
        firstColumn = Math.min(firstColumn, b.firstColumn);
        lastRow = Math.max(lastRow, b.lastRow);
        lastColumn = Math.max(lastColumn, b.lastColumn);
    }
    return { firstRow, firstColumn, lastRow, lastColumn };
}

export function intersection(a: Box, b: Box): Box | undefined {
    const firstRow = Math.max(a.firstRow, b.firstRow), lastRow = Math.min(a.lastRow, b.lastRow);
    const firstColumn = Math.max(a.firstColumn, b.firstColumn), lastColumn = Math.min(a.lastColumn, b.lastColumn);
    if (firstRow <= lastRow && firstColumn <= lastColumn) return { firstRow, lastRow, firstColumn, lastColumn };
}

/** Group nearby rectangles, keeping repeated visits to a cell in time order.
 * A query can tighten its upper bound as it finds earlier matching cuts. */
export class AreaIndex<T extends { box: Box; order: number; extent?: Box }> {
    readonly box: Box;
    // A sparse cut has several indexed rectangles but a single enclosing
    // extent. A range may span more than one rectangle of that cut.
    private readonly extent: Box;
    readonly first: number;
    readonly last: number;
    private readonly entry?: T;
    private readonly children?: AreaIndex<T>[];

    constructor(entries: T[]) {
        if (!entries.length) throw new Error('Expected a non-empty area index');
        if (entries.length === 1) {
            this.entry = entries[0];
            this.box = this.entry.box;
            this.extent = this.entry.extent ?? this.box;
            this.first = this.last = this.entry.order;
            return;
        }
        this.box = bounds(entries.map(e => e.box));
        const rows = this.box.lastRow - this.box.firstRow >= this.box.lastColumn - this.box.firstColumn;
        const center = (b: Box) => rows ? b.firstRow + b.lastRow : b.firstColumn + b.lastColumn;
        entries.sort((a, b) => center(a.box) - center(b.box)
            || a.box.firstColumn - b.box.firstColumn || a.box.firstRow - b.box.firstRow || a.order - b.order);
        // Avoid splitting a run of identical rectangles between spatial
        // subtrees. Within a single run the median splits by time instead.
        let mid = entries.length >>> 1;
        const same = (b: Box) => {
            const a = entries[mid].box;
            return a.firstRow === b.firstRow && a.lastRow === b.lastRow
                && a.firstColumn === b.firstColumn && a.lastColumn === b.lastColumn;
        };
        let lo = mid, hi = mid + 1;
        while (lo && same(entries[lo - 1].box)) lo--;
        while (hi < entries.length && same(entries[hi].box)) hi++;
        if (lo || hi < entries.length) mid = lo >= entries.length - hi ? lo : hi;
        const left = new AreaIndex(entries.slice(0, mid)), right = new AreaIndex(entries.slice(mid));
        this.extent = left.extent === left.box && right.extent === right.box
            ? this.box : bounds([left.extent, right.extent]);
        this.children = left.first <= right.first ? [left, right] : [right, left];
        this.first = Math.min(left.first, right.first);
        this.last = Math.max(left.last, right.last);
    }

    /** Whether a rectangle touches any entry, without materializing the matches. */
    intersects(box: Box, consume: (units: number) => void): boolean {
        consume(1);
        if (box.firstRow > this.box.lastRow || box.lastRow < this.box.firstRow
            || box.firstColumn > this.box.lastColumn || box.lastColumn < this.box.firstColumn) return false;
        return this.entry !== undefined || this.children!.some(child => child.intersects(box, consume));
    }

    *query(
        moves: RuleMoves, matches: (box: Box, extent: Box) => boolean, after = -Infinity, through = () => Infinity,
    ): Generator<T> {
        moves.charge();
        if (this.last <= after || this.first > through() || !matches(this.box, this.extent)) return;
        if (this.entry) yield this.entry;
        else for (const child of this.children!) yield* child.query(moves, matches, after, through);
    }
}
