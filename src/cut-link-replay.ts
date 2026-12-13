/**
 * Where a session's cuts leave each hyperlink: one pure replay that the grid
 * and Save share, so the link a cell shows before Save is the link Save
 * writes there.
 *
 * A cut moves its cell's link the way Excel's cut-paste does. The moves are
 * replayed one gesture at a time, in gesture order, against the links as they
 * stand before the session's cuts:
 *
 * 1. Every source's link is read first, before anything in the gesture
 *    changes, so a block cut that overlaps itself reads each link once.
 * 2. Each source that is not also a destination loses its link, and every
 *    destination loses its own: a destination is replaced entirely.
 * 3. Each destination takes the link its source had, if any.
 *
 * A paste back onto its own cell is no move at all and is dropped first.
 *
 * The grid sees links as one per cell (`replay_cell_links`); Save sees the
 * worksheet's `<hyperlink>` elements, ranged ones included
 * (`replay_rectangle_links`). On single-cell links the two agree.
 */

/** One cell moved by a cut, in the coordinates the links are in. */
export interface CutLinkMove {
    /** The cut gesture: moves of one gesture share it, later gestures are greater. */
    readonly order?: number;
    readonly sourceRow: number;
    readonly sourceColumn: number;
    readonly destinationRow: number;
    readonly destinationColumn: number;
}

/** The moves as gestures in order, with paste-backs left out. */
export function cut_link_gestures<M extends CutLinkMove>(moves: readonly M[]): M[][] {
    const by_order = new Map<number, M[]>();
    for (const move of moves) {
        if (move.sourceRow === move.destinationRow && move.sourceColumn === move.destinationColumn) continue;
        const order = move.order ?? 0;
        const gesture = by_order.get(order);
        if (gesture === undefined) by_order.set(order, [move]);
        else gesture.push(move);
    }
    return [...by_order].sort(([left], [right]) => left - right).map(([, gesture]) => gesture);
}

function cell_key(row: number, column: number): string {
    return `${row}:${column}`;
}

/**
 * The link the moves leave at every cell they touch, keyed `row:col`.
 * Cells the moves never touch are absent: their link is `initial`'s.
 *
 * `initial` reads a cell's link before the session's cuts; `'unknown'` when it
 * can't be read. A move may carry the link its source showed when it was cut
 * (`link`), which then moves in place of the replayed one.
 */
export function replay_cell_links<L>(
    moves: readonly (CutLinkMove & { readonly link?: L | null | 'unknown' })[],
    initial: (row: number, column: number) => L | null | 'unknown',
): Map<string, L | null | 'unknown'> {
    const replayed = new Map<string, L | null | 'unknown'>();
    const read = (row: number, column: number): L | null | 'unknown' => {
        const key = cell_key(row, column);
        return replayed.has(key) ? replayed.get(key)! : initial(row, column);
    };
    for (const gesture of cut_link_gestures(moves)) {
        const moved = gesture.map((move) => (
            move.link !== undefined ? move.link : read(move.sourceRow, move.sourceColumn)
        ));
        for (const move of gesture) {
            replayed.set(cell_key(move.sourceRow, move.sourceColumn), null);
            replayed.set(cell_key(move.destinationRow, move.destinationColumn), null);
        }
        gesture.forEach((move, index) => {
            replayed.set(cell_key(move.destinationRow, move.destinationColumn), moved[index]);
        });
    }
    return replayed;
}

/** An inclusive block of cells, 0-based. */
export interface LinkRectangle {
    readonly firstRow: number;
    readonly lastRow: number;
    readonly firstColumn: number;
    readonly lastColumn: number;
}

export function covers(rect: LinkRectangle, row: number, column: number): boolean {
    return row >= rect.firstRow && row <= rect.lastRow
        && column >= rect.firstColumn && column <= rect.lastColumn;
}

/**
 * `rects` without one cell: a rectangle holding it becomes the rows above
 * and below it at full width, and the parts of its own row either side.
 */
export function subtract_cell(
    rects: readonly LinkRectangle[],
    row: number,
    column: number,
): LinkRectangle[] {
    const out: LinkRectangle[] = [];
    for (const rect of rects) {
        if (!covers(rect, row, column)) {
            out.push(rect);
            continue;
        }
        if (rect.firstRow < row) out.push({ ...rect, lastRow: row - 1 });
        if (rect.firstColumn < column) {
            out.push({ firstRow: row, lastRow: row, firstColumn: rect.firstColumn, lastColumn: column - 1 });
        }
        if (column < rect.lastColumn) {
            out.push({ firstRow: row, lastRow: row, firstColumn: column + 1, lastColumn: rect.lastColumn });
        }
        if (row < rect.lastRow) out.push({ ...rect, firstRow: row + 1 });
    }
    return out;
}

