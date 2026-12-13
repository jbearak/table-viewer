import type { MergeRange } from './types';

const MEBIBYTE = 1024 * 1024;

export const MAX_WORKBOOK_FILE_BYTES = 256 * MEBIBYTE;
export const MAX_WORKBOOK_SHEETS = 64;
export const MAX_SHEET_ROWS = 1_000_000;
export const MAX_SHEET_COLUMNS = 256;
export const MAX_SHEET_MERGES = 10_000;
export const MAX_SHEET_HYPERLINKS = 65_530;
export const MAX_WORKBOOK_CELLS = 50_000_000;
/**
 * Total merged area (anchor plus covered cells) across a workbook. Merges are
 * kept as ranges, but the grid's renderer still materializes each merge's
 * cells, and drops any sheet's merges past the same 5M; one budget for the
 * whole workbook stops 64 sheets from multiplying that cost.
 */
export const MAX_WORKBOOK_MERGED_CELLS = 5_000_000;
export const MAX_WORKBOOK_FORMULAS = 100_000;
export const MAX_WORKBOOK_FORMULA_REFERENCES = 1_000_000;
export const MAX_WORKBOOK_FORMULA_RANGES = 100_000;
/** Excel formula body limit, excluding the normalized leading equals sign. */
export const MAX_XLSX_FORMULA_CHARACTERS = 8_192;
/** Excel's limit on the text a cell can hold, in UTF-16 code units. */
export const MAX_XLSX_CELL_TEXT_CHARACTERS = 32_767;
// Covers UTF-8 plus the standard/numeric XML entity spellings with margin,
// while bounding allocation before worksheet formula text is decoded.
export const MAX_XLSX_FORMULA_XML_BYTES = MAX_XLSX_FORMULA_CHARACTERS * 8;
export const MAX_CSV_ROWS = 1_000_000;
/**
 * Widest CSV/TSV the viewer opens: Excel's own column limit. Each row read
 * holds one slot per column, so without a cap an 8 MB line of commas makes a
 * single page of rows exhaust the host's heap.
 */
export const MAX_CSV_COLUMNS = 16_384;
/**
 * Longest single CSV/TSV field the viewer opens, in bytes. The grid holds a
 * field's whole text in one cell, which cost the window about 65 bytes per
 * character: a quote that never closes, swallowing the rest of a 170 MB
 * file, stalled it for minutes. Excel's own cell limit is 32,767 characters.
 */
export const MAX_CSV_FIELD_BYTES = 8 * MEBIBYTE;

/**
 * The append row ceiling for a delimited source.
 *
 * `MAX_SHEET_ROWS` describes a workbook container: it is what
 * `assert_safe_sheet_shape` enforces when an XLSX/XLS/DTA worksheet is opened.
 * A CSV or TSV file never passes that gate — its size is governed by the host's
 * lazy-load window (`MAX_CSV_ROWS`), which the "Load all rows" banner action
 * lifts outright — so a delimited append must not borrow a ceiling from a
 * format that is not involved.
 */
export const UNBOUNDED_SHEET_ROWS = Number.POSITIVE_INFINITY;

/**
 * The widest row index the pending-changes wire format admits.
 *
 * Row indices arriving from the webview are bounded to keep an untrusted
 * payload sane, not to enforce a container's shape. `MAX_SHEET_ROWS` was doing
 * both, which refused a legitimate append to a delimited source larger than a
 * workbook may be. The format's own ceiling is applied where the format is
 * known — see `append_row_ceiling_for` in the viewer controller.
 */
export const MAX_PENDING_ROW_INDEX = Number.MAX_SAFE_INTEGER;

