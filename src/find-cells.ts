/**
 * The host's half of Find: which cells the window needs to look at.
 *
 * The window decides what matches, because only it knows what a cell paints
 * (unsaved edits, recalculated formulas). The host has the rows, so it leaves
 * out every cell whose stored text does not match, and hands over the rest in
 * walking order: the cells the window named as changed, whatever they hold,
 * and the first other cell that matches, where it stops. See
 * docs/superpowers/specs/2026-11-12-find-in-cells-design.md.
 */

import {
    read_source_row_indices,
    read_source_rows_indexed,
    type DataSource,
    type RenderedCell,
    type SheetMeta,
} from './data-source/interface';
import {
    GRID_PAGE_ROWS,
    MAX_ROW_TEXT_BYTES,
    rendered_cell_weight,
    rows_with_own_text,
    TextUnitMemo,
} from './data-source/row-text-weight';
import { is_source_file_changed, SourceFileChangedError } from './data-source/source-file';
import type { TextScreen } from './data-source/text-screen';
import { persisted_displayed_text } from './displayed-cell-text';
import { transformed_window } from './table-transform';
import type { FindCellsAnswer, FindCellsRequest, FoundCell } from './types';
import { find_matcher, type FindDirection } from './webview/find-model';

/** The longest the scan runs before it lets other host work in. */
const SLICE_MS = 8;
/** One read and its tests are sized to take about this long, so a slice ends on time. */
const READ_MS = 4;
const MAX_READ_ROWS = 2_048;
const LEAST_READ_CELLS = 8_192;
/** Rows read together from a source that decodes its file on demand, as it decodes them. */
const ON_DEMAND_READ_ROWS = 256;
/**
 * How much of a sorted sheet of such a source is read in the sorted order
 * before the rest is read in the file's. A row read by itself took as long as
 * about 64 read in a row (a Parquet file of 500,000 rows), so half the time of
 * reading the whole file is spent looking for a near match first.
 */
const SORTED_ORDER_SHARE = 1 / 128;
/** Rows of it read together then: each costs a read of its own, about 0.5 ms. */
const SCATTERED_READ_ROWS = 16;
/**
 * In the file's order, where a view shows one row in this many or fewer, only
 * those rows are read. Of heavy rows, only those shown are always read.
 */
const SPARSE_ROWS = 8;
/** An answer is posted once it holds this much; the window asks for the rest. */
const MAX_FOUND_CELLS = 4_096;
const MAX_FOUND_BYTES = 4 * 1024 * 1024;
/** Or once it has held a changed cell, or a search `inParts`, this long: the window may have the match. */
const HELD_MS = 50;

type Position = FindCellsAnswer['reached'];

/**
 * Walk one span of a sheet's displayed cells. Undefined once cancelled; throws
 * `SourceFileChangedError` when the file changed under the source. The request
 * has passed `find_cells_request_valid`.
 */
export async function find_cells(
    source: DataSource,
    /** The installed sort and filter: the source's row at each display row. */
    indices: Uint32Array | undefined,
    request: FindCellsRequest,
    is_cancelled: () => boolean,
): Promise<FindCellsAnswer | undefined> {
    try {
        return await new CellSearch(source, indices, request, is_cancelled).run();
    } catch (error) {
        if (error instanceof SearchCancelled) return undefined;
        throw error;
    }
}

class SearchCancelled extends Error {}

/** Each source's last text screen: a search answered in parts tests no block again for the next. */
const last_screens = new WeakMap<DataSource, { readonly search: string; readonly screen: TextScreen | undefined }>();

function screen_of(source: DataSource, { sheetIndex, query, locale }: FindCellsRequest): TextScreen | undefined {
    const search = JSON.stringify([sheetIndex, query, locale]);
    let last = last_screens.get(source);
    if (last?.search !== search) {
        last = { search, screen: source.screen_text?.(sheetIndex, query, locale) };
        last_screens.set(source, last);
    }
    return last.screen;
}

class CellSearch {
    private readonly sheet: SheetMeta;
    private readonly on_demand: boolean;
    private readonly on_demand_rows: number;
    private readonly matches: (text: string) => boolean;
    private readonly changed: ChangedCells;
    private readonly screen: TextScreen | undefined;
    private readonly rows: RowReader;
    private readonly memo = new TextUnitMemo();
    private readonly cells: FoundCell[] = [];
    private bytes = 0;
    private skipped = false;
    /** When the first cell of the answer was found, or `inParts` the search began. */
    private held_since = 0;
    private slice_began = performance.now();

