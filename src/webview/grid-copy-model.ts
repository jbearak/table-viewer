import { keeps_stored_text, type StoredCellRestore } from '../stored-cell';
import { get_raw_cell_text } from '../cell-display';
import { rich_text_has_styles, type RichText } from '../cell-content';
import { cell_edit_base, literal_equals_intent } from '../cell-edit-model';
import type { RenderedCell } from '../data-source/interface';
import type { LoadedRow } from '../row-page-codec';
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
     * The effective row cap that was applied (the `max_rows` used, or the rows
     * that fit `max_bytes`). Travels with the result so the warning names the
     * real limit rather than the default.
     */
    rowCap: number;
    /**
     * At least one emitted row is the blank stand-in for a row too heavy to
     * post, so its cells were copied blank. Optional: only copies that check
     * for it (see `CopyLimits.is_withheld`) report it.
     */
    withheld?: boolean;
}

/** Additional options for the clipboard text. */
export interface CopyLimits {
    /** Included in the text and its byte budget, but not the data row cap. */
    readonly header?: readonly string[];
    /**
     * Stop before the row whose text would take the copy past this many UTF-8
     * bytes (at least one row is copied). For sheets whose row estimate came
     * from the file, where it can fall far short of the text.
     */
    readonly max_bytes?: number;
    /** Whether a display row is a blank stand-in for a withheld row. */
    readonly is_withheld?: (display_row: number) => boolean;
}

/**
 * Characters the copy's HTML flavor may take, past which a copy is written as
 * plain text only. Escaping can make it several times the text (an `&` is
 * five characters, a run of spaces alternates `&nbsp;`).
 */
export const MAX_COPY_HTML_CHARS = 32 * 1024 * 1024;

/**
 * Whether the HTML flavor of a copy of `values` could pass `budget`
 * characters, from an upper bound on what escaping each character takes
 * (see recordTextCopy), without building it.
 */
export function copy_html_over_budget(
    values: readonly (readonly string[])[],
    budget: number = MAX_COPY_HTML_CHARS,
): boolean {
    let chars = 0;
    for (const row of values) {
        chars += 9; // <tr></tr>
        for (const text of row) {
            chars += 9 + text.length; // <td></td>
            for (let i = 0; i < text.length; i++) {
                const code = text.charCodeAt(i);
                if (code === 0x26 || code === 0x0d) chars += 4; // &amp; &#13;
                else if (code === 0x3c || code === 0x3e) chars += 3; // &lt; &gt;
                else if (code === 0x20) chars += 5; // &nbsp;
                else if (code === 0x09) chars += 23; // four spaces
            }
            if (chars > budget) return true;
        }
    }
    return false;
}

/** UTF-8 bytes of `text`, as the clipboard will hold it. */
export function utf8_length(text: string): number {
    let bytes = text.length;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        // Two bytes below U+0800, three above; a surrogate pair is four.
        if (code >= 0x80) bytes += code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 1 : 2;
    }
    return bytes;
}

/** Tabs between fields and one newline between records, even for empty records. */
export function tsv_line_bytes(cells: readonly string[], has_previous: boolean): number {
    let bytes = Math.max(0, cells.length - 1) + (has_previous ? 1 : 0);
    for (const cell of cells) bytes += utf8_length(cell);
    return bytes;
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
    result: Pick<TsvResult, 'rowCapped' | 'nonResident' | 'rowCap' | 'withheld'> & {
        /** The copy was written as plain text, without its HTML flavor. Said
         *  only alongside another clause: on its own it loses no data. */
        readonly plainTextOnly?: boolean;
    },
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
    if (result.withheld) {
        clauses.push('rows too large to display were copied blank');
    }
    if (result.plainTextOnly && clauses.length > 0) {
        clauses.push('it was copied as plain text only, too large to carry formatting');
    }
    if (clauses.length === 0) {
        return null;
    }
    return `Copied data was clipped: ${clauses.join('; ')}.`;
}

/** XLSX keeps numeric precision even with Formatting on. Other formats
 * can have labels for numeric codes, so keep their usual display setting. */
type CopyFormatting = boolean | 'exceptNumbers';

