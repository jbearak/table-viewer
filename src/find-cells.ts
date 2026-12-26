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
    READ_AHEAD_BYTES,
    rendered_cell_weight,
    TextUnitMemo,
} from './data-source/row-text-weight';
import { is_source_file_changed, SourceFileChangedError } from './data-source/source-file';
import type { TextScreen } from './data-source/text-screen';
import { persisted_displayed_text } from './displayed-cell-text';
import { own_text } from './row-page-codec';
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
 * A row of such a source read apart from its neighbours takes about as long as
 * this many read in a row. So where a view shows fewer than one row in this
 * many, only those rows are read, as they are wherever another row could be
 * much heavier.
 */
const SPARSE_ROWS = 3;
/** The most of them read together, while that is quick and light: as many as the grid reads ahead. */
const MOST_READ_TOGETHER = 1_024;
/**
 * Where rows read in a row take less time, all that is left is searched at once
 * when this many times the last piece's reads would read the file.
 */
const PIECES_LEFT = 4;
/** Elsewhere that would only put off a match, and a piece is at most the file's rows divided by this. */
const LEAST_PIECES = 16;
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
    /** Whether a row read along with those wanted costs little (see `SPARSE_ROWS`). */
    private readonly alike: boolean;
    /** How many rows apart in such a file are read together now. */
    private read_together: number;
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
        const heavy = request.pageRows < GRID_PAGE_ROWS;
        this.on_demand_rows = heavy ? request.pageRows : ON_DEMAND_READ_ROWS;
        this.alike = !heavy && source.rows_weigh_alike?.(request.sheetIndex) === true;
        this.read_together = this.on_demand_rows;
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
            pageRows, max_read_rows, Math.floor(LEAST_READ_CELLS / this.sheet.columnCount),
        ));
        let read_rows = least_read_rows;
        this.assert_file_unchanged();
        let from_row = from.row;
        // The host answers a changed cell in the order it is shown, so a sheet
        // with one is read in that order. These sources are read-only.
        if (on_demand && this.indices !== undefined && this.request.changed.length === 0) {
            const found = await this.in_pieces(this.indices);
            if (typeof found !== 'number') return found;
            from_row = found;
        }
        for (const run of runs_between(this.request.rowRuns, from_row, to.row, direction)) {
            // The run's last display row in walking order, and the next one.
            const end = direction === 1 ? run.display + run.count - 1 : run.display;
            let display = direction === 1 ? run.display : run.display + run.count - 1;
            while ((end - display) * direction >= 0) {
                const picked: number[] = [];
                display = this.pick_rows(display, end, read_rows, picked);
                if (picked.length > 0) {
                    const began = performance.now();
                    const reached = this.test_rows(run, picked);
                    if (reached !== undefined) return this.answer(reached);
                    const took = performance.now() - began;
                    if (took > READ_MS) read_rows = Math.max(least_read_rows, read_rows >> 1);
                    else if (took < READ_MS / 2) read_rows = Math.min(max_read_rows, read_rows * 2);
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
     * Search a sorted or filtered sheet of a source that decodes its file on
     * demand. Rows far apart in the file each cost a read of their own, so the
     * rows are taken in the order shown a piece at a time, each up to twice the
     * last, and those of a piece read in the file's order. A near match is found
     * after few reads, and a far one after little more than reading the file.
     *
     * Returns the grid row to go on from, as shown, when some rows could not be
     * read: which page of the grid that leaves empty is known only in that order.
     */
    private async in_pieces(indices: Uint32Array): Promise<FindCellsAnswer | number> {
        const { rowRuns, direction, from, to } = this.request;
        /** The grid row of each row of the file that a piece had so far. */
        const grid_rows = new Int32Array(this.sheet.rowCount).fill(-1);
        let size = this.on_demand_rows;
        for (let start = from.row; (to.row - start) * direction >= 0;) {
            const end = Math.abs(to.row - start) < size ? to.row : start + (size - 1) * direction;
            let first: number | undefined;
            let last = 0;
            let low = grid_rows.length;
            let high = 0;
            for (const run of runs_between(rowRuns, start, end, direction)) {
                for (let i = 0; i < run.count; i += 1) {
                    const row = indices[run.display + (direction === 1 ? i : run.count - 1 - i)];
                    grid_rows[row] = run.grid + (direction === 1 ? i : run.count - 1 - i);
                    first ??= row;
                    last = row;
                    if (row < low) low = row;
                    if (row > high) high = row;
                }
            }
            // The way that finds the first match first when the sheet is sorted as its file is, or in reverse.
            const [edge, way] = first === undefined || first <= last ? [high, 1 as const] : [low, -1 as const];
            let piece;
            try {
                piece = await this.in_file_order(grid_rows, start, way === 1 ? low : high, edge, way);
            } catch (error) {
                if (is_source_file_changed(error) || error instanceof SearchCancelled) throw error;
                return start;
            }
            if (piece.best !== undefined) {
                const { position, row, cell } = piece.best;
                this.found(position, row, cell);
                return this.answer(position);
            }
            start = end + direction;
            size *= 2;
            if (!this.alike) size = Math.min(size, Math.max(this.on_demand_rows, Math.ceil(grid_rows.length / LEAST_PIECES)));
            else if (piece.read * PIECES_LEFT >= grid_rows.length) size = Infinity;
        }
        return this.answer(to);
    }

    /**
     * The match that comes first as shown among the rows of the file from
     * `first` to `last` that the grid shows at `start` or after, and about how
     * many rows' worth of reading in a row it took.
     */
    private async in_file_order(
        grid_rows: Int32Array,
        start: number,
        first: number,
        last: number,
        way: 1 | -1,
    ): Promise<{ readonly best: BestMatch | undefined; readonly read: number }> {
        const { columns, direction, formatted, pageRows } = this.request;
        let best: BestMatch | undefined;
        const comes_first = (grid_row: number) => (
            grid_row !== -1 && (grid_row - start) * direction >= 0
            && (best === undefined || (best.position.row - grid_row) * direction > 0)
        );
        const test = (rows: readonly ReadRow[], grid_row_at: (index: number) => number) => rows.forEach((row, index) => {
            const grid_row = grid_row_at(index);
            if (!comes_first(grid_row)) return;
            if (row.withheld !== undefined) this.skipped = true;
            const [first_column, last_column] = this.columns_of(grid_row);
            for (let column = first_column; (last_column - column) * direction >= 0; column += direction) {
                const cell = row.cells[columns[column]] ?? null;
                if (!this.matches(persisted_displayed_text(cell, formatted))) continue;
                best = { position: { row: grid_row, column }, row, cell };
                return;
            }
        });
        const heavy = pageRows < GRID_PAGE_ROWS;
        // Rows of sparse stretches, read together, because some files take as
        // long to read one row as to read many. The rows of a stretch after
        // them join them or have them read first, so that none is passed over.
        let few: number[] = [];
        const read_few = async () => {
            let left = few;
            let together = few.length > this.on_demand_rows;
            few = [];
            for (;;) {
                left = left.filter((row) => comes_first(grid_rows[row]));
                if (left.length === 0) return;
                const began = performance.now();
                let wanted = ascending(left);
                let rows = together ? this.rows.read_ahead(wanted) : undefined;
                if (rows === undefined) {
                    together = false;
                    wanted = ascending(left.slice(0, this.on_demand_rows));
                    rows = this.rows.read_projected_rows(wanted);
                }
                left = left.slice(wanted.length);
                test(rows, (index) => grid_rows[wanted[index]]);
                const took = performance.now() - began;
                if (took > 2 * SLICE_MS) this.read_together = Math.max(this.on_demand_rows, this.read_together >> 1);
                else if (took < SLICE_MS && !heavy && wanted.length >= this.read_together) {
                    this.read_together = Math.min(MOST_READ_TOGETHER, this.read_together * 2);
                }
                if (this.slice_over()) await this.pause();
            }
        };
        let read = 0;
        const stretch_of = (row: number) => Math.floor(row / ON_DEMAND_READ_ROWS);
        for (let stretch = stretch_of(first); (stretch_of(last) - stretch) * way >= 0; stretch += way) {
            const at = stretch * ON_DEMAND_READ_ROWS;
            const shown = grid_rows.subarray(at, at + ON_DEMAND_READ_ROWS);
            const wanted: number[] = [];
            for (let offset = 0; offset < shown.length; offset += 1) {
                if (comes_first(shown[offset])) wanted.push(at + offset);
            }
            read += Math.min(shown.length, wanted.length * SPARSE_ROWS);
            const dense = this.alike
                ? wanted.length * SPARSE_ROWS > shown.length
                : !heavy && wanted.length === shown.length;
            if (dense && few.length + wanted.length > this.on_demand_rows) await read_few();
            if (dense && few.length === 0) {
                test(this.rows.read_projected(at, shown.length), (offset) => shown[offset]);
            } else {
                for (const row of way === 1 ? wanted : wanted.reverse()) {
                    few.push(row);
                    if (few.length >= this.read_together) await read_few();
                }
            }
            if (this.slice_over()) await this.pause();
        }
        await read_few();
        return { best, read };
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
        const own = cell && with_own_text(cell);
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

function with_own_text(cell: RenderedCell): RenderedCell {
    const raw = cell.raw === null ? null : own_text(cell.raw);
    return { ...cell, raw, formatted: raw !== null && cell.formatted === cell.raw ? raw : own_text(cell.formatted) };
}

const ascending = (rows: readonly number[]) => [...rows].sort((left, right) => left - right);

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

interface BestMatch {
    readonly position: Position;
    readonly row: ReadRow;
    readonly cell: RenderedCell | null;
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

    /** The same, or undefined when they are too heavy to read together, or could not be. */
    read_ahead(projected: readonly number[]): ReadRow[] | undefined {
        this.memo.clear();
        const read = this.source.read_rows_ahead?.(this.request.sheetIndex, projected, READ_AHEAD_BYTES);
        return read && this.indexed(projected, read.rows);
    }

    private indexed(
        projected: readonly number[],
        rows = read_source_rows_indexed(this.source, this.request.sheetIndex, projected).rows,
    ): ReadRow[] {
        const source_rows = read_source_row_indices(this.source, this.request.sheetIndex, projected);
        return rows.map((cells, i) => this.as_sent(cells, source_rows[i]));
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
