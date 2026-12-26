/**
 * What Find tells the host about the grid (see FindCellsRequest in types.ts):
 * where it shows source rows, and which cells may paint a text the host does
 * not have. Pure, so both are tested without React or a grid.
 */

import type { FindCandidate, FindDirection, FindPosition } from './find-model';
import type { PendingRowProjection } from './pending-row-projection';

export interface FindRowRuns {
    /** Ascending `[gridRow, sourceDisplayRow, count]`. */
    readonly packed: readonly number[];
    /** The other grid rows, which only the window holds, ascending. */
    readonly own_rows: readonly number[];
}

export function find_row_runs(
    projection: Pick<PendingRowProjection, 'source_row_runs' | 'row_at' | 'rowCount' | 'deletedBandStart'>,
): FindRowRuns {
    const packed: number[] = [];
    const own_rows: number[] = [];
    for (const run of projection.source_row_runs(0, projection.deletedBandStart - 1)) {
        if (run.kind !== 'row') {
            packed.push(run.displayStart, run.sourceDisplayStart, run.count);
            continue;
        }
        const row = projection.row_at(run.displayRow);
        if (row?.kind === 'source') packed.push(run.displayRow, row.sourceDisplayRow, 1);
        else own_rows.push(run.displayRow);
    }
    for (let row = projection.deletedBandStart; row < projection.rowCount; row += 1) own_rows.push(row);
    return { packed, own_rows };
}

/** The entries of ascending `rows` from `from` to `to`, whichever is lower, in that order. */
export function* rows_between(rows: readonly number[], from: number, to: number): Generator<number> {
    const direction = from <= to ? 1 : -1;
    const [low, high] = direction === 1 ? [from, to] : [to, from];
    let first = 0;
    let past = rows.length;
    while (first < past) {
        const middle = (first + past) >>> 1;
        if (rows[middle] < low) first = middle + 1;
        else past = middle;
    }
    let last = first;
    while (last < rows.length && rows[last] <= high) last += 1;
    for (let i = 0; i < last - first; i += 1) yield rows[direction === 1 ? first + i : last - 1 - i];
}

/**
 * Collects the cells of source rows whose painted text can differ from the
 * file's. Naming one that does not costs a little time, and leaving one out
 * hides its text from Find, so a caller in doubt names it.
 */
export class ChangedFindCells {
    private readonly display_columns = new Map<number, number>();
    /** Per grid column, `[first, last]` source rows in the order they were named. */
    private readonly runs = new Map<number, [number, number][]>();

    constructor(visible_source_columns: readonly (number | undefined)[]) {
        visible_source_columns.forEach((source_column, display_column) => {
            if (source_column !== undefined) this.display_columns.set(source_column, display_column);
        });
    }

    /** By source column; one the grid does not show is left out. */
    add(source_row: number, source_column: number, last_source_row = source_row): void {
        const display_column = this.display_columns.get(source_column);
        if (display_column !== undefined) this.add_displayed(display_column, source_row, last_source_row);
    }

    /** By `row:column` keys in source coordinates. */
    add_keys(keys: Iterable<string>): void {
        for (const key of keys) {
            const colon = key.indexOf(':');
            this.add(Number(key.slice(0, colon)), Number(key.slice(colon + 1)));
        }
    }

    add_displayed(display_column: number, source_row: number, last_source_row = source_row): void {
        const runs = this.runs.get(display_column);
        if (runs === undefined) {
            this.runs.set(display_column, [[source_row, last_source_row]]);
            return;
        }
        const last = runs[runs.length - 1];
        if (source_row === last[1] + 1) last[1] = last_source_row;
        else runs.push([source_row, last_source_row]);
    }

    /** `[gridColumn, firstSourceRow, lastSourceRow]`, in any order. */
    packed(): number[] {
        const packed: number[] = [];
        for (const [column, runs] of this.runs) {
            for (const [first, last] of runs) packed.push(column, first, last);
        }
        return packed;
    }
}

/**
 * The cells to look at from `from` to `reached`, in walking order: those the
 * host found, and every cell of the window's own rows between them.
 */
export function* candidates_between(input: {
    readonly from: FindPosition;
    readonly reached: FindPosition;
    readonly direction: FindDirection;
    readonly column_count: number;
    readonly found: readonly FindCandidate[];
    readonly own_rows: readonly number[];
    readonly own_text: (position: FindPosition) => string;
}): Generator<FindCandidate> {
    const { from, reached, direction, column_count, found } = input;
    const [first_column, last_column] = direction === 1 ? [0, column_count - 1] : [column_count - 1, 0];
    let next = 0;
    for (const row of rows_between(input.own_rows, from.row, reached.row)) {
        while (next < found.length && (row - found[next].position.row) * direction > 0) yield found[next++];
        const last = row === reached.row ? reached.column : last_column;
        for (
            let column = row === from.row ? from.column : first_column;
            (last - column) * direction >= 0;
            column += direction
        ) {
            const position = { row, column };
            yield { position, text: () => input.own_text(position) };
        }
    }
    while (next < found.length) yield found[next++];
}