export interface WorkbookBudget {
    total_cells: number;
    total_formulas: number;
    total_formula_references: number;
    total_formula_ranges: number;
    total_merged_cells: number;
    /**
     * Records collected for 3D references, which are charged to the
     * reference and range totals only when admitted after every sheet.
     */
    collected_3d_references: number;
    /** The ranges among `collected_3d_references`. */
    collected_3d_ranges: number;
    /** Additional range spellings cannot displace a later 3D record. */
    collected_supplemental_ranges: number;
    /**
     * Structured references among the charged totals. The formula graph keeps
     * one only while its sheet's Header Row is on, so pruning 3D records
     * leaves room for none of them.
     */
    structured_references: number;
    structured_ranges: number;
}

export class FileSizeLimitExceededError extends Error {
    constructor(
        readonly actualBytes: number,
        readonly limitBytes: number,
        /**
         * What opening the file would hold in memory, when that and not the
         * file's size is past the limit (an .xls of dense cells).
         */
        readonly estimatedOpenBytes?: number,
    ) {
        super(
            estimatedOpenBytes === undefined
                ? `File size exceeds the configured ${format_mebibytes(limitBytes)} MiB threshold.`
                : `Opening the file may take more memory than the configured ${format_mebibytes(limitBytes)} MiB threshold.`
        );
        this.name = 'FileSizeLimitExceededError';
    }
}

export function create_workbook_budget(): WorkbookBudget {
    return {
        total_cells: 0,
        total_formulas: 0,
        total_formula_references: 0,
        total_formula_ranges: 0,
        total_merged_cells: 0,
        collected_3d_references: 0,
        collected_3d_ranges: 0,
        collected_supplemental_ranges: 0,
        structured_references: 0,
        structured_ranges: 0,
    };
}

export function assert_safe_formula_cells(
    budget: WorkbookBudget,
    added: number,
): void {
    if (
        !Number.isSafeInteger(added)
        || added < 0
        || budget.total_formulas + added > MAX_WORKBOOK_FORMULAS
    ) {
        throw new Error(
            'Workbook has too many formulas to calculate safely '
            + `(max ${MAX_WORKBOOK_FORMULAS.toLocaleString()})`,
        );
    }
    budget.total_formulas += added;
}

export function assert_safe_formula_references(
    budget: WorkbookBudget,
    added: number,
): void {
    if (
        !Number.isSafeInteger(added)
        || added < 0
        || budget.total_formula_references + added > MAX_WORKBOOK_FORMULA_REFERENCES
    ) {
        throw new Error(
            'Workbook has too many formula references to open safely '
            + `(max ${MAX_WORKBOOK_FORMULA_REFERENCES.toLocaleString()})`,
        );
    }
    budget.total_formula_references += added;
}

export function assert_safe_formula_ranges(
    budget: WorkbookBudget,
    added: number,
): void {
    if (
        !Number.isSafeInteger(added)
        || added < 0
        || budget.total_formula_ranges + added > MAX_WORKBOOK_FORMULA_RANGES
    ) {
        throw new Error(
            'Workbook has too many formula ranges to index safely '
            + `(max ${MAX_WORKBOOK_FORMULA_RANGES.toLocaleString()})`,
        );
    }
    budget.total_formula_ranges += added;
}

/**
 * Charge one worksheet's merges against the workbook budget, refusing
 * overlapping ranges (Excel reports those as corruption). `merges` must be
 * normalized: start <= end on both axes, clamped to the sheet.
 */
export function assert_safe_merge_ranges(
    budget: WorkbookBudget,
    merges: readonly MergeRange[],
): void {
    // Sweep down the rows. Disjoint merges sharing a row are at most one per
    // column wide, so the active list stays at most a sheet's width until the
    // first overlap, which ends the scan.
    const by_start = [...merges].sort((a, b) => a.startRow - b.startRow);
    let active: MergeRange[] = [];
    for (const m of by_start) {
        active = active.filter((other) => other.endRow >= m.startRow);
        for (const other of active) {
            if (other.startCol <= m.endCol && m.startCol <= other.endCol) {
                throw new Error(
                    'Worksheet has overlapping merged ranges, which Excel treats as a corrupt file',
                );
            }
        }
        active.push(m);
    }
    let area = 0;
    for (const m of merges) area += (m.endRow - m.startRow + 1) * (m.endCol - m.startCol + 1);
    if (budget.total_merged_cells + area > MAX_WORKBOOK_MERGED_CELLS) {
        throw new Error(
            'Workbook has too many merged cells to open safely '
            + `(max ${MAX_WORKBOOK_MERGED_CELLS.toLocaleString()})`,
        );
    }
    budget.total_merged_cells += area;
}