    constructor(
        private readonly source: DataSource,
        private readonly indices: Uint32Array | undefined,
        private readonly request: FindCellsRequest,
        private readonly is_cancelled: () => boolean,
    ) {
        this.sheet = source.meta().sheets[request.sheetIndex];
        this.on_demand = this.sheet.readsFileOnDemand === true;
        // Heavy rows, which the grid pages by fewer, are read by as few here.
        this.on_demand_rows = request.pageRows < GRID_PAGE_ROWS ? request.pageRows : ON_DEMAND_READ_ROWS;
        this.matches = find_matcher(request.query, request.locale)!;
        this.changed = new ChangedCells(request.changed);
        this.screen = screen_of(source, request);
        this.rows = new RowReader(source, indices, request);
    }

    async run(): Promise<FindCellsAnswer> {
        const { direction, from, to, pageRows } = this.request;
        this.held_since = performance.now();
        const { on_demand } = this;
        const max_read_rows = on_demand ? this.on_demand_rows : MAX_READ_ROWS;
        // A grid page or less, and no fewer rows later on: a read that is slow
        // however few rows it is for (a disk's) must not be split into more of them.
        const least_read_rows = Math.max(1, Math.min(
            on_demand && this.indices !== undefined ? Math.min(SCATTERED_READ_ROWS, max_read_rows) : pageRows,
            Math.floor(LEAST_READ_CELLS / this.sheet.columnCount),
        ));
        let read_rows = least_read_rows;
        // The host answers a changed cell in the order it is shown, so a sheet
        // with one is read in that order. These sources are read-only.
        const shown_rows = Math.abs(to.row - from.row) + 1;
        let left_in_shown_order = !on_demand || this.indices === undefined || this.request.changed.length > 0
            ? Infinity
            : is_ascending(this.indices) ? 0
                : Math.ceil(Math.min(this.sheet.rowCount, shown_rows * SPARSE_ROWS) * SORTED_ORDER_SHARE);
        this.assert_file_unchanged();
        for (const run of runs_between(this.request.rowRuns, from.row, to.row, direction)) {
            // The run's last display row in walking order, and the next one.
            const end = direction === 1 ? run.display + run.count - 1 : run.display;
            let display = direction === 1 ? run.display : run.display + run.count - 1;
            while ((end - display) * direction >= 0) {
                if (left_in_shown_order <= 0) {
                    left_in_shown_order = Infinity;
                    const found = await this.in_file_order(run.grid + display - run.display);
                    if (found !== undefined) return found;
                }
                const picked: number[] = [];
                display = this.pick_rows(display, end, read_rows, picked);
                if (picked.length > 0) {
                    const began = performance.now();
                    const reached = this.test_rows(run, picked);
                    if (reached !== undefined) return this.answer(reached);
                    const took = performance.now() - began;
                    if (took > READ_MS) read_rows = Math.max(least_read_rows, read_rows >> 1);
                    else if (took < READ_MS / 2) read_rows = Math.min(max_read_rows, read_rows * 2);
                    left_in_shown_order -= picked.length;
                }
                const holds = this.cells.length > 0 || this.request.inParts === true;
                if (holds && performance.now() - this.held_since > HELD_MS) {
                    // A text block passed by can go on past the end of the run.
                    const last = direction === 1 ? Math.min(display - 1, end) : Math.max(display + 1, end);
                    const row = run.grid + last - run.display;
                    return this.answer({ row, column: this.columns_of(row)[1] });
                }
                await this.pause();
            }
        }
        return this.answer(to);
    }

    /**
     * The next display rows to read, from `display` on, into `picked`: up to
     * `limit`, leaving out those whose text cannot match, or none when the
     * slice ends first. Returns the display row to go on from.
     */
    private pick_rows(
        display: number,
        end: number,
        limit: number,
        picked: number[],
    ): number {
        const { direction } = this.request;
        const decoded_with = (row: number) => Math.floor(row / ON_DEMAND_READ_ROWS);
        for (let tested = 1; (end - display) * direction >= 0 && picked.length < limit; tested += 1) {
            if (this.on_demand && picked.length > 0 && decoded_with(display) !== decoded_with(picked[0])) break;
            const row = this.indices === undefined ? display : this.indices[display];
            const block = this.screen?.block_at(row);
            if (block === undefined || block.may_match || this.changed.has_row(row)) {
                picked.push(display);
                display += direction;
                // Each row of a sorted sheet can be in a block not tested before.
                if (block !== undefined && this.slice_over()) break;
            } else if (this.indices === undefined) {
                display = this.changed.next_row(row, direction === 1 ? block.last : block.first, direction);
                if (this.slice_over()) break;
            } else {
                // The next row can be anywhere in the file: go one by one,
                // looking at the clock often enough for the blocks tested.
                display += direction;
                if (tested % 16 === 0 && this.slice_over()) break;
            }
        }
        return display;
    }

