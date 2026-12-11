import { get_raw_cell_text } from '../cell-display';
import { rich_text_has_styles, type RichText } from '../cell-content';
import { cell_edit_base } from '../cell-edit-model';
import type { RenderedCell } from '../data-source/interface';
import type { DisplayRowInterval } from '../types';
import { xlsx_edit_writes_formula } from '../xlsx-cell-value';
import type { MergeIndex } from './merge-index';

export function* display_row_indices(
    intervals: readonly DisplayRowInterval[],
): Generator<number> {
    for (const interval of intervals) {
        for (let row = interval.start; row <= interval.end; row++) yield row;
    }
}

/** Display-row selection paired with its ordered canonical source columns. */
export type CopySelection = ({
    y: number;
    height: number;
    row_indices?: never;
    row_count?: never;
} | {
    y?: never;
    height?: never;
    row_indices: Iterable<number>;
    row_count: number;
}) & {
    source_columns: readonly number[];
};

export interface TsvResult {
    /** Tab/newline-joined cell text for the clipboard. */
    text: string;
    /**
     * The selection had more rows than `max_rows`, so trailing rows were
     * dropped entirely.
     */
    rowCapped: boolean;
    /**
     * At least one emitted row's page wasn't resident, so that row was written
     * as blank columns. Independent of `rowCapped`: a copy can hit both at once
     * (some emitted rows blank *and* trailing rows dropped), and both are
     * reported because they describe different damage to the clipboard data.
     */
    nonResident: boolean;
    /**
     * The effective row cap that was applied (the `max_rows` used). Travels with
     * the result so the warning names the real limit rather than the default.
     */
    rowCap: number;
}

/** Default cap so a runaway "select all" copy can't blow up the clipboard. */
export const DEFAULT_MAX_ROWS = 100_000;
/**
 * Whole-sheet copies are also bounded by cell count. A row-only limit is not
 * meaningful for very wide data: 100,000 rows x 5,972 columns would attempt to
 * materialize nearly 600 million cells before writing the clipboard.
 */
export const DEFAULT_MAX_CELLS = 1_000_000;
/** Approximate encoded-data budget for one clipboard serialization. */
export const DEFAULT_MAX_COPY_SOURCE_BYTES = 32 * 1024 * 1024;

/** Maximum whole-sheet rows that fit both the row and total-cell copy caps. */
export function max_copy_rows_for_columns(
    column_count: number,
    max_rows = DEFAULT_MAX_ROWS,
    max_cells = DEFAULT_MAX_CELLS,
    estimated_row_bytes = 0,
    max_source_bytes = DEFAULT_MAX_COPY_SOURCE_BYTES,
): number {
    if (!Number.isFinite(column_count) || column_count <= 0) return 0;
    const columns = Math.max(1, Math.floor(column_count));
    const byte_rows = estimated_row_bytes > 0
        ? Math.max(1, Math.floor(max_source_bytes / estimated_row_bytes))
        : max_rows;
    return Math.min(
        max_rows,
        Math.max(1, Math.floor(max_cells / columns)),
        byte_rows,
    );
}

/**
 * Builds a user-facing warning explaining why a copied selection was clipped,
 * or null when nothing was clipped. When both clip conditions apply they are
 * both surfaced, since each describes a distinct problem with the copied data.
 * Pure so it can be unit-tested and reused by the host message-surfacing path.
 */
export function copy_truncation_message(
    result: Pick<TsvResult, 'rowCapped' | 'nonResident' | 'rowCap'>,
): string | null {
    const clauses: string[] = [];
    if (result.rowCapped) {
        clauses.push(
            `only the first ${result.rowCap.toLocaleString(
                'en-US',
            )} rows of the selection were copied (copy limit)`,
        );
    }
    if (result.nonResident) {
        clauses.push(
            'rows beyond the loaded range were blank — scroll through the selection to load it, then copy again',
        );
    }
    if (clauses.length === 0) {
        return null;
    }
    return `Copied data was clipped: ${clauses.join('; ')}.`;
}

/**
 * The text Copy writes for a loaded cell: what it displays with Formatting on,
 * its raw value with Formatting off. A paste compares against this to tell
 * the cell's own copied text from a new value (see GridShell's paste path).
 */