/** What removed tail rows (Undo of saved appended rows) leave of each
 * worksheet link, for Save and preview alike. A link on one cell of a
 * removed row goes with it. A link over more cells is left whole: the
 * saved row never owned it (its receipt records one-cell links only), so
 * it was there before the row was appended, and trimming it would punch a
 * permanent hole in, say, a whole-column link.
 * Coalesce adjacent rows once. A long tail is a single interval. */
export function split_link_rows(rows: readonly number[]): (area: LinkRectangle) => LinkRectangle[] {
    const runs: { first: number; last: number }[] = [];
    for (const row of [...new Set(rows)].sort((a, b) => a - b)) {
        const run = runs.at(-1);
        if (run && run.last + 1 === row) run.last = row;
        else runs.push({ first: row, last: row });
    }
    return area => {
        if (area.firstRow !== area.lastRow || area.firstColumn !== area.lastColumn) return [area];
        let lo = 0, hi = runs.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (runs[mid].last < area.firstRow) lo = mid + 1;
            else hi = mid;
        }
        if (lo === runs.length || runs[lo].first > area.lastRow) return [area];
        const rects: LinkRectangle[] = [];
        let firstRow = area.firstRow;
        for (; lo < runs.length && runs[lo].first <= area.lastRow; lo++) {
            if (runs[lo].first > firstRow) rects.push({ ...area, firstRow, lastRow: runs[lo].first - 1 });
            firstRow = runs[lo].last + 1;
        }
        if (firstRow <= area.lastRow) rects.push({ ...area, firstRow });
        return rects;
    };
}

/** One link after the replay. */
export interface ReplayedRectangleLink {
    /** The index of the input element whose link this is. */
    readonly origin: number;
    /** Where it now is, in reading order; empty once it covers nothing. */
    readonly rects: readonly LinkRectangle[];
    /** A copy a move placed on a destination cell, rather than the element itself. */
    readonly placed: boolean;
    /** The element's cells changed: always true for a placed copy. */
    readonly changed: boolean;
}

const COLUMN_BASE = 16_384;

function column_nodes(box: LinkRectangle, visit: (node: number) => void) {
    let left = COLUMN_BASE + box.firstColumn, right = COLUMN_BASE + box.lastColumn + 1;
    while (left < right) {
        if (left & 1) visit(left++);
        if (right & 1) visit(--right);
        left >>>= 1;
        right >>>= 1;
    }
}

/** Last worksheet range covering each cut source. The grid needs just
 * the highest index, even if thousands of links overlap. Keep a max heap
 * per column node and discard expired ranges when they reach the top. */
export function last_covering_ranges(
    ranges: readonly LinkRectangle[],
    cells: readonly { row: number; col: number }[],
): Map<string, number> {
    const result = new Map<string, number>();
    if (!ranges.length || !cells.length) return result;
    const starts = ranges.map((_, i) => i).sort((a, b) => ranges[a].firstRow - ranges[b].firstRow);
    const active = new Map<number, number[]>();
    let start = 0;
    for (const { row, col } of [...cells].sort((a, b) => a.row - b.row)) {
        while (start < starts.length && ranges[starts[start]].firstRow <= row) {
            const index = starts[start++];
            if (ranges[index].lastRow < row) continue;
            column_nodes(ranges[index], node => {
                const heap = active.get(node);
                if (!heap) {
                    active.set(node, [index]);
                    return;
                }
                let i = heap.length;
                while (i && heap[(i - 1) >> 1] < index) {
                    heap[i] = heap[(i - 1) >> 1];
                    i = (i - 1) >> 1;
                }
                heap[i] = index;
            });
        }
        if (col >= COLUMN_BASE) continue;
        let last = -1;
        for (let node = COLUMN_BASE + col; node > 0; node >>>= 1) {
            const heap = active.get(node);
            if (!heap) continue;
            while (heap.length && ranges[heap[0]].lastRow < row) {
                const tail = heap.pop()!;
                if (!heap.length) break;
                let i = 0;
                while (2 * i + 1 < heap.length) {
                    let child = 2 * i + 1;
                    if (heap[child + 1] > heap[child]) child++;
                    if (heap[child] <= tail) break;
                    heap[i] = heap[child];
                    i = child;
                }
                heap[i] = tail;
            }
            if (heap.length) last = Math.max(last, heap[0]);
        }
        if (last >= 0) result.set(cell_key(row, col), last);
    }
    return result;
}

/** Sweep in row order. Each active link occupies disjoint nodes of a
 * segment tree over Excel's columns. A point lookup walks just the 15
 * ancestors of its leaf, even in a gap between thousands of tall links.
 * `update` takes a link out of the lookups for a while and puts it back. */