    /** Test display rows of `run`, in walking order; the cell to answer up to, once there is one. */
    private test_rows(run: RowRun, display_rows: readonly number[]): Position | undefined {
        const { columns, direction, formatted } = this.request;
        const rows = this.rows.read(display_rows);
        for (let i = 0; i < rows.length; i += 1) {
            const row = rows[i];
            if (row.withheld !== undefined) this.skipped = true;
            const grid_row = run.grid + display_rows[i] - run.display;
            const row_changed = this.changed.has_row(row.source_row);
            const [first, last] = this.columns_of(grid_row);
            for (let column = first; (last - column) * direction >= 0; column += direction) {
                const cell = row.cells[columns[column]] ?? null;
                const is_changed = row_changed && this.changed.has(row.source_row, column);
                if (!is_changed && !this.matches(persisted_displayed_text(cell, formatted))) continue;
                const full = this.found({ row: grid_row, column }, row, cell);
                if (full || !is_changed) return { row: grid_row, column };
            }
        }
        return undefined;
    }

    /**
     * Search the rest of the span, from grid row `from_row`, reading a sorted
     * sheet's rows in the order the file has them and keeping the match that
     * comes first as shown. Undefined when some rows could not be read: which
     * page of the grid that leaves empty is known only in the shown order.
     */
    private async in_file_order(from_row: number): Promise<FindCellsAnswer | undefined> {
        const { rowRuns, columns, direction, formatted, pageRows, to } = this.request;
        const grid_rows = new Int32Array(this.sheet.rowCount).fill(-1);
        let low = grid_rows.length - 1;
        let high = 0;
        for (const run of runs_between(rowRuns, from_row, to.row, direction)) {
            for (let i = 0; i < run.count; i += 1) {
                const row = this.indices![run.display + i];
                grid_rows[row] = run.grid + i;
                if (row < low) low = row;
                if (row > high) high = row;
            }
        }
        let best: { position: Position; row: ReadRow; cell: RenderedCell | null } | undefined;
        const comes_first = (grid_row: number) => (
            grid_row !== -1 && (best === undefined || (best.position.row - grid_row) * direction > 0)
        );
        const test = (rows: readonly ReadRow[], grid_row_at: (index: number) => number) => rows.forEach((row, index) => {
            const grid_row = grid_row_at(index);
            if (!comes_first(grid_row)) return;
            if (row.withheld !== undefined) this.skipped = true;
            const [first, last] = this.columns_of(grid_row);
            for (let column = first; (last - column) * direction >= 0; column += direction) {
                const cell = row.cells[columns[column]] ?? null;
                if (!this.matches(persisted_displayed_text(cell, formatted))) continue;
                best = { position: { row: grid_row, column }, row, cell };
                return;
            }
        });
        const window_rows = this.on_demand_rows;
        const first_window = Math.floor((direction === 1 ? low : high) / window_rows);
        const last_window = Math.floor((direction === 1 ? high : low) / window_rows);
        const ascending = is_ascending(this.indices!);
        const sparse_rows = pageRows < GRID_PAGE_ROWS ? 1 : SPARSE_ROWS;
        // Rows of sparse windows, read together: a page of the grid or more,
        // because some files take as long to read one row as to read that many.
        // The rows of any window after them join them, so that all are read in
        // the file's order, and a match near by is found first.
        let few: number[] = [];
        let few_together = Math.min(pageRows, window_rows);
        const read_few = () => {
            const wanted = few.filter((row) => comes_first(grid_rows[row])).sort((left, right) => left - right);
            few = [];
            if (wanted.length === 0) return;
            const began = performance.now();
            test(this.rows.read_projected_rows(wanted), (index) => grid_rows[wanted[index]]);
            if (performance.now() - began < READ_MS / 2) few_together = Math.min(window_rows, few_together * 2);
        };
        try {
            for (let window = first_window; (last_window - window) * direction >= 0; window += direction) {
                const start = window * window_rows;
                const shown = grid_rows.subarray(start, start + window_rows);
                const wanted: number[] = [];
                shown.forEach((grid_row, offset) => { if (comes_first(grid_row)) wanted.push(start + offset); });
                if (few.length + wanted.length > window_rows) read_few();
                if (few.length > 0 || wanted.length * sparse_rows <= shown.length) {
                    few.push(...wanted);
                    if (few.length >= few_together) read_few();
                } else {
                    test(this.rows.read_projected(start, shown.length), (offset) => shown[offset]);
                }
                if (this.slice_over()) await this.pause();
                // The file has its rows in the order shown: such a source can't be edited, so none are moved.
                if (best !== undefined && ascending) break;
            }
            read_few();
        } catch (error) {
            if (is_source_file_changed(error) || error instanceof SearchCancelled) throw error;
            return undefined;
        }
        if (best === undefined) return this.answer(to);
        this.found(best.position, best.row, best.cell);
        return this.answer(best.position);
    }

