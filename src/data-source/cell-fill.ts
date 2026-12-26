// Shared cell-fill helpers used by BOTH the .xlsx and .xls parsers.
//
// Both formats parse a worksheet into a packed table of cell records
// (`PackedSheet`): typed arrays, a merge lookup, plus row/col dimensions. The
// densifying parsers expand it to a Map of cells keyed "r:c" (`WorkingSet`).
// This module is the SINGLE place that encodes:
//   - the null/blank resolution rule (`cell_at`)
//   - the raw normalization (`raw === null -> ''`, else `String(raw)`)
//   - direct-to-sink population (`fill_store`) that avoids the dense
//     (CellData|null)[][] intermediate
//   - the legacy densification (`densify`) kept for back-compat callers
//   - the workbook-level hasFormatting computation (`packed_has_formatting`)
//
// Import direction: parsers import this helper + columnar-store; this helper
// imports only `../types` and `../cell-display` (which itself imports only
// `../types`). No parser is imported here, so there is no import cycle.

import { get_raw_cell_text } from '../cell-display';
import { rich_text_has_styles } from '../cell-content';
import type { CellData, MergeRange } from '../types';
import type {
    PackedFormulaDependencies,
    PackedStructuredFormulaReferences,
    PackedFormulaCells,
    PackedPendingFormulaCells,
    RenderedCell,
    SheetMeta,
} from './interface';

/**
 * The sparse working set for one parsed worksheet, before densification.
 * `cells` holds only the non-blank cells that appeared in the source, keyed "r:c".
 * The parsers hold a {@link PackedSheet} and expand it to this only to densify.
 */
export interface WorkingSet {
    hyperlinkRanges?: SheetMeta['hyperlinkRanges'];
    cells: Map<string, CellData>;
    /** A range lookup that never expands the merges (see `MergeIndex`). */
    merged_cells: MergeCoverage;
    row_count: number;
    col_count: number;
}

/** Answers whether a merge covers (row, col) other than as its anchor. */
export interface MergeCoverage {
    is_covered(row: number, col: number): boolean;
    /** `is_covered` for one row, cheaper per column than asking each time. */
    row_lookup?(row: number): (col: number) => boolean;
}

/**
 * A minimal builder seam: anything that can be sized by (rows, cols) and accept
 * `set(r, c, cell)` calls. ColumnarStore.Builder satisfies this structurally.
 */
export interface CellSink {
    /** `number`: the number `cell.raw` is the `String` of, when it is one. */
    set(r: number, c: number, cell: RenderedCell | null, number?: number): void;
}

/**
 * A sink that starts blank: only rows named in `rows` hold stored cells, and
 * any row it was not given reads as blank apart from merge-covered cells, which
 * the sink resolves from the sheet's merge ranges. Lets a sparse sheet open at
 * the cost of its populated rows instead of rows x columns.
 */
export interface SparseCellSink extends CellSink {
    /** Called once, before any `set`, with the populated rows in ascending order. */
    rows(populated: Int32Array): void;
}

/**
 * Per-sheet streaming entry: sheet meta plus a `fill` that writes the sheet's
 * cells into a {@link CellSink}. Both the .xlsx and .xls streaming parsers
 * produce this exact shape; `fill` applies the SAME cell_at null/blank rule and
 * raw normalization (`raw === null -> ''`, else `String(raw)`) the densify path
 * uses, so the resulting store is byte-identical to the legacy output.
 */
export interface StreamingSheet {
    hyperlinkRanges?: SheetMeta['hyperlinkRanges'];
    name: string;
    /** Stable format-neutral worksheet identity when the source exposes one. */
    worksheetId?: string;
    rowCount: number;
    columnCount: number;
    merges: MergeRange[];
    formulaDependencies?: PackedFormulaDependencies;
    optionalFormulaDependencies?: PackedFormulaDependencies;
    formulaCache?: import('../xlsx-formula-cache').FormulaCacheDependencies;
    structuredFormulaReferences?: PackedStructuredFormulaReferences;
    formulaCells?: PackedFormulaCells;
    pendingFormulaCells?: PackedPendingFormulaCells;
    fill(sink: CellSink): void;
    /**
     * Like `fill`, but writes only the rows that hold a cell, each in full;
     * every other row is left to the sink's blank default. Either fill may be
     * called, once.
     */
    fill_present?(sink: SparseCellSink): void;
}

/** A cell that carries formatting, in worksheet coordinates. */
export interface FormattedCell {
    readonly sheetIndex: number;
    readonly row: number;
    readonly col: number;
}

/**
 * The result of a streaming parse: per-sheet fill seams plus the workbook-level
 * hasFormatting flag and any warnings. Shared by both format parsers.
 */
