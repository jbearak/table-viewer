// Shared cell-fill helpers used by BOTH the .xlsx and .xls parsers.
//
// Both formats parse a worksheet into the same sparse "working set" shape —
// a Map of non-blank cells keyed "r:c", a Set of merge-covered (non-anchor)
// keys, plus row/col dimensions. This module is the SINGLE place that encodes:
//   - the null/blank resolution rule (`cell_at`)
//   - the raw normalization (`raw === null -> ''`, else `String(raw)`)
//   - direct-to-sink population (`fill_store`) that avoids the dense
//     (CellData|null)[][] intermediate
//   - the legacy densification (`densify`) kept for back-compat callers
//   - the workbook-level hasFormatting computation (`working_has_formatting`)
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
 * `cells` holds only the non-blank cells that appeared in the source; `merged_cells`
 * holds the "r:c" keys covered by (but not anchoring) a merge. Both the .xlsx and
 * .xls parsers produce this exact shape.
 */
export interface WorkingSet {
    hyperlinkRanges?: SheetMeta['hyperlinkRanges'];
    cells: Map<string, CellData>;
    /**
     * The cells a merge covers without anchoring: either their "r:c" keys, or
     * a range lookup that never expands the merges (see `MergeIndex`).
     */
    merged_cells: ReadonlySet<string> | MergeCoverage;
    row_count: number;
    col_count: number;
}

/** Answers whether a merge covers (row, col) other than as its anchor. */
export interface MergeCoverage {
    is_covered(row: number, col: number): boolean;
    /** `is_covered` for one row, cheaper per column than asking each time. */
    row_lookup?(row: number): (col: number) => boolean;
}

/** Whether a merge covers each column of row `r`, looked up for the row once. */
function row_coverage(working: WorkingSet, r: number): (c: number) => boolean {
    const merged = working.merged_cells;
    if ('is_covered' in merged) {
        return merged.row_lookup?.(r) ?? ((c) => merged.is_covered(r, c));
    }
    return (c) => merged.has(`${r}:${c}`);
}

function is_merge_covered(working: WorkingSet, r: number, c: number, key?: string): boolean {
    const merged = working.merged_cells;
    return 'is_covered' in merged
        ? merged.is_covered(r, c)
        : merged.has(key ?? `${r}:${c}`);
}

/** The (row, col) of a working-set "r:c" key. */
function key_row(key: string): number {
    return Number(key.slice(0, key.indexOf(':')));
}

function key_col(key: string): number {
    return Number(key.slice(key.indexOf(':') + 1));
}

/**
 * A minimal builder seam: anything that can be sized by (rows, cols) and accept
 * `set(r, c, cell)` calls. ColumnarStore.Builder satisfies this structurally.
 */