    /** The first and last column of a row that the span covers, in walking order. */
    private columns_of(grid_row: number): [number, number] {
        const { columns, direction, from, to } = this.request;
        const [first, last] = direction === 1 ? [0, columns.length - 1] : [columns.length - 1, 0];
        return [grid_row === from.row ? from.column : first, grid_row === to.row ? to.column : last];
    }

    /** Add a cell to the answer; whether that makes it big enough to post. */
    private found(position: Position, row: ReadRow, cell: RenderedCell | null): boolean {
        // Its text can be a slice of all that was read with it, and keep it
        // until the answer is posted: so can the memo, which holds long texts.
        const own = rows_with_own_text([[cell]])[0]![0]!;
        if (this.cells.length === 0 && this.request.inParts !== true) this.held_since = performance.now();
        this.cells.push({
            ...position,
            ...(row.withheld === 'absent' ? {} : { sourceRow: row.source_row }),
            cell: own,
        });
        this.bytes += rendered_cell_weight(own, this.memo);
        return this.cells.length >= MAX_FOUND_CELLS || this.bytes >= MAX_FOUND_BYTES;
    }

    private answer(reached: Position): FindCellsAnswer {
        return { cells: this.cells, reached, ...(this.skipped ? { skipped: true as const } : {}) };
    }

    private slice_over(): boolean {
        return performance.now() - this.slice_began > SLICE_MS;
    }

    /** Between slices, let other work in, and end the search if that ended it. */
    private async pause(): Promise<void> {
        if (!this.slice_over()) return;
        await new Promise((resolve) => setImmediate(resolve));
        if (this.is_cancelled()) throw new SearchCancelled();
        this.assert_file_unchanged();
        this.slice_began = performance.now();
    }

    private assert_file_unchanged(): void {
        if (this.source.file_changed?.() === true) throw new SourceFileChangedError('source');
    }
}

/** Whether a view shows its rows in the file's order: a filter or hidden rows alone. */
function is_ascending(indices: Uint32Array): boolean {
    for (let i = 1; i < indices.length; i += 1) {
        if (indices[i] < indices[i - 1]) return false;
    }
    return true;
}

/** Consecutive grid rows showing consecutive source-display rows. */
interface RowRun {
    readonly grid: number;
    readonly display: number;
    readonly count: number;
}

/** The parts of the packed runs from grid row `from` to `to`, in walking order. */
function* runs_between(
    packed: readonly number[],
    from: number,
    to: number,
    direction: FindDirection,
): Generator<RowRun> {
    const low = Math.min(from, to);
    const high = Math.max(from, to);
    // The first run that ends at or past `low`.
    let first = 0;
    let past = packed.length / 3;
    while (first < past) {
        const middle = (first + past) >>> 1;
        if (packed[3 * middle] + packed[3 * middle + 2] <= low) first = middle + 1;
        else past = middle;
    }
    let last = first;
    while (last < packed.length / 3 && packed[3 * last] <= high) last += 1;
    for (let i = 0; i < last - first; i += 1) {
        const at = 3 * (direction === 1 ? first + i : last - 1 - i);
        const cut = Math.max(0, low - packed[at]);
        const count = Math.min(packed[at + 2], high - packed[at] + 1) - cut;
        yield { grid: packed[at] + cut, display: packed[at + 1] + cut, count };
    }
}