export interface StreamingWorkbook {
    sheets: StreamingSheet[];
    hasFormatting: boolean;
    /** One cell that makes `hasFormatting` true, when the parser says which. */
    formattedCell?: FormattedCell;
    warnings: string[];
}

/**
 * Resolve the cell at (r, c) for a parsed worksheet's working set, applying the
 * exact null/blank contract:
 *   - merged-covered (non-anchor) cell  -> null
 *   - cell present in the source        -> that CellData
 *   - otherwise (blank)                 -> { raw: null, formatted: '', bold: false, italic: false }
 * This is the ONLY place this rule lives; both the densify path and the
 * direct-to-sink streaming path call it so they cannot diverge.
 */
function cell_at(working: WorkingSet, r: number, c: number): CellData | null {
    if (working.merged_cells.is_covered(r, c)) return null;
    return working.cells.get(`${r}:${c}`) ?? { raw: null, formatted: '', bold: false, italic: false };
}

export const BLANK_CELL: CellData = Object.freeze({ raw: null, formatted: '', bold: false, italic: false });

/**
 * Fill `sink` (sized row_count x col_count) directly from the working set,
 * applying the SAME cell_at null/blank rule and the SAME raw normalization
 * (raw === null -> '', else String(raw)) that the legacy densify-then-copy path
 * used. Never allocates the intermediate (CellData|null)[][], so the parse
 * working-set and the columnar store never co-exist as two full representations.
 */
function fill_store(working: WorkingSet, sink: CellSink): void {
    for (let r = 0; r < working.row_count; r++) {
        for (let c = 0; c < working.col_count; c++) {
            const cell = cell_at(working, r, c);
            if (cell === null) {
                sink.set(r, c, null);
                continue;
            }
            sink.set(r, c, render_cell(cell));
        }
    }
}

/** The store form of a parsed cell (`raw === null -> ''`, else `String(raw)`). */
export function render_cell(cell: CellData): RenderedCell {
    // Built without spreads: this runs once per cell of a sheet.
    const rendered: RenderedCell = {
        raw: cell.raw === null ? '' : String(cell.raw),
        formatted: cell.formatted,
        bold: cell.bold,
        italic: cell.italic,
        rawType: cell.raw === null
            ? 'empty'
            : cell.rawType === 'date'
                ? 'date'
            : cell.rawType === 'error'
                ? 'error'
            : typeof cell.raw === 'number'
                ? 'number'
                : typeof cell.raw === 'boolean'
                    ? 'boolean'
                    : 'string',
    };
    if (cell.formula !== undefined) rendered.formula = cell.formula;
    if (cell.formulaResultPending) rendered.formulaResultPending = true;
    if (cell.numericRaw !== undefined) rendered.numericRaw = cell.numericRaw;
    if (cell.underline) rendered.underline = true;
    if (cell.strikethrough) rendered.strikethrough = true;
    if (cell.numberFormat) rendered.numberFormat = cell.numberFormat;
    if (cell.xlsxIsoDate) rendered.xlsxIsoDate = true;
    if (cell.richText) rendered.richText = cell.richText;
    if (cell.hyperlink) rendered.hyperlink = cell.hyperlink;
    if (cell.hyperlinkRangeOffset) rendered.hyperlinkRangeOffset = cell.hyperlinkRangeOffset;
    return rendered;
}

/**
 * A sheet's cell records in the order the file lists them, held packed: a
 * {@link CellData} is made only when `cell` is asked for one, and dropped
 * after, so a sheet costs its packed records, not a keyed object per cell.
 *
 * A cell written twice keeps both records; the later one wins, as when the
 * records were set into a map one by one.
 */
export interface PackedCellTable {
    readonly length: number;
    /**
     * Every record comes after the one before it in row-major order, as Excel
     * writes them: no cell has two records, and rows need no sorting.
     */
    readonly ascending: boolean;
    row(at: number): number;
    col(at: number): number;
    cell(at: number): CellData;
    /** Free the records' memory; the table is not read again. */
    release?(): void;
    /** `cell_has_formatting(cell(at))`, when it can be told for less. */
    has_formatting?(at: number): boolean;
}

/** One parsed worksheet: its packed cells, merges and dimensions. */
export interface PackedSheet {
    hyperlinkRanges?: SheetMeta['hyperlinkRanges'];
    table: PackedCellTable;
    merged_cells: MergeCoverage;
    row_count: number;
    col_count: number;
}

/**
 * The records of `table` grouped by row, in record order within a row, for
 * rows below `row_count` (and columns below `col_count`): row r's records are
 * `order[row_start[r]] .. order[row_start[r + 1] - 1]`, or those positions
 * themselves when `order` is null because the records are already in order.
 */