/** Reject formula text that Excel cannot represent before dependency parsing. */
export function assert_safe_xlsx_formula_text(value: string): void {
    const body_length = value.startsWith('=') ? value.length - 1 : value.length;
    if (body_length > MAX_XLSX_FORMULA_CHARACTERS) {
        throw new Error(
            'Formula exceeds Excel\'s maximum length '
            + `(${MAX_XLSX_FORMULA_CHARACTERS.toLocaleString()} characters)`,
        );
    }
}

/** Reject cell text longer than Excel's documented limit of 32,767 characters per cell. */
export function assert_safe_xlsx_cell_text_length(length: number): void {
    if (length > MAX_XLSX_CELL_TEXT_CHARACTERS) {
        throw new Error(
            'Cell text exceeds Excel\'s maximum length '
            + `(${MAX_XLSX_CELL_TEXT_CHARACTERS.toLocaleString()} characters)`,
        );
    }
}

/** Bound hostile entity-heavy formula markup before UTF-8/XML expansion. */
export function assert_safe_xlsx_formula_xml_bytes(byte_length: number): void {
    if (
        !Number.isSafeInteger(byte_length)
        || byte_length < 0
        || byte_length > MAX_XLSX_FORMULA_XML_BYTES
    ) {
        throw new Error('Formula XML encoding exceeds the safe length limit');
    }
}

/** The configured file-size limit (`maxFileSizeMiB`) in bytes. */
export function file_size_limit_bytes(max_mib: number): number {
    return max_mib * MEBIBYTE;
}

export function assert_safe_file_size(size: number, max_mib?: number): void {
    const limit = max_mib !== undefined
        ? file_size_limit_bytes(max_mib)
        : MAX_WORKBOOK_FILE_BYTES;
    if (size > limit) {
        throw new FileSizeLimitExceededError(size, limit);
    }
}

export function assert_safe_sheet_count(sheet_count: number): void {
    if (sheet_count > MAX_WORKBOOK_SHEETS) {
        throw new Error(
            `Workbook has too many sheets to open safely (max ${MAX_WORKBOOK_SHEETS})`
        );
    }
}

export function assert_safe_sheet_shape(
    budget: WorkbookBudget,
    row_count: number,
    col_count: number,
    merge_count: number
): void {
    if (row_count > MAX_SHEET_ROWS) {
        throw new Error(
            `Worksheet has too many rows to open safely (max ${MAX_SHEET_ROWS})`
        );
    }

    if (col_count > MAX_SHEET_COLUMNS) {
        throw new Error(
            `Worksheet has too many columns to open safely (max ${MAX_SHEET_COLUMNS})`
        );
    }

    if (merge_count > MAX_SHEET_MERGES) {
        throw new Error(
            `Worksheet has too many merged ranges to open safely (max ${MAX_SHEET_MERGES})`
        );
    }

    const sheet_cells = row_count * col_count;
    if (budget.total_cells + sheet_cells > MAX_WORKBOOK_CELLS) {
        throw new Error(
            `Workbook is too large to render safely (max ${MAX_WORKBOOK_CELLS.toLocaleString()} cells)`
        );
    }

    budget.total_cells += sheet_cells;
}

function format_mebibytes(bytes: number): string {
    const mebibytes = bytes / MEBIBYTE;
    return String(Math.round(mebibytes * 10) / 10);
}