/** A row as the grid is sent it. */
interface ReadRow {
    readonly cells: readonly (RenderedCell | null)[];
    readonly source_row: number;
    /**
     * The grid is sent none of its text: a blank row that keeps its source row
     * (`blank`), or nothing at all (`absent`). See `RowLoader.is_row_withheld`.
     */
    readonly withheld?: 'blank' | 'absent';
}

/**
 * Reads rows as `requestRows` serves them: a row too heavy to post, and a page
 * the source cannot read, show no text.
 */
class RowReader {
    private readonly measured: boolean;
    private readonly memo = new TextUnitMemo();

    constructor(
        private readonly source: DataSource,
        private readonly indices: Uint32Array | undefined,
        private readonly request: FindCellsRequest,
    ) {
        this.measured = source.meta().sheets[request.sheetIndex].pagedByMeasuredText === true;
    }

    /** Display rows, ascending or descending, in the order given. */
    read(display_rows: readonly number[]): ReadRow[] {
        // A text can be a slice of all that was decoded with it, and keep it.
        this.memo.clear();
        const { source, indices } = this;
        const { sheetIndex } = this.request;
        const count = display_rows.length;
        const ascending = display_rows[0] <= display_rows[count - 1];
        const first = ascending ? display_rows[0] : display_rows[count - 1];
        const span = Math.abs(display_rows[count - 1] - display_rows[0]) + 1;
        if (span !== count) {
            // Rows left after a text screen, whose source reads any row.
            return this.indexed(display_rows.map((row) => indices?.[row] ?? row));
        }
        let rows: ReadRow[];
        try {
            rows = this.window(first, count, indices);
        } catch (error) {
            if (is_source_file_changed(error)) throw error;
            rows = this.by_page(first, count);
        }
        return ascending ? rows : rows.reverse();
    }

    /** Rows in the source's own order. */
    read_projected(first: number, count: number): ReadRow[] {
        this.memo.clear();
        return this.window(first, count, undefined);
    }

    /** Any rows, by where the source's own order has them. */
    read_projected_rows(projected: readonly number[]): ReadRow[] {
        this.memo.clear();
        return this.indexed(projected);
    }

    private indexed(projected: readonly number[]): ReadRow[] {
        const { source } = this;
        const { sheetIndex } = this.request;
        const source_rows = read_source_row_indices(source, sheetIndex, projected);
        return read_source_rows_indexed(source, sheetIndex, projected).rows
            .map((cells, i) => this.as_sent(cells, source_rows[i]));
    }

    private window(first: number, count: number, indices: Uint32Array | undefined): ReadRow[] {
        const { rows, sourceRows } = transformed_window(
            this.source, this.request.sheetIndex, first, count, indices,
        );
        return rows.map((cells, i) => this.as_sent(cells, sourceRows[i]));
    }

    /** As `requestRows` answers: page by page, where one that fails is empty. */
    private by_page(first: number, count: number): ReadRow[] {
        const { sheetIndex, pageRows } = this.request;
        const { indices } = this;
        const rows: ReadRow[] = [];
        for (let page = first - first % pageRows; page < first + count; page += pageRows) {
            const low = Math.max(first, page);
            const high = Math.min(first + count, page + pageRows);
            try {
                rows.push(...this.window(page, pageRows, indices).slice(low - page, high - page));
            } catch (error) {
                if (is_source_file_changed(error)) throw error;
                const display_rows = Uint32Array.from({ length: high - low }, (_, i) => low + i);
                const projected = indices === undefined ? display_rows : display_rows.map((row) => indices[row]);
                for (const source_row of read_source_row_indices(this.source, sheetIndex, projected)) {
                    rows.push({ cells: [], source_row, withheld: 'absent' });
                }
            }
        }
        return rows;
    }

    private as_sent(cells: readonly (RenderedCell | null)[], source_row: number): ReadRow {
        const { sheetIndex, pageRows } = this.request;
        if (!this.measured && pageRows > 1) return { cells, source_row };
        let weight = 0;
        for (const cell of cells) weight += rendered_cell_weight(cell, this.memo);
        const unreadable = this.measured && this.source.row_unreadable?.(sheetIndex, source_row) === true;
        if (weight <= MAX_ROW_TEXT_BYTES && !unreadable) return { cells, source_row };
        return { cells: [], source_row, withheld: this.measured ? 'blank' : 'absent' };
    }
}