function covering_ranges<T extends { box: LinkRectangle }>(entries: T[], stats?: { visits: number }) {
    const starts = entries.sort((a, b) => a.box.firstRow - b.box.firstRow);
    const ends = entries.slice().sort((a, b) => a.box.lastRow - b.box.lastRow);
    let start = 0, end = 0;
    const active = new Map<number, Set<T>>();
    const update = (range: T, add: boolean) => {
        const change = (node: number) => {
            const set = active.get(node);
            if (!add) set?.delete(range);
            else if (set) set.add(range);
            else active.set(node, new Set([range]));
        };
        column_nodes(range.box, change);
    };
    const query = function* (row: number, column: number): Generator<T> {
        while (start < starts.length && starts[start].box.firstRow <= row) {
            const range = starts[start++];
            if (range.box.lastRow >= row) update(range, true);
        }
        while (end < ends.length && ends[end].box.lastRow < row) update(ends[end++], false);
        for (let node = COLUMN_BASE + column; node > 0; node >>>= 1) {
            if (stats) stats.visits++;
            const set = active.get(node);
            if (set) yield* set;
        }
    };
    return { query, update };
}

/** A link set aside until the walk reaches a cell, in reading order. */
interface Resume<T> { row: number; column: number; range: T }

function resumes_before<T>(a: Resume<T>, b: Resume<T>): boolean {
    return a.row < b.row || (a.row === b.row && a.column < b.column);
}

function push_resume<T>(heap: Resume<T>[], item: Resume<T>) {
    let i = heap.length;
    heap.push(item);
    while (i > 0) {
        const parent = (i - 1) >> 1;
        if (!resumes_before(item, heap[parent])) break;
        heap[i] = heap[parent];
        i = parent;
    }
    heap[i] = item;
}

function pop_resume<T>(heap: Resume<T>[]): Resume<T> {
    const top = heap[0];
    const tail = heap.pop()!;
    if (heap.length) {
        let i = 0;
        while (2 * i + 1 < heap.length) {
            let child = 2 * i + 1;
            if (child + 1 < heap.length && resumes_before(heap[child + 1], heap[child])) child++;
            if (!resumes_before(heap[child], tail)) break;
            heap[i] = heap[child];
            i = child;
        }
        heap[i] = tail;
    }
    return top;
}

export class LinkReplayLimitError extends Error {}

/**
 * Replay the moves over a worksheet's link elements.
 *
 * Every input element comes back, in order, with the cells it still covers;
 * the copies the moves placed follow, each on one cell, in the order placed.
 * Where elements overlap, the last one covering a source is the one moved,
 * as the reader shows the last one.
 */
