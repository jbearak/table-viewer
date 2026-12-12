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

/** Split worksheet links at the same removed rows for Save and preview.
 * Coalesce adjacent rows once. A long tail is a single interval. */
export function split_link_rows(rows: readonly number[]): (area: LinkRectangle) => LinkRectangle[] {
    const runs: { first: number; last: number }[] = [];
    for (const row of [...new Set(rows)].sort((a, b) => a - b)) {
        const run = runs.at(-1);
        if (run && run.last + 1 === row) run.last = row;
        else runs.push({ first: row, last: row });
    }
    return area => {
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
): { readonly links: readonly ReplayedRectangleLink[]; readonly touched: boolean } {
    interface Live {
        readonly origin: number;
        readonly placed: boolean;
        readonly sequence: number;
        rects: LinkRectangle[];
        changed: boolean;
    }
    const live: Live[] = elements.map((element, origin) => ({
        origin,
        placed: false,
        sequence: origin,
        rects: [...element.rects],
        changed: false,
    }));
    // Most links cover one cell, so those are found by key; the few that
    // cover more are searched.
    const single = new Map<string, Live[]>();
    const ranged: Live[] = [];
    const index = (link: Live): void => {
        const rect = link.rects[0];
        if (link.rects.length === 1 && rect.firstRow === rect.lastRow && rect.firstColumn === rect.lastColumn) {
            const key = cell_key(rect.firstRow, rect.firstColumn);
            const at = single.get(key);
            if (at === undefined) single.set(key, [link]);
            else at.push(link);
        } else if (link.rects.length > 0) {
            ranged.push(link);
        }
    };
    live.forEach(index);
    const covering = (row: number, column: number): Live[] => [
        ...(single.get(cell_key(row, column)) ?? []).filter((link) => link.rects.length > 0),
        ...ranged.filter((link) => link.rects.some((rect) => covers(rect, row, column))),
    ];
    let touched = false;
    let sequence = live.length;
    for (const gesture of cut_link_gestures(moves)) {
        const moved = gesture.map((move) => covering(move.sourceRow, move.sourceColumn)
            .reduce<Live | undefined>((last, link) => (
                last === undefined || link.sequence > last.sequence ? link : last
            ), undefined));
        const cleared = new Map<string, { row: number; column: number }>();
        for (const move of gesture) {
            cleared.set(cell_key(move.sourceRow, move.sourceColumn), { row: move.sourceRow, column: move.sourceColumn });
            cleared.set(
                cell_key(move.destinationRow, move.destinationColumn),
                { row: move.destinationRow, column: move.destinationColumn },
            );
        }
        for (const { row, column } of cleared.values()) {
            for (const link of covering(row, column)) {
                link.rects = subtract_cell(link.rects, row, column);
                link.changed = true;
                touched = true;
            }
        }
        gesture.forEach((move, position) => {
            const source = moved[position];
            if (source === undefined) return;
            const copy: Live = {
                origin: source.origin,
                placed: true,
                sequence: sequence++,
                rects: [{
                    firstRow: move.destinationRow,
                    lastRow: move.destinationRow,
                    firstColumn: move.destinationColumn,
                    lastColumn: move.destinationColumn,
                }],
                changed: true,
            };
            live.push(copy);
            index(copy);
            touched = true;
        });
    }
    return {
        links: live.filter((link) => !link.placed || link.rects.length > 0).map((link) => ({
            origin: link.origin,
            rects: link.rects,
            placed: link.placed,
            changed: link.changed,
        })),
        touched,
    };
}