/** The cells a request names as changed, packed as in `requestFindCells`. */
class ChangedCells {
    /** Per display column, `[first, last]` source rows, ascending. */
    private readonly by_column = new Map<number, number[]>();
    /** The source rows of any column, as disjoint `[first, last]` pairs, ascending. */
    private readonly rows: number[] = [];

    constructor(packed: readonly number[]) {
        const runs: [number, number, number][] = [];
        for (let i = 0; i < packed.length; i += 3) runs.push([packed[i], packed[i + 1], packed[i + 2]]);
        runs.sort((left, right) => left[1] - right[1]);
        for (const [column, first, last] of runs) {
            let rows = this.by_column.get(column);
            if (rows === undefined) this.by_column.set(column, rows = []);
            add_rows(rows, first, last);
            add_rows(this.rows, first, last);
        }
    }

    has_row(row: number): boolean {
        return holds(this.rows, row);
    }

    has(row: number, column: number): boolean {
        const rows = this.by_column.get(column);
        return rows !== undefined && holds(rows, row);
    }

    /** The first changed row past the unchanged `row`, walking to `edge`, else the row past `edge`. */
    next_row(row: number, edge: number, direction: FindDirection): number {
        const at = pair_ending_at_or_past(this.rows, row);
        const next = direction === 1 ? this.rows[at] : this.rows[at - 1];
        return next === undefined || (edge - next) * direction < 0 ? edge + direction : next;
    }
}

/** Add rows to ascending pairs; `first` is at or past every pair's own first. */
function add_rows(pairs: number[], first: number, last: number): void {
    const end = pairs.length - 1;
    if (end > 0 && first <= pairs[end] + 1) pairs[end] = Math.max(pairs[end], last);
    else pairs.push(first, last);
}

/** The index in `pairs` of the first pair whose last row is at or past `row`. */
function pair_ending_at_or_past(pairs: readonly number[], row: number): number {
    let low = 0;
    let high = pairs.length / 2;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (pairs[2 * middle + 1] < row) low = middle + 1;
        else high = middle;
    }
    return 2 * low;
}

function holds(pairs: readonly number[], row: number): boolean {
    return pairs[pair_ending_at_or_past(pairs, row)] <= row;
}

/** Whether a request from the window describes cells of this sheet as it is displayed. */
export function find_cells_request_valid(
    request: FindCellsRequest,
    source: DataSource,
    display_row_count: (sheet_index: number) => number,
): boolean {
    const { sheetIndex, columns, rowRuns, changed, from, to, direction } = request;
    const sheet = Number.isSafeInteger(sheetIndex) ? source.meta().sheets[sheetIndex] : undefined;
    if (sheet === undefined) return false;
    if (typeof request.query !== 'string' || request.query === '') return false;
    if (!locale_valid(request.locale) || (direction !== 1 && direction !== -1)) return false;
    if (!Number.isSafeInteger(request.pageRows) || request.pageRows < 1) return false;
    if (!Array.isArray(columns) || !columns.every((column) => (
        Number.isSafeInteger(column) && column >= -1 && column < sheet.columnCount
    ))) return false;
    if (!packed_triples(rowRuns) || !packed_triples(changed)) return false;
    const rows = display_row_count(sheetIndex);
    let next_grid_row = 0;
    for (let i = 0; i < rowRuns.length; i += 3) {
        const [grid, display, count] = [rowRuns[i], rowRuns[i + 1], rowRuns[i + 2]];
        if (grid < next_grid_row || count < 1 || display + count > rows) return false;
        next_grid_row = grid + count;
    }
    for (let i = 0; i < changed.length; i += 3) {
        if (changed[i] >= columns.length || changed[i + 1] > changed[i + 2]) return false;
    }
    for (const cell of [from, to]) {
        if (!Number.isSafeInteger(cell?.row) || cell.row < 0) return false;
        if (!Number.isSafeInteger(cell.column) || cell.column < 0 || cell.column >= columns.length) return false;
    }
    return ((to.row - from.row) || (to.column - from.column)) * direction >= 0;
}

function packed_triples(value: unknown): value is readonly number[] {
    return Array.isArray(value)
        && value.length % 3 === 0
        && value.every((number) => Number.isSafeInteger(number) && number >= 0);
}

function locale_valid(locale: unknown): locale is string {
    if (typeof locale !== 'string') return false;
    try {
        return new Intl.Locale(locale).language !== '';
    } catch {
        return false;
    }
}
