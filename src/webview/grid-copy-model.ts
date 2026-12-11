import { get_raw_cell_text } from '../cell-display';
import { rich_text_has_styles, type RichText } from '../cell-content';
import { cell_edit_base } from '../cell-edit-model';
import type { RenderedCell } from '../data-source/interface';
import type { DisplayRowInterval } from '../types';
import { xlsx_edit_writes_formula } from '../xlsx-cell-value';
import type { CopyBuffer } from './glide-data-grid/data-editor/copy-paste';
import { unquote } from './glide-data-grid/data-editor/data-editor-fns';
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
        return dirty.valueRuns === undefined && !xlsx_edit_writes_formula(dirty.value, undefined);
    }
    if (cell == null) return true;
    if (cell.formula !== undefined) return false;
    const base = cell_edit_base(cell);
    return base.rich === undefined || !rich_text_has_styles(base.rich);
}

/**
 * Where each cell of a text copy came from, so a paste of that same text can
 * be told apart from someone else's text that happens to match a cell. Copy
 * writes text only, with no HTML to carry this.
 */
export interface TextCopyRecord {
    readonly text: string;
    readonly source: string;
    readonly operationId: string;
    /** Per copied row: its display row and source row (undefined: not a source row). */
    readonly rows: readonly { readonly displayRow: number; readonly sourceRow: number | undefined }[];
    /** Per copied column: its display column and source column (undefined: a Pending Column). */
    readonly columns: readonly { readonly displayColumn: number; readonly sourceColumn: number | undefined }[];
    /** Row-major: 1 where the cell's copied text is literal (see copied_text_is_literal). */
    readonly literal: Uint8Array;
}

/**
 * The paste buffer for `text` when it is exactly the recorded copy: the cells
 * the plain-text reader makes of it, each carrying the clipboard identity of
 * the cell it was copied from. Undefined when the text is anything else, or
 * when the reader would not split it into the copied rectangle (a copied
 * value holding a tab, a line break, or a leading quote).
 */
export function text_copy_buffer(
    record: TextCopyRecord | null | undefined,
    text: string,
): CopyBuffer | undefined {
    if (!record || text.replace(/\r\n/g, '\n') !== record.text) return undefined;
    const cells = unquote(text);
    const width = record.columns.length;
    // The reader gives a one-column copy ending in a blank cell an empty last
    // row; the buffer keeps that row empty, as the plain paste would.
    if (
        cells.length !== record.rows.length
        || cells.some((row, r) => row.length !== width
            && !(width === 1 && row.length === 0 && r === cells.length - 1))
    ) {
        return undefined;
    }
    return cells.map((row, r) => row.map((cell, c) => {
        const { displayRow, sourceRow } = record.rows[r];
        const { displayColumn, sourceColumn } = record.columns[c];
        if (sourceRow === undefined || sourceColumn === undefined) return cell;
        return {
            ...cell,
            clipboardData: {
                source: record.source,
                location: [sourceColumn, sourceRow] as const,
                gridLocation: [displayColumn, displayRow] as const,
                rowIdentity: { kind: 'source' as const, sourceRow },
                ...(record.literal[r * width + c] === 1 ? { literal: true as const } : {}),
                action: 'copy' as const,
                operationId: record.operationId,
            },
        };
    }));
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
        lines.push(cells.join('\t'));
    }

    return {
        text: lines.join('\n'),
        rowCapped: cap_truncated,
        nonResident: non_resident,
        rowCap: max_rows,
    };
}