export function copied_number_text(
    cell: RenderedCell | null | undefined,
    raw_numbers: boolean | undefined,
): string | undefined {
    return cell?.rawType === 'number' && (cell.copyRawNumber ?? raw_numbers) && cell.raw != null
        ? get_raw_cell_text(cell.raw) : undefined;
}

export function copied_cell_text(cell: RenderedCell, formatting: CopyFormatting): string {
    if (!formatting) return get_raw_cell_text(cell.raw);
    return copied_number_text(cell, formatting === 'exceptNumbers') ?? cell.formatted;
}

/**
 * Plain cells paste verbatim. A literal starting with = also needs that
 * treatment when styled, since Copy carries text without the Markdown.
 */
export function copied_text_is_literal(
    cell: RenderedCell | null | undefined,
    dirty: { readonly value: string; readonly valueRuns?: RichText } | undefined,
): boolean {
    if (literal_equals_intent(cell, dirty)) return true;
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
 * literal text, `"string"` as literal text from a cell that held a string,
 * which Save keeps a string (` 123 ` or `1e3` rather than a number). A
 * pending value is one when it carries runs or was itself pasted as one.
 */
export function copied_literal(
    cell: RenderedCell | null | undefined,
    dirty: { readonly value: string; readonly valueRuns?: RichText; readonly valueKind?: 't'; readonly storedValue?: StoredCellRestore } | undefined,
): true | 'string' | undefined {
    if (!copied_text_is_literal(cell, dirty)) return undefined;
    if (dirty !== undefined) return dirty.valueRuns !== undefined || keeps_stored_text(dirty) ? 'string' : true;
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
    get_row: (row: number) => LoadedRow | undefined,
    merge_index: MergeIndex,
    formatting: CopyFormatting,
    max_rows: number = DEFAULT_MAX_ROWS,
    /** Each emitted row's display row and cell texts, as they are joined. */
    on_row?: (display_row: number, cells: readonly string[]) => void,
    limits: CopyLimits = {},
): TsvResult {
    let non_resident = false;
    let withheld = false;
    let bytes = limits.max_bytes !== undefined && limits.header !== undefined
        ? tsv_line_bytes(limits.header, false) : 0;
    let byte_capped = false;
    const explicit_rows = selection.row_indices;
    const selected_row_count = explicit_rows === undefined
        ? selection.height
        : selection.row_count;
    const row_limit = Math.min(selected_row_count, max_rows);
    const cap_truncated = row_limit < selected_row_count;
    const row_iterator = explicit_rows?.[Symbol.iterator]();

    const lines = limits.header === undefined ? [] : [limits.header.join('\t')];
    const header_lines = lines.length;
    for (let r = 0; r < row_limit; r++) {
        const next_row = row_iterator?.next();
        if (next_row?.done) break;
        const abs_row = next_row ? next_row.value : selection.y! + r;
        const row = get_row(abs_row);
        const row_withheld = row !== undefined && limits.is_withheld?.(abs_row) === true;
        // The row's merges are found once, not once per copied cell.
        const covered = row === undefined ? undefined : merge_index.row_lookup(abs_row);
        const cells: string[] = [];
        let row_non_resident = false;
        for (const source_column of selection.source_columns) {
            if (row === undefined || covered === undefined) {
                row_non_resident = true;
                cells.push('');
                continue;
            }
            if (covered(source_column)) {
                cells.push('');
                continue;
            }
            const cell = row.cell(source_column) ?? null;
            if (cell === null) {
                cells.push('');
                continue;
            }
            cells.push(copied_cell_text(cell, formatting));
        }
        if (limits.max_bytes !== undefined) {
            const line_bytes = tsv_line_bytes(cells, lines.length > 0);
            if (r > 0 && bytes + line_bytes > limits.max_bytes) {
                byte_capped = true;
                break;
            }
            bytes += line_bytes;
        }
        non_resident ||= row_non_resident;
        withheld ||= row_withheld;
        on_row?.(abs_row, cells);
        lines.push(cells.join('\t'));
    }

    return {
        text: lines.join('\n'),
        rowCapped: cap_truncated || byte_capped,
        nonResident: non_resident,
        rowCap: byte_capped ? lines.length - header_lines : max_rows,
        ...(limits.is_withheld === undefined ? {} : { withheld }),
    };
}