export interface CellSink {
    set(r: number, c: number, cell: RenderedCell | null): void;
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

/**
 * The result of a streaming parse: per-sheet fill seams plus the workbook-level
 * hasFormatting flag and any warnings. Shared by both format parsers.
 */
export interface StreamingWorkbook {
    sheets: StreamingSheet[];
    hasFormatting: boolean;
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
    const key = `${r}:${c}`;
    if (is_merge_covered(working, r, c, key)) return null;
    return working.cells.get(key) ?? { raw: null, formatted: '', bold: false, italic: false };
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
    const rendered: RenderedCell = {
        raw: cell.raw === null ? '' : String(cell.raw),
        formatted: cell.formatted,
        ...(cell.formula !== undefined ? { formula: cell.formula } : {}),
        ...(cell.formulaResultPending ? { formulaResultPending: true as const } : {}),
        ...(cell.numericRaw !== undefined
            ? { numericRaw: cell.numericRaw }
            : {}),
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
 * Write only the populated rows of `working` into a {@link SparseCellSink}: each
 * present, uncovered cell, then the blank or covered remainder of its row. The
 * same cell_at rule as {@link fill_store}, restricted to those rows; the work
 * is the populated rows times the columns, never the whole extent.
 *
 * Cells are grouped by row first, so each row's merges are looked up once:
 * asking the merge index per cell or per column walked every merge on the row
 * each time, and 255 one-column merges over 19,600 rows cost ~1.3e9 steps.
 */
function fill_present(working: WorkingSet, sink: SparseCellSink): void {
    const { row_count, col_count, cells } = working;
    // Counting sort of the cells by row: row r's cells sit at [row_start[r], row_start[r + 1]).
    // A cell outside the declared extent is dropped, as the dense fill (which
    // only visits the extent) drops it; an .xls DIMENSION can understate it.
    const inside = (key: string) => key_row(key) < row_count && key_col(key) < col_count;
    const row_start = new Int32Array(row_count + 1);
    for (const key of cells.keys()) if (inside(key)) row_start[key_row(key) + 1]++;
    for (let r = 0; r < row_count; r++) row_start[r + 1] += row_start[r];
    const next = row_start.slice(0, row_count);
    const cell_col = new Int32Array(row_start[row_count]);
    const cell_data: CellData[] = new Array(row_start[row_count]);
    for (const [key, cell] of cells) {
        if (!inside(key)) continue;
        const at = next[key_row(key)]++;
        cell_col[at] = key_col(key);
        cell_data[at] = cell;
    }
    // A row is populated when it holds a cell no merge covers.
    const uncovered = new Uint8Array(cell_col.length);
    const populated_rows: number[] = [];
    for (let r = 0; r < row_count; r++) {
        if (row_start[r] === row_start[r + 1]) continue;
        const covered = row_coverage(working, r);
        let any = false;
        for (let at = row_start[r]; at < row_start[r + 1]; at++) {
            if (covered(cell_col[at])) continue;
            uncovered[at] = 1;
            any = true;
        }
        if (any) populated_rows.push(r);
    }
    const populated = Int32Array.from(populated_rows);
    sink.rows(populated);
    const written = new Uint8Array(col_count);
    for (const r of populated) {
        written.fill(0);
        for (let at = row_start[r]; at < row_start[r + 1]; at++) {
            if (uncovered[at] === 0) continue;
            sink.set(r, cell_col[at], render_cell(cell_data[at]));
            written[cell_col[at]] = 1;
        }
        const covered = row_coverage(working, r);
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
    working: WorkingSet,
    merges: MergeRange[],
    worksheetId?: string,
    formulaDependencies?: PackedFormulaDependencies,
    structuredFormulaReferences?: PackedStructuredFormulaReferences,
    formulaCells?: PackedFormulaCells,
    pendingFormulaCells?: PackedPendingFormulaCells,
    optionalFormulaDependencies?: PackedFormulaDependencies,
): StreamingSheet {
    let pending: WorkingSet | null = working;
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
            fill_store(pending, sink);
            pending = null;
        },
        fill_present(sink: SparseCellSink): void {
            if (!pending) throw new Error('StreamingSheet.fill called after its working-set was released');
            fill_present(pending, sink);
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

/**
 * Compute the workbook-level hasFormatting flag directly from sheet working sets,
 * without densifying. Number-format recipes count even on currently blank or
 * visually unchanged cells because they can change how the next edit paints.
 * Merged-covered cells remain excluded because densification removes them.
 */
export function working_has_formatting(workings: WorkingSet[]): boolean {
    for (const working of workings) {
        // Formatting is checked before coverage, and coverage is looked up once
        // per row, one row at a time: asking per cell walked every merge on the
        // row each time.
        const candidates = new Map<number, number[]>();
        for (const [key, cell] of working.cells) {
            if (!cell_has_formatting(cell)) continue;
            const r = key_row(key);
            const columns = candidates.get(r);
            if (columns === undefined) candidates.set(r, [key_col(key)]);
            else columns.push(key_col(key));
        }
        for (const [r, columns] of candidates) {
            const covered = row_coverage(working, r);
            // Covered cells are densified to null, so their formatting is gone.
            if (columns.some((c) => !covered(c))) return true;
        }
    }
    return false;
}