function records_by_row(
    table: PackedCellTable,
    row_count: number,
    col_count: number,
): { row_start: Int32Array; order: Int32Array | null } {
    // A link to `A0` adds a record at row -1.
    const inside = (at: number) => table.row(at) >= 0 && table.row(at) < row_count && table.col(at) < col_count;
    const row_start = new Int32Array(row_count + 1);
    let all_inside = true;
    for (let at = 0; at < table.length; at++) {
        if (inside(at)) row_start[table.row(at) + 1]++;
        else all_inside = false;
    }
    for (let r = 0; r < row_count; r++) row_start[r + 1] += row_start[r];
    if (all_inside && table.ascending) return { row_start, order: null };
    const next = row_start.slice(0, row_count);
    const order = new Int32Array(row_start[row_count]);
    for (let at = 0; at < table.length; at++) if (inside(at)) order[next[table.row(at)]++] = at;
    return { row_start, order };
}

/**
 * Call `visit` with each cell's last record, row by row, for rows below
 * `row_count` and columns below `col_count`. Stops when `visit` returns true.
 */
export function visit_live_records(
    table: PackedCellTable,
    row_count: number,
    col_count: number,
    visit: (at: number, row: number, col: number) => boolean | void,
): void {
    const { row_start, order } = records_by_row(table, row_count, col_count);
    if (order === null) {
        for (let at = 0; at < table.length; at++) {
            if (visit(at, table.row(at), table.col(at)) === true) return;
        }
        return;
    }
    // last[col] is left holding the position of the record that wins the column.
    const last = new Int32Array(col_count);
    for (let r = 0; r < row_count; r++) {
        const from = row_start[r];
        const to = row_start[r + 1];
        for (let i = from; i < to; i++) last[table.col(order[i])] = i;
        for (let i = from; i < to; i++) {
            const col = table.col(order[i]);
            if (last[col] === i && visit(order[i], r, col) === true) return;
        }
    }
}

/** The Map working set the densifying parsers and the dense `fill` read. */
export function packed_to_working(packed: PackedSheet): WorkingSet {
    const cells = new Map<string, CellData>();
    const { table } = packed;
    for (let at = 0; at < table.length; at++) {
        cells.set(`${table.row(at)}:${table.col(at)}`, table.cell(at));
    }
    return {
        cells,
        merged_cells: packed.merged_cells,
        row_count: packed.row_count,
        col_count: packed.col_count,
    };
}

function coverage_of_row(merged: MergeCoverage, r: number): (c: number) => boolean {
    return merged.row_lookup?.(r) ?? ((c) => merged.is_covered(r, c));
}

/**
 * The workbook-level hasFormatting flag: whether any cell's last record, where
 * no merge covers it, carries formatting. Number-format recipes count even on
 * currently blank or visually unchanged cells because they can change how the
 * next edit paints. Merge-covered cells are excluded, as filling drops them;
 * coverage is looked up once per row, and only for a row with a candidate.
 *
 * `row_limit` and `col_limit` bound the cells that count, which may lie outside
 * the declared extent.
 */
export function packed_has_formatting(
    sheets: readonly PackedSheet[],
    row_limit?: number,
    col_limit?: number,
): boolean {
    return sheets.some((sheet) => first_formatted_cell(sheet, row_limit, col_limit) !== undefined);
}

/** The first cell of one worksheet that counts toward {@link packed_has_formatting}. */
export function first_formatted_cell(
    { table, merged_cells, row_count, col_count }: PackedSheet,
    row_limit?: number,
    col_limit?: number,
): { readonly row: number; readonly col: number } | undefined {
    let found: { readonly row: number; readonly col: number } | undefined;
    let covered_row = -1;
    let covered: (col: number) => boolean = () => false;
    visit_live_records(table, row_limit ?? row_count, col_limit ?? col_count, (at, r, c) => {
        if (!(table.has_formatting?.(at) ?? cell_has_formatting(table.cell(at)))) return false;
        if (covered_row !== r) {
            covered_row = r;
            covered = coverage_of_row(merged_cells, r);
        }
        if (covered(c)) return false;
        found = { row: r, col: c };
        return true;
    });
    return found;
}

/**
 * Write only the populated rows of `packed` into a {@link SparseCellSink}: each
 * present, uncovered cell (its last record), then the blank or covered
 * remainder of its row. The same cell_at rule as {@link fill_store}, restricted
 * to those rows; the work is the populated rows times the columns, never the
 * whole extent.
 *
 * Each row's merges are looked up once: asking the merge index per cell or per
 * column walked every merge on the row each time, and 255 one-column merges
 * over 19,600 rows cost ~1.3e9 steps.
 */