export function copied_cell_text(cell: RenderedCell, show_formatting: boolean): string {
    return show_formatting ? cell.formatted : get_raw_cell_text(cell.raw);
}

/**
 * Whether the text Copy writes for a cell is its literal value: a plain string
 * with no formula and no formatting, pending or loaded. A paste of it must
 * not read asterisks or underscores in it as Markdown. Formatting is what the
 * editor treats as rich (see cell_edit_base): runs, or a whole-cell style.
 */
export function copied_text_is_literal(
    cell: RenderedCell | null | undefined,
    dirty: { readonly value: string; readonly valueRuns?: RichText } | undefined,
): boolean {
    if (dirty !== undefined) {
        // Explicit unstyled runs are how a literal string is kept (see
        // literal_cell_edit), so they are literal too.
        return !xlsx_edit_writes_formula(dirty.value, dirty.valueRuns?.runs)
            && (dirty.valueRuns === undefined || !rich_text_has_styles(dirty.valueRuns));
    }
    if (cell == null) return true;
    if (cell.formula !== undefined) return false;
    const base = cell_edit_base(cell);
    return base.rich === undefined || !rich_text_has_styles(base.rich);
}

/**
 * How a copied cell's text pastes: `undefined` as editor text, `true` as its
 * literal text, `"string"` as literal text from a cell that held a string.
 * The `"string"` marker only records that; saving such a paste as text
 * (` 123 ` or `00123` rather than a number) is a follow-up.
 */
export function copied_literal(
    cell: RenderedCell | null | undefined,
    dirty: { readonly value: string; readonly valueRuns?: RichText } | undefined,
): true | 'string' | undefined {
    if (!copied_text_is_literal(cell, dirty)) return undefined;
    if (dirty !== undefined) return dirty.valueRuns !== undefined ? 'string' : true;
    return cell?.rawType === 'string' ? 'string' : true;
}

/**
 * Serializes selected display rows and an explicit ordered source-column list to
 * TSV. The source list may be non-contiguous; its order is the clipboard order.
 *
 * - Merge-hidden cells emit empty strings; the merge anchor keeps its text.
 * - Rows whose page isn't resident (`get_row` returns undefined) emit blank
 *   columns and set `nonResident`.
 * - The row count is capped at `max_rows`; exceeding it sets `rowCapped`.
 */
export function format_selection_tsv(
    selection: CopySelection,
    get_row: (row: number) => (RenderedCell | null)[] | undefined,
    merge_index: MergeIndex,
    show_formatting: boolean,
    max_rows: number = DEFAULT_MAX_ROWS,
    /** Each emitted row's display row and cell texts, as they are joined. */
    on_row?: (display_row: number, cells: readonly string[]) => void,
): TsvResult {
    let non_resident = false;
    const explicit_rows = selection.row_indices;
    const selected_row_count = explicit_rows === undefined
        ? selection.height
        : selection.row_count;
    const row_limit = Math.min(selected_row_count, max_rows);
    const cap_truncated = row_limit < selected_row_count;
    const row_iterator = explicit_rows?.[Symbol.iterator]();

    const lines: string[] = [];
    for (let r = 0; r < row_limit; r++) {
        const next_row = row_iterator?.next();
        if (next_row?.done) break;
        const abs_row = next_row ? next_row.value : selection.y! + r;
        const row = get_row(abs_row);
        // The row's merges are found once, not once per copied cell.
        const covered = row === undefined ? undefined : merge_index.row_lookup(abs_row);
        const cells: string[] = [];
        for (const source_column of selection.source_columns) {
            if (row === undefined || covered === undefined) {
                non_resident = true;
                cells.push('');
                continue;
            }
            if (covered(source_column)) {
                cells.push('');
                continue;
            }
            const cell = row[source_column] ?? null;
            if (cell === null) {
                cells.push('');
                continue;
            }
            cells.push(copied_cell_text(cell, show_formatting));
        }
        on_row?.(abs_row, cells);
        lines.push(cells.join('\t'));
    }

    return {
        text: lines.join('\n'),
        rowCapped: cap_truncated,
        nonResident: non_resident,
        rowCap: max_rows,
    };
}