export function replay_rectangle_links(
    elements: readonly { readonly rects: readonly LinkRectangle[] }[],
    moves: readonly CutLinkMove[],
    check_count?: (count: number) => void,
    stats?: { visits: number },
): { readonly links: readonly ReplayedRectangleLink[]; readonly touched: boolean } {
    // An original loses every cell touched by any gesture, exactly once.
    // Later gestures can only put single-cell copies back. Visit those holes
    // in reading order so no finished fragment ever needs another lookup.
    const gestures = cut_link_gestures(moves);
    const cells = new Map<string, { row: number; column: number; last: CutLinkMove[] }>();
    for (const gesture of gestures) for (const m of gesture) {
        cells.set(cell_key(m.sourceRow, m.sourceColumn), { row: m.sourceRow, column: m.sourceColumn, last: gesture });
        cells.set(cell_key(m.destinationRow, m.destinationColumn), { row: m.destinationRow, column: m.destinationColumn, last: gesture });
    }
    interface Range {
        box: LinkRectangle;
        order: number;
        rects: LinkRectangle[];
        row: number;
        column: number;
    }
    const ranges = elements.map(({ rects }, order) => rects.map((box): Range => ({
        box, order, rects: [], row: box.firstRow, column: box.firstColumn,
    })));
    const entries = ranges.flat();
    const covering = entries.length && cells.size ? covering_ranges(entries.slice(), stats) : undefined;
    let count = 0;
    const emit = (range: Range, rect: LinkRectangle) => {
        check_count?.(++count);
        range.rects.push(rect);
    };
    // Finish the row of the previous hole, then all intact rows up to
    // (but excluding) the next hole. Never expand an untouched run.
    const advance = (range: Range, row: number) => {
        const { box, column } = range;
        if (range.row === row) return;
        if (column !== box.firstColumn) {
            if (column <= box.lastColumn) {
                emit(range, { ...box, firstRow: range.row, lastRow: range.row, firstColumn: column });
            }
            range.row++;
        }
        if (range.row < row) emit(range, { ...box, firstRow: range.row, lastRow: row - 1 });
        range.row = row;
        range.column = box.firstColumn;
    };
    const holes = [...cells.values()].sort((a, b) => a.row - b.row || a.column - b.column);
    // A link is visited once per run of adjacent holes along a row, and a
    // run that empties the link's whole row skips every row below whose
    // holes still cover the link's columns: thousands of stacked links over
    // a block cut cost one visit each, not one per cell.
    const run_end = new Int32Array(holes.length);
    for (let i = holes.length - 1; i >= 0; i--) {
        const { row, column } = holes[i];
        const next = holes[i + 1];
        run_end[i] = next?.row === row && next.column === column + 1 ? run_end[i + 1] : column;
    }
    // The last row of the unbroken column of holes running down from each hole.
    const down = new Int32Array(holes.length);
    for (let first = holes.length, after = holes.length; first > 0;) {
        const row = holes[first - 1].row;
        let start = first - 1;
        while (start > 0 && holes[start - 1].row === row) start--;
        const below = first < holes.length && holes[first].row === row + 1;
        for (let k = start, j = first; k < first; k++) {
            const column = holes[k].column;
            if (below) while (j < after && holes[j].column < column) j++;
            down[k] = below && j < after && holes[j].column === column ? down[j] : row;
        }
        after = first;
        first = start;
    }
    // Minimum of `down` over adjacent holes, for links wider than a column.
    let tree: Int32Array | undefined;
    let leaves = 1;
    const lowest_down = (from: number, to: number): number => {
        if (from === to) return down[from];
        if (tree === undefined) {
            while (leaves < holes.length) leaves *= 2;
            tree = new Int32Array(2 * leaves).fill(0x7fffffff);
            tree.set(down, leaves);
            for (let node = leaves - 1; node > 0; node--) tree[node] = Math.min(tree[2 * node], tree[2 * node + 1]);
        }
        let low = 0x7fffffff;
        for (let left = from + leaves, right = to + leaves + 1; left < right; left >>>= 1, right >>>= 1) {
            if (left & 1) low = Math.min(low, tree[left++]);
            if (right & 1) low = Math.min(low, tree[--right]);
        }
        return low;
    };
    const resumes: Resume<Range>[] = [];
    if (covering) for (let i = 0; i < holes.length; i++) {
        const { row, column } = holes[i];
        while (resumes.length && !resumes_before({ row, column, range: resumes[0].range }, resumes[0])) {
            const { range } = pop_resume(resumes);
            if (range.box.lastRow >= row) covering.update(range, true);
        }
        for (const range of covering.query(row, column)) {
            if (stats) stats.visits++;
            advance(range, row);
            if (range.column < column) {
                emit(range, { firstRow: row, lastRow: row, firstColumn: range.column, lastColumn: column - 1 });
            }
            const { box } = range;
            const end = Math.min(run_end[i], box.lastColumn);
            range.column = end + 1;
            // Set the link aside only when that skips holes it covers.
            if (end < box.lastColumn) {
                if (end > column) {
                    covering.update(range, false);
                    push_resume(resumes, { row, column: end + 1, range });
                }
                continue;
            }
            if (column === box.firstColumn) range.row = Math.min(lowest_down(i, i + end - column), box.lastRow);
            if (range.row === row && end === column) continue;
            covering.update(range, false);
            if (range.row < box.lastRow) push_resume(resumes, { row: range.row + 1, column: -1, range });
        }
    }
    const live = new Map<string, number>();
    if (covering) {
        for (const [key, index] of last_covering_ranges(entries.map(({ box }) => box),
            holes.map(({ row, column }) => ({ row, col: column })))) {
            live.set(key, entries[index].order);
        }
    }
    const links: ReplayedRectangleLink[] = ranges.map((parts, origin) => {
        let changed = false;
        for (const range of parts) {
            if (range.column === range.box.firstColumn) emit(range, range.box);
            else {
                changed = true;
                advance(range, range.box.lastRow + 1);
            }
        }
        return { origin, placed: false, changed, rects: parts.flatMap(part => part.rects) };
    });

    // Intermediate copies only supply later reads. Emit (and count)
    // a destination at its last gesture, in placement order.
    for (const gesture of gestures) {
        const moved = gesture.map(m => live.get(cell_key(m.sourceRow, m.sourceColumn)));
        for (const m of gesture) {
            live.delete(cell_key(m.sourceRow, m.sourceColumn));
            live.delete(cell_key(m.destinationRow, m.destinationColumn));
        }
        gesture.forEach(({ destinationRow: row, destinationColumn: column }, i) => {
            const origin = moved[i];
            if (origin === undefined) return;
            const key = cell_key(row, column);
            live.set(key, origin);
            if (cells.get(key)!.last !== gesture) return;
            check_count?.(++count);
            links.push({ origin, placed: true, changed: true,
                rects: [{ firstRow: row, lastRow: row, firstColumn: column, lastColumn: column }] });
        });
    }
    return { links, touched: links.some(link => link.changed) };
}