function fill_present(packed: PackedSheet, sink: SparseCellSink): void {
    const { table, row_count, col_count, merged_cells } = packed;
    const { row_start, order } = records_by_row(table, row_count, col_count);
    // A row is populated when it holds a cell no merge covers.
    const populated_rows: number[] = [];
    for (let r = 0; r < row_count; r++) {
        if (row_start[r] === row_start[r + 1]) continue;
        const covered = coverage_of_row(merged_cells, r);
        for (let i = row_start[r]; i < row_start[r + 1]; i++) {
            if (covered(table.col(order === null ? i : order[i]))) continue;
            populated_rows.push(r);
            break;
        }
    }
    const populated = Int32Array.from(populated_rows);
    sink.rows(populated);
    const last = new Int32Array(col_count);
    const written = new Uint8Array(col_count);
    for (const r of populated) {
        written.fill(0);
        const from = row_start[r];
        const to = row_start[r + 1];
        for (let i = from; i < to; i++) last[table.col(order === null ? i : order[i])] = i;
        const covered = coverage_of_row(merged_cells, r);
        for (let i = from; i < to; i++) {
            const at = order === null ? i : order[i];
            const col = table.col(at);
            if (last[col] !== i || covered(col)) continue;
            const cell = table.cell(at);
            sink.set(r, col, render_cell(cell), typeof cell.raw === 'number' ? cell.raw : undefined);
            written[col] = 1;
        }
        for (let c = 0; c < col_count; c++) {
            if (written[c] === 1) continue;
            sink.set(r, c, covered(c) ? null : render_cell(BLANK_CELL));
        }
    }
}

/**
 * Build the {@link StreamingSheet} seam for one parsed worksheet. Captures
 * `working` in a `fill` closure that writes it into a sink via {@link fill_store}
 * exactly once, then releases the reference so the working-set can be GC'd before
 * the next sheet is filled. Both the .xlsx and .xls streaming parsers produce this
 * identical seam, so it lives here rather than being copied into each parser.
 */
export function make_streaming_sheet(
    name: string,
    working: PackedSheet,
    merges: MergeRange[],
    worksheetId?: string,
    formulaDependencies?: PackedFormulaDependencies,
    structuredFormulaReferences?: PackedStructuredFormulaReferences,
    formulaCells?: PackedFormulaCells,
    pendingFormulaCells?: PackedPendingFormulaCells,
    optionalFormulaDependencies?: PackedFormulaDependencies,
): StreamingSheet {
    let pending: PackedSheet | null = working;
    return {
        name,
        worksheetId,
        rowCount: working.row_count,
        columnCount: working.col_count,
        merges,
        ...(working.hyperlinkRanges?.length ? { hyperlinkRanges: working.hyperlinkRanges } : {}),
        ...(formulaDependencies?.length ? { formulaDependencies } : {}),
        ...(optionalFormulaDependencies?.length ? { optionalFormulaDependencies } : {}),
        ...(structuredFormulaReferences?.references.length
            ? { structuredFormulaReferences }
            : {}),
        ...(formulaCells?.length ? { formulaCells } : {}),
        ...(pendingFormulaCells?.length ? { pendingFormulaCells } : {}),
        fill(sink: CellSink): void {
            if (!pending) throw new Error('StreamingSheet.fill called after its working-set was released');
            fill_store(packed_to_working(pending), sink);
            pending.table.release?.();
            pending = null;
        },
        fill_present(sink: SparseCellSink): void {
            if (!pending) throw new Error('StreamingSheet.fill called after its working-set was released');
            fill_present(pending, sink);
            pending.table.release?.();
            pending = null;
        },
    };
}

/**
 * Densify a worksheet working set into the legacy (CellData|null)[][] shape.
 * Kept so the non-streaming public parsers (and their tests / other callers)
 * behave byte-identically; the streaming path avoids this allocation entirely.
 */
export function densify(working: WorkingSet): (CellData | null)[][] {
    const { row_count, col_count } = working;
    const rows: (CellData | null)[][] = [];
    for (let r = 0; r < row_count; r++) {
        const row_data: (CellData | null)[] = [];
        for (let c = 0; c < col_count; c++) {
            row_data.push(cell_at(working, r, c));
        }
        rows.push(row_data);
    }
    return rows;
}

export function cell_has_formatting(cell: CellData): boolean {
    // A retained recipe can affect the next edit even when the current
    // scalar happens to render identically (for example, `1` under `0`).
    if (cell.numberFormat) return true;
    if (cell.raw === null) return false;
    if (cell.formatted !== get_raw_cell_text(cell.raw)) return true;
    if (cell.bold || cell.italic || cell.underline || cell.strikethrough) return true;
    // A hyperlink alone deliberately does NOT flip the flag: link
    // styling is semantic and stays visible with formatting off.
    return !!cell.richText && rich_text_has_styles(cell.richText);
}
