import {
    read_source_columns,
    type DataSource,
    type RenderedCell,
} from './data-source/interface';
import { header_name_key, sheet_name_key } from './sheet-name-key';
import {
    UNKNOWN_XLSX_FORMULA_RESULT,
    a1_formula_reference_at,
    type A1FormulaReference,
    formula_ref_error_count,
    is_xlsx_formula_text,
    structured_formula_reference_at,
} from './xlsx-formula';
import { cell_date_serial, display_date_to_serial, number_format_is_date } from './spreadsheet-format';
import {
    classify_xlsx_cell_value,
    fits_excel_number_precision,
    is_text_number_format,
    iso_to_serial,
    xlsx_runs_require_inline_string,
} from './xlsx-cell-value';
import type { RichTextRun } from './cell-content';
import { cell_whole_style } from './cell-edit-model';
import {
    formula_anchor_context,
    formula_anchor_workbook,
    prospective_column_count,
    prospective_row_count,
    prospective_row_of,
    unrenderable_formula_reason,
    type FormulaAnchorWorkbook,
    type UnrenderableFormulaReason,
} from './formula-anchor-layout';
import { render_formula, type FormulaAnchors } from './formula-anchors';
import {
    MAX_PENDING_APPENDED_ROWS,
    MAX_PENDING_ROW_ID_LENGTH,
    own_column_layout,
    own_formula_anchors,
    own_row_layout,
    type PendingRowId,
} from './pending-changes';
import {
    validate_column_layout,
    validate_row_layout,
    type ColumnLayout,
    type RowLayout,
} from './worksheet-layout';
import { output_walk_budget } from './formula-output-readers';
import { formula_graph_of, type WorkbookFormulaImpact } from './formula-dependencies';
import { FormulaRangeMemo, type RangeTotal } from './formula-range-memo';
import { reads_grouped_output, spill_formula, spill_origin, table_owner } from './xlsx-formula-cache';
import { is_plain_record } from './plain-record';

const MAX_RANGE_CELLS_PER_READ = 8_192;
const MAX_RANGE_COLUMNS_PER_READ = 256;
/** A range at least this tall shares what it reads with later ranges, unless it is wider than one read. */
const MIN_SHARED_RANGE_ROWS = 32;
/** Rows a shared range reads first, before it knows how far it will get. */
const FIRST_SHARED_READ_ROWS = 64;
const PARSER_WORK_PER_CHECKPOINT = 1_024;
const EDITS_PER_CHECKPOINT = 8_192;
// Excel's documented formula-text limit, plus the editor's leading '='.
const MAX_CALCULATED_FORMULA_LENGTH = 8_193;
// A save runs on the extension host. Keep its cache-refresh fallback below one
// broad event-loop stall; formulas left unfinished have their stale caches
// removed and Excel recalculates them when the saved workbook opens.
const MAX_SYNCHRONOUS_CALCULATION_WORK = 262_144;
const CALCULATION_WORK_EXHAUSTED = Symbol('calculation-work-exhausted');
const NESTED_TOO_DEEP = Symbol('nested-too-deep');
// Formulas, parentheses, calls and signs evaluated inside one another each take
// native stack. Past this many, the next formula starts on a stack of its own
// and the outer ones wait.
const MAX_NESTING_PER_STACK = 128;
// Stacks waiting at once, about 15 MB, and cells their formulas have read and
// not yet added, about 25 MB. Past either, the outermost stack is dropped and
// its formulas run again.
const MAX_WAITING_STACKS = 64;
const MAX_WAITING_CELLS = 131_072;

export interface FormulaCalculationAddress {
    readonly sheetIndex: number;
    readonly row: number;
    readonly column: number;
}

export interface FormulaCalculationEdit extends FormulaCalculationAddress {
    readonly value: string;
    /** An explicit text or numeric value, where the typed-input rule alone would change its type. */
    readonly valueKind?: 't' | 'n';
    /** Exact classification chosen by the eventual XLSX writer. */
    readonly writesFormula: boolean;
    readonly runs?: readonly RichTextRun[];
    /** Stored Formula Anchors of a formula edit; rendered only when the request carries `layouts`. */
    readonly formulaAnchors?: FormulaAnchors;
}

/**
 * One worksheet's Worksheet Layout, as the calculator reads it. When a request
 * carries layouts, every address in it is prospective: the 0-based row and
 * column the cell will occupy after save, as the grid displays it.
 */
export interface FormulaCalculationLayout {
    /** H: the Header Row's 1-based number, or 0 without one. */
    readonly bodyStart: number;
    /** Absent means the source layout. */
    readonly rowLayout?: RowLayout;
    /** Absent means the source layout. */
    readonly columnLayout?: ColumnLayout;
    /** Live Pending Appended Rows, in `createdOrder`. */
    readonly band: readonly PendingRowId[];
    /** Source rows of Pending Tail Removals. */
    readonly tailRemovedSourceRows?: readonly number[];
}

const LAYOUT_KEYS = new Set(['bodyStart', 'rowLayout', 'columnLayout', 'band', 'tailRemovedSourceRows']);

function own_formula_calculation_layout(
    value: unknown,
    sheet: { readonly sourceRowCount: number; readonly columnCount: number },
): FormulaCalculationLayout | undefined {
    if (!is_plain_record(value) || Object.keys(value).some((key) => !LAYOUT_KEYS.has(key))) return undefined;
    const whole = (entry: unknown, minimum: number, maximum: number): entry is number =>
        Number.isSafeInteger(entry) && (entry as number) >= minimum && (entry as number) <= maximum;
    if (!whole(value.bodyStart, 0, sheet.sourceRowCount)) return undefined;
    const body_start = value.bodyStart;
    if (
        !Array.isArray(value.band)
        || value.band.length > MAX_PENDING_APPENDED_ROWS
        || value.band.some((id) => typeof id !== 'string' || id.length === 0
            || id.length > MAX_PENDING_ROW_ID_LENGTH)
        || new Set(value.band).size !== value.band.length
    ) return undefined;
    const band = Object.freeze([...value.band as string[]]);
    const tail = value.tailRemovedSourceRows;
    if (tail !== undefined && (
        !Array.isArray(tail)
        || tail.length > MAX_PENDING_APPENDED_ROWS
        || tail.some((row) => !whole(row, body_start, sheet.sourceRowCount - 1))
    )) return undefined;
    let rowLayout: RowLayout | undefined;
    if (value.rowLayout !== undefined) {
        rowLayout = own_row_layout(value.rowLayout);
        const discarded = new Set(rowLayout.discardedPendingRows.map((row) => row.id));
        let created = rowLayout.discardedPendingRows.reduce(
            (maximum, row) => Math.max(maximum, row.createdOrder + 1), 0);
        const inserted = rowLayout.runs.flatMap((run) => run.kind === 'pending'
            ? run.ids.filter((id) => !discarded.has(id))
            : []);
        const error = validate_row_layout(rowLayout, {
            bodyStart: body_start,
            bodyRowCount: sheet.sourceRowCount - body_start,
            pendingRows: [
                ...inserted.map((id) => ({ id, origin: 'insert' as const, createdOrder: created++ })),
                ...band.map((id) => ({ id, createdOrder: created++ })),
            ],
            mintedAsInsert: () => true,
        });
        if (error !== undefined) return undefined;
    }
    let columnLayout: ColumnLayout | undefined;
    if (value.columnLayout !== undefined) {
        columnLayout = own_column_layout(value.columnLayout);
        const discarded = new Set(columnLayout.discardedPendingColumns.map((column) => column.id));
        let created = columnLayout.discardedPendingColumns.reduce(
            (maximum, column) => Math.max(maximum, column.createdOrder + 1), 0);
        const error = validate_column_layout(columnLayout, {
            sourceColumnCount: sheet.columnCount,
            pendingColumns: columnLayout.columns.flatMap((column) =>
                column.kind === 'pending' && !discarded.has(column.pendingColumnId)
                    ? [{ id: column.pendingColumnId, createdOrder: created++ }]
                    : []),
        });
        if (error !== undefined) return undefined;
    }
    return Object.freeze({
        bodyStart: body_start,
        ...(rowLayout === undefined ? {} : { rowLayout }),
        ...(columnLayout === undefined ? {} : { columnLayout }),
        band,
        ...(tail === undefined ? {} : { tailRemovedSourceRows: Object.freeze([...tail as number[]]) }),
    });
}

/**
 * Own the layouts of a calculation request from the wire, one per worksheet,
 * each checked against its worksheet; `undefined` when any is malformed.
 */
export function own_formula_calculation_layouts(
    value: unknown,
    sheets: readonly { readonly sourceRowCount: number; readonly columnCount: number }[],
): readonly FormulaCalculationLayout[] | undefined {
    if (!Array.isArray(value) || value.length !== sheets.length) return undefined;
    try {
        const owned = value.map((entry, index) => own_formula_calculation_layout(entry, sheets[index]));
        return owned.every((entry) => entry !== undefined)
            ? Object.freeze(owned as FormulaCalculationLayout[])
            : undefined;
    } catch {
        return undefined;
    }
}

/** Whether every edit's Formula Anchors, when present, are valid for its value. */
export function formula_calculation_edit_anchors_valid(
    edits: readonly FormulaCalculationEdit[],
): boolean {
    return edits.every((edit) => edit.formulaAnchors === undefined
        || own_formula_anchors(edit.formulaAnchors, edit.value) !== undefined);
}

export type FormulaCalculationError =
    | 'unsupported function'
    | 'parse error'
    /** The formula holds `#REF!`: something it referred to was deleted. */
    | 'invalid reference'
    | 'cycle'
    | 'numeric error'
    | 'unknown column'
    | 'ambiguous column'
    | 'Header Row is off'
    | 'row outside worksheet body'
    | 'range cannot be displayed'
    /** A construct no layout change can adjust touches a worksheet with one. */
    | UnrenderableFormulaReason;

/** A calculation always settles as either a numeric value or a specific failure. */
export type FormulaCalculationResult = FormulaCalculationAddress & (
    | { readonly value: string; readonly error?: never }
    | { readonly value?: never; readonly error: FormulaCalculationError }
);

export interface FormulaCalculationRequest {
    readonly edits: readonly FormulaCalculationEdit[];
    readonly targets: readonly FormulaCalculationAddress[];
    /** Final worksheet extents while structural edits are still provisional. */
    readonly prospectiveRowCounts?: readonly number[];
    /** Physical rows whose old cells must read as blank before replacement edits apply. */
    readonly removedRows?: readonly {
        readonly sheetIndex: number;
        readonly row: number;
    }[];
    /**
     * One layout per worksheet. When present, every address is prospective,
     * formulas render from their anchors for these layouts before they are
     * evaluated, and `prospectiveRowCounts` and `removedRows` are ignored:
     * removed rows and columns have no prospective address, so they are not
     * addressable.
     */
    readonly layouts?: readonly FormulaCalculationLayout[];
}

export interface FormulaCalculationSchedule {
    /** Stop before doing more source reads when this request has become stale. */
    readonly isCancelled: () => boolean;
    /** Scheduling seam used by the host and deterministic unit tests. */
    readonly yieldControl?: () => Promise<void>;
    /** Maximum wall-clock work between scheduling points. */
    readonly workSliceMs?: number;
}

/**
 * Yields nothing to let other work run, or a formula nested too deeply to be
 * evaluated here, and goes on once that formula's value is in the memo.
 */
type CalculationSteps<T> = Generator<FormulaCalculationAddress | void, T, void>;

type Scalar =
    | { readonly kind: 'number'; readonly value: number }
    | { readonly kind: 'boolean'; readonly value: 0 | 1 }
    | { readonly kind: 'blank' }
    | { readonly kind: 'text'; readonly value: string }
    | { readonly kind: 'unknown'; readonly error: FormulaCalculationError };

interface RangeValue {
    readonly kind: 'range';
    readonly sheetIndex: number;
    readonly firstRow: number;
    readonly firstColumn: number;
    readonly lastRow: number;
    readonly lastColumn: number;
}

type FormulaValue = Scalar | RangeValue;

const PARSE_ERROR: Scalar = Object.freeze({ kind: 'unknown', error: 'parse error' });
const UNSUPPORTED_FUNCTION: Scalar = Object.freeze({
    kind: 'unknown', error: 'unsupported function',
});
const INVALID_REFERENCE: Scalar = Object.freeze({ kind: 'unknown', error: 'invalid reference' });
const CYCLE: Scalar = Object.freeze({ kind: 'unknown', error: 'cycle' });
const NUMERIC_ERROR: Scalar = Object.freeze({ kind: 'unknown', error: 'numeric error' });
const UNKNOWN_COLUMN: Scalar = Object.freeze({ kind: 'unknown', error: 'unknown column' });
const AMBIGUOUS_COLUMN: Scalar = Object.freeze({ kind: 'unknown', error: 'ambiguous column' });
const HEADER_ROW_OFF: Scalar = Object.freeze({ kind: 'unknown', error: 'Header Row is off' });
const ROW_OUTSIDE_BODY: Scalar = Object.freeze({
    kind: 'unknown', error: 'row outside worksheet body',
});
const RANGE_NOT_DISPLAYABLE: Scalar = Object.freeze({
    kind: 'unknown', error: 'range cannot be displayed',
});
const BLANK: Scalar = Object.freeze({ kind: 'blank' });

/** Index of the first entry of ascending `rows` at or after `row`. */
function first_at_or_after(rows: ArrayLike<number>, row: number): number {
    let low = 0;
    let high = rows.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (rows[middle] < row) low = middle + 1;
        else high = middle;
    }
    return low;
}

function address_key(address: FormulaCalculationAddress): string {
    return `${address.sheetIndex}:${address.row}:${address.column}`;
}

function finite_number(value: number): Scalar {
    return Number.isFinite(value) ? { kind: 'number', value } : NUMERIC_ERROR;
}

function numeric_text(value: string): number | undefined {
    const trimmed = value.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        return undefined;
    }
    const number = Number(trimmed);
    const underflowed = number === 0
        && /[1-9]/.test(trimmed.replace(/[eE][+-]?\d+$/, ''));
    return Number.isFinite(number) && !underflowed && fits_excel_number_precision(trimmed)
        ? number
        : undefined;
}

function scalar_from_cell(cell: RenderedCell | null | undefined): Scalar {
    if (!cell || cell.raw === null || cell.raw === '' || cell.rawType === 'empty') return BLANK;
    if (cell.rawType === 'number' || cell.rawType === 'date') {
        const value = cell.numericRaw ?? Number(cell.raw);
        return finite_number(value);
    }
    if (cell.rawType === 'error') return NUMERIC_ERROR;
    if (cell.rawType === 'boolean') {
        if (cell.raw === '1' || cell.raw.toUpperCase() === 'TRUE') {
            return { kind: 'boolean', value: 1 };
        }
        if (cell.raw === '0' || cell.raw.toUpperCase() === 'FALSE') {
            return { kind: 'boolean', value: 0 };
        }
        return NUMERIC_ERROR;
    }
    return { kind: 'text', value: cell.raw };
}

function scalar_from_edit(
    edit: FormulaCalculationEdit,
    cell: RenderedCell | null | undefined,
): Scalar {
    const { value } = edit;
    if (
        edit.runs !== undefined
        && edit.runs.length > 0
        && xlsx_runs_require_inline_string(
            edit.runs,
            cell ? cell_whole_style(cell) : undefined,
        )
    ) return { kind: 'text', value };
    let date_mode: 0 | 1 = cell?.numberFormat?.date1904 ? 1 : 0;
    if (
        date_mode === 0
        && cell?.xlsxIsoDate === true
        && cell.numericRaw !== undefined
        && typeof cell.raw === 'string'
    ) {
        const serial_1904 = iso_to_serial(cell.raw, 1);
        if (
            serial_1904 !== null
            && Math.abs(serial_1904 - cell.numericRaw) < 1e-9
        ) date_mode = 1;
    }
    const classified = classify_xlsx_cell_value(value, {
        copiedNumber: edit.valueKind === 'n' ? true : undefined,
        datemode: date_mode,
        was_boolean: cell?.rawType === 'boolean',
        was_iso_date: cell?.xlsxIsoDate === true,
        is_text_format: edit.valueKind === 't' || is_text_number_format(cell?.numberFormat?.code),
        is_date_style: (serial) => cell?.numberFormat !== undefined
            && number_format_is_date(cell.numberFormat, serial),
        display_date_serial: (text) => cell?.numberFormat === undefined
            ? null
            : display_date_to_serial(text, cell.numberFormat.code, date_mode, {
                current_serial: cell_date_serial(cell),
            }),
    });
    if (classified.kind === 'empty') return BLANK;
    if (classified.kind === 'boolean') {
        return { kind: 'boolean', value: classified.text === '1' ? 1 : 0 };
    }
    if (classified.kind === 'number') return finite_number(Number(classified.text));
    if (classified.kind === 'iso-date') {
        const serial = iso_to_serial(classified.text, date_mode);
        return serial === null ? { kind: 'text', value } : finite_number(serial);
    }
    return { kind: 'text', value: classified.text };
}

function arithmetic_number(value: FormulaValue): number | Scalar {
    if (value.kind === 'number') return value.value;
    if (value.kind === 'boolean') return value.value;
    if (value.kind === 'blank') return 0;
    if (value.kind === 'text') {
        const number = numeric_text(value.value);
        return number === undefined ? NUMERIC_ERROR : number;
    }
    if (value.kind === 'unknown') return value;
    return NUMERIC_ERROR;
}

function arithmetic_error(value: number | Scalar): Scalar | undefined {
    return typeof value === 'number' ? undefined : value;
}

function result_text(value: number): string {
    // Excel stores at most 15 significant decimal digits. Trimming at the same
    // point also keeps ordinary expressions such as 0.1+0.2 out of the UI as a
    // JavaScript implementation detail.
    return String(Number(value.toPrecision(15)));
}

/**
 * The workbook a calculation request's layouts describe, as Formula Anchors
 * render against it: each worksheet's layout, append band, and Pending Tail
 * Removals, with no cell content.
 */
export function formula_calculation_workbook(
    sheets: readonly {
        readonly name: string;
        readonly worksheetId?: string;
        readonly sourceRowCount: number;
        readonly columnCount: number;
    }[],
    layouts: readonly FormulaCalculationLayout[],
): FormulaAnchorWorkbook {
    return formula_anchor_workbook('xlsx', sheets.map((sheet, sheetIndex) => ({
        target: {
            sheetIndex,
            sheetName: sheet.name,
            ...(sheet.worksheetId === undefined ? {} : { worksheetId: sheet.worksheetId }),
        },
        name: sheet.name,
        bodyStart: layouts[sheetIndex].bodyStart,
        sourceRowCount: sheet.sourceRowCount,
        sourceColumnCount: sheet.columnCount,
        changes: {
            appendedRows: layouts[sheetIndex].band.map((id, createdOrder) => ({
                id,
                cells: {},
                formatTemplateId: '',
                createdOrder,
            })),
            tailRemovals: (layouts[sheetIndex].tailRemovedSourceRows ?? []).map((sourceRow) => ({
                appendHistoryId: '',
                sourceRow,
                savedFingerprint: '',
                savedRow: { cells: {}, format: { kind: 'none' } },
            })),
            ...(layouts[sheetIndex].rowLayout === undefined
                ? {}
                : { rowLayout: layouts[sheetIndex].rowLayout }),
            ...(layouts[sheetIndex].columnLayout === undefined
                ? {}
                : { columnLayout: layouts[sheetIndex].columnLayout }),
        },
    })));
}

export function output_visit_budget() {
    return { remaining: MAX_SYNCHRONOUS_CALCULATION_WORK, walk: output_walk_budget() };
}

/**
 * Calculate selected formulas against canonical workbook coordinates.
 *
 * The interface names only edits and targets. Formula parsing, recursion,
 * cross-sheet lookup, range streaming, memoization, and error containment stay
 * behind this seam. Range reads stream in 8K-cell chunks with an index of
 * populated rows on sparse sheets, and formulas share the cells their ranges
 * have in common. Partial requests involving groups or tables can also need
 * the source dependency graph and one impact walk.
 *
 * Yields between bounded pieces of work, so a caller that is itself a
 * generator (the Save warnings' review) can run it in the same slices.
 */
export function* calculate_workbook_formula_steps(
    source: DataSource,
    request: FormulaCalculationRequest,
    max_work?: number,
    output_budget = output_visit_budget(),
): Generator<void, readonly FormulaCalculationResult[], void> {
    const sheets = source.meta().sheets;
    const layouts = request.layouts !== undefined && request.layouts.length === sheets.length
        ? request.layouts
        : undefined;
    // The prospective cell accessor: every address maps through the layouts
    // to an identity, and only a source identity reads the file.
    const workbook: FormulaAnchorWorkbook | undefined = layouts === undefined
        ? undefined
        : formula_calculation_workbook(sheets, layouts);
    const row_counts = sheets.map((sheet, sheet_index) => workbook !== undefined
        ? prospective_row_count(workbook.worksheets[sheet_index])
        : request.prospectiveRowCounts?.[sheet_index] ?? sheet.sourceRowCount);
    const column_counts = sheets.map((sheet, sheet_index) => workbook !== undefined
        ? prospective_column_count(workbook.worksheets[sheet_index])
        : sheet.columnCount);
    /** Source column of each prospective column; `undefined` for a Pending Column. */
    const source_columns = sheets.map((sheet, sheet_index) => {
        if (workbook === undefined) return undefined;
        return Array.from({ length: column_counts[sheet_index] }, (_, column) => {
            const identity = workbook.worksheets[sheet_index].columns.identity_at(column + 1);
            return identity?.kind === 'source' ? identity.sourceColumn : undefined;
        });
    });
    /** Header names in prospective column order; a Pending Column has no source name. */
    const column_names = sheets.map((sheet, sheet_index) => {
        const mapped = source_columns[sheet_index];
        if (mapped === undefined || sheet.columnNames === undefined) return sheet.columnNames;
        return mapped.map((column) => column === undefined ? '' : sheet.columnNames![column] ?? '');
    });
    /** Source row of a prospective row, or `undefined` for a Pending Row or an empty row. */
    const source_row_of = (sheet_index: number, row: number): number | undefined => {
        if (workbook === undefined) return row;
        const rows = workbook.worksheets[sheet_index].rows;
        if (row < rows.fixedCount) return row;
        const identity = rows.identity_at(row + 1);
        return identity?.kind === 'source' ? identity.sourceRow : undefined;
    };
    const removed_rows = new Set(workbook !== undefined ? [] : (request.removedRows ?? []).map(
        ({ sheetIndex, row }) => `${sheetIndex}:${row}`,
    ));
    const sheet_names = sheets.map((sheet) => sheet.name);
    // Excel matches sheet names case-insensitively; the first of two
    // colliding names wins, as the reader resolves them.
    const sheet_lookup = new Map<string, number>();
    sheet_names.forEach((name, index) => {
        const key = sheet_name_key(name);
        if (!sheet_lookup.has(key)) sheet_lookup.set(key, index);
    });
    const edits = new Map<string, FormulaCalculationEdit>();
    const typed = new Map<number, A1FormulaReference[]>();
    // A request can carry a hundred thousand edits: index them in slices.
    for (let index = 0; index < request.edits.length; index += 1) {
        const edit = request.edits[index];
        edits.set(address_key(edit), edit);
        if (!workbook && !request.prospectiveRowCounts && Number.isInteger(edit.row) && edit.row >= 0
            && edit.row < 1048576 && sheets[edit.sheetIndex]) {
            // A partial request may include an edit in the empty band below
            // the last stored row. Clip reads only after including that row.
            row_counts[edit.sheetIndex] = Math.max(row_counts[edit.sheetIndex], edit.row + 1);
        }
        if ((index + 1) % EDITS_PER_CHECKPOINT === 0) yield;
    }
    let classified = 0;
    for (const edit of edits.values()) {
        if (++classified % EDITS_PER_CHECKPOINT === 0) yield;
        if (edit.writesFormula && spill_formula(edit.value)) {
            const regions = typed.get(edit.sheetIndex) ?? [];
            regions.push(spill_origin(edit.row, edit.column));
            typed.set(edit.sheetIndex, regions);
        }
    }
    const pending_header_names = new Map<string, string>();
    const header_name_counts = sheets.map((_sheet, sheet_index) => {
        const counts = new Map<string, number>();
        for (const name of column_names[sheet_index] ?? []) {
            const key = header_name_key(name);
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return counts;
    });
    for (const edit of request.edits) {
        const sheet = sheets[edit.sheetIndex];
        const header_row = sheet?.excelFirstRowHeader?.sourceRow ?? 0;
        if (
            sheet?.excelFirstRowHeader?.active === true
            && edit.row === header_row
            && edit.column >= 0
            && edit.column < (column_names[edit.sheetIndex]?.length ?? 0)
            && !edit.writesFormula
        ) pending_header_names.set(`${edit.sheetIndex}:${edit.column}`, edit.value.trim());
    }
    // Columns a structured reference can name, by name key, built once per
    // sheet. A renamed column answers to its pending name, and to its
    // original name while that name is unique.
    const header_column_index: (ReadonlyMap<string, readonly number[]> | undefined)[] = [];
    const header_columns = (
        sheet_index: number,
        names: readonly string[],
    ): ReadonlyMap<string, readonly number[]> => {
        const cached = header_column_index[sheet_index];
        if (cached !== undefined) return cached;
        const by_key = new Map<string, number[]>();
        const add = (key: string, column: number): void => {
            const columns = by_key.get(key);
            if (columns === undefined) by_key.set(key, [column]);
            else if (columns[columns.length - 1] !== column) columns.push(column);
        };
        for (let column = 0; column < names.length; column += 1) {
            // A Pending Column has no source header to match.
            if (source_columns[sheet_index] !== undefined
                && source_columns[sheet_index]![column] === undefined) continue;
            const original_key = header_name_key(names[column]);
            const pending = pending_header_names.get(`${sheet_index}:${column}`);
            add(pending === undefined ? original_key : header_name_key(pending), column);
            if (pending !== undefined && header_name_counts[sheet_index].get(original_key) === 1) {
                add(original_key, column);
            }
        }
        header_column_index[sheet_index] = by_key;
        return by_key;
    };
    const targets = new Set(request.targets.map(address_key));
    // Partial requests may omit dirty intermediates. Trace those paths
    // once, lazily, and keep clean Excel results even for functions this
    // calculator cannot evaluate. Source coordinates are not transferable
    // through an active layout, so fall back to following formulas there.
    const check_intermediates = typed.size > 0 || sheets.some(({ formulaCache: c }) =>
        c && (c.unknownOutput || c.outputs.length || c.dynamic || c.tables || c.tableOwners || c.tablesUnknown));
    const moved = workbook?.worksheets.some(s => s.rows.hasLiveChange || s.columns.hasLiveChange);
    let impact: WorkbookFormulaImpact | null | undefined;
    function* affected(): Generator<void, WorkbookFormulaImpact | null, void> {
        if (impact !== undefined) return impact;
        const graph = !moved && formula_graph_of(sheets);
        impact = graph ? yield* graph.invalidatedBySteps(edits.values(), {
            removedRows: request.removedRows, contentChanged: true, outputBudget: output_budget.walk,
        }) : null;
        return impact;
    }
    const growth = new Map<number, A1FormulaReference[]>();
    for (let sheet = 0; sheet < sheets.length; sheet++) {
        const origins = sheets[sheet].formulaCache?.dynamic;
        if (!origins?.length) continue;
        const dirty = (yield* affected())?.forSheet(sheet);
        const active = [];
        for (const origin of origins) {
            if (++classified % EDITS_PER_CHECKPOINT === 0) yield;
            const { firstRow: row, firstColumn: column } = origin;
            if (!dirty || dirty.has(row, column) || targets.has(address_key({ sheetIndex: sheet, row, column }))) {
                active.push(origin);
            }
        }
        if (active.length) growth.set(sheet, active);
    }
    let output_charges = 0;
    const charge_output = (units: number) => {
        output_charges += 1;
        if (resume_at !== undefined) return;
        if ((output_budget.remaining -= units) < 0) throw CALCULATION_WORK_EXHAUSTED;
        consume_work(units);
    };
    const reads_output = (sheet: number, box: A1FormulaReference, target = false): boolean => {
        const cache = sheets[sheet]?.formulaCache;
        if (cache?.unknownOutput) return true;
        const added = typed.get(sheet);
        if (!added && !cache?.dynamic && !cache?.outputs.length) return false;
        const layout = workbook?.worksheets[sheet];
        if (layout?.rows.hasLiveChange || layout?.columns.hasLiveChange) return true;
        // An existing formula can obstruct growth, so its own position
        // alone doesn't make its result opaque. A read, even of a blank,
        // can be reached by every spill origin above and to its left.
        const active = growth.get(sheet);
        if (!target && (added || active)) {
            const origins = { ...box, firstRow: 0, firstColumn: 0 };
            if (added && reads_grouped_output({ outputs: added }, origins, charge_output)) return true;
            if (active && reads_grouped_output({ outputs: active }, origins, charge_output)) return true;
        }
        // A single-cell dynamic anchor has no fixed output record.
        if (cache?.dynamic && reads_grouped_output({ outputs: cache.dynamic }, box, charge_output)) return true;
        return !!cache && reads_grouped_output(cache, box, charge_output);
    };
    /**
     * Per sheet, the prospective rows a range aggregate must visit, ascending.
     * A row left out has no stored cell, no edit, and no target, so every
     * cell in it is blank; SUM and AVERAGE skip blanks, so walking these rows
     * gives the area's result at the cost of the populated rows. A function
     * that counts blanks would have to add the skipped cells back.
     */
    const visit_rows: Int32Array[] = [];
    const rows_to_visit = function* (
        sheet_index: number,
        populated: ArrayLike<number>,
    ): CalculationSteps<Int32Array> {
        const cached = visit_rows[sheet_index];
        if (cached !== undefined) return cached;
        const worksheet = workbook?.worksheets[sheet_index];
        const rows: number[] = [];
        const add = (row: number | undefined): void => {
            if (row !== undefined && Number.isSafeInteger(row) && row >= 0 && row < row_counts[sheet_index]) {
                rows.push(row);
            }
        };
        // Under layouts a source row moves, or has no prospective row once removed.
        for (let index = 0; index < populated.length; index += 1) {
            add(worksheet === undefined
                ? populated[index]
                : prospective_row_of(worksheet, { kind: 'source', sourceRow: populated[index] }));
            if ((index + 1) % MAX_RANGE_CELLS_PER_READ === 0) yield;
        }
        for (const address of request.edits) if (address.sheetIndex === sheet_index) add(address.row);
        for (const address of request.targets) if (address.sheetIndex === sheet_index) add(address.row);
        yield;
        const sorted = Int32Array.from(rows).sort();
        yield;
        let unique = 0;
        for (let index = 0; index < sorted.length; index += 1) {
            if (unique === 0 || sorted[index] !== sorted[unique - 1]) sorted[unique++] = sorted[index];
        }
        const visited = sorted.subarray(0, unique);
        visit_rows[sheet_index] = visited;
        return visited;
    };
    const memo = new Map<string, Scalar>();
    let range_memo = new FormulaRangeMemo<FormulaCalculationError>();
    /** Cells read for a shared range that must be evaluated again each time. */
    let unkept_cells = 0;
    const visiting = new Set<string>();
    /** The cells of `visiting`, outermost first. */
    const unfinished: FormulaCalculationAddress[] = [];
    /** Formulas that waited, directly or not, for one that overflowed the native stack on a stack of its own: that one. */
    const waited_for = new Map<string, FormulaCalculationAddress>();
    /** What is being evaluated inside one another on the current stack, and the cells read for it. */
    let nesting = 0;
    let held_cells = 0;
    /**
     * What happens to formulas nested past `MAX_NESTING_PER_STACK`: they go on
     * a stack of their own, their target is put off, or they recurse until the
     * native stack is full.
     */
    let nested_deep: 'stack' | 'put off' | 'recurse' = 'stack';
    /** Whether any formula has needed a stack of its own. */
    let outgrew_stack = false;
    /** Targets put off, and the formulas on the way to where one of them was too deep. */
    const put_off: number[] = [];
    const leads_deep = new Set<string>();
    /**
     * Set while a formula starts on a new stack, or a dropped one runs again:
     * the cell where new work begins. Everything before it is already charged.
     */
    let resume_at: string | undefined;
    let parser_work = 0;
    let work_remaining = max_work;

    const consume_work = (units: number): void => {
        if (work_remaining === undefined || resume_at !== undefined) return;
        if (units > work_remaining) throw CALCULATION_WORK_EXHAUSTED;
        work_remaining -= units;
    };

    const parser_checkpoint = function* (): CalculationSteps<void> {
        parser_work += 1;
        if (parser_work >= PARSER_WORK_PER_CHECKPOINT) {
            parser_work = 0;
            yield;
        }
    };

    const valid_address = (address: FormulaCalculationAddress): boolean => {
        const sheet = sheets[address.sheetIndex];
        return sheet !== undefined
            && Number.isInteger(address.row)
            && address.row >= 0
            && address.row < row_counts[address.sheetIndex]
            && Number.isInteger(address.column)
            && address.column >= 0
            && address.column < column_counts[address.sheetIndex];
    };

    const read_cells = (
        sheet_index: number,
        start_row: number,
        count: number,
        columns: readonly number[],
    ): (RenderedCell | null)[][] => {
        const rows = Array.from(
            { length: count },
            () => columns.map(() => null as RenderedCell | null),
        );
        if (workbook !== undefined) {
            read_prospective_cells(sheet_index, start_row, columns, rows);
            return rows;
        }
        const physical_row_count = sheets[sheet_index]?.sourceRowCount ?? 0;
        const physical_count = Math.max(
            0,
            Math.min(count, physical_row_count - start_row),
        );
        if (physical_count > 0) {
            const canonical = source.read_canonical_columns?.(
                sheet_index, start_row, physical_count, columns,
            );
            const physical_rows = (canonical ?? read_source_columns(
                source, sheet_index, start_row, physical_count, columns,
            )).rows;
            for (let offset = 0; offset < physical_count; offset += 1) {
                if (!removed_rows.has(`${sheet_index}:${start_row + offset}`)) {
                    rows[offset] = physical_rows[offset] ?? rows[offset];
                }
            }
        }
        return rows;
    };

    /**
     * Fill `rows` (prospective rows from `start_row`, prospective `columns`)
     * from the file: each run of prospective rows whose source rows are
     * consecutive is one read of the source columns those columns map to.
     * Pending Rows, Pending Columns, and empty rows stay blank.
     */
    const read_prospective_cells = (
        sheet_index: number,
        start_row: number,
        columns: readonly number[],
        rows: (RenderedCell | null)[][],
    ): void => {
        const mapped = columns.map((column) => source_columns[sheet_index]?.[column]);
        const read_columns = [...new Set(mapped.filter((column): column is number => column !== undefined))];
        if (read_columns.length === 0) return;
        const position = new Map(read_columns.map((column, index) => [column, index]));
        const physical_row_count = sheets[sheet_index]?.sourceRowCount ?? 0;
        let offset = 0;
        while (offset < rows.length) {
            const first = source_row_of(sheet_index, start_row + offset);
            if (first === undefined || first >= physical_row_count) {
                offset += 1;
                continue;
            }
            let length = 1;
            while (offset + length < rows.length
                && source_row_of(sheet_index, start_row + offset + length) === first + length
                && first + length < physical_row_count) length += 1;
            const canonical = source.read_canonical_columns?.(sheet_index, first, length, read_columns);
            const physical_rows = (canonical ?? read_source_columns(
                source, sheet_index, first, length, read_columns,
            )).rows;
            for (let index = 0; index < length; index += 1) {
                const physical = physical_rows[index];
                if (physical === undefined) continue;
                rows[offset + index] = mapped.map((column) =>
                    column === undefined ? null : physical[position.get(column)!] ?? null);
            }
            offset += length;
        }
    };

    const read_cell = (address: FormulaCalculationAddress): RenderedCell | null | undefined => {
        consume_work(1);
        return read_cells(address.sheetIndex, address.row, 1, [address.column])[0]?.[0];
    };

    /**
     * The text a formula evaluates as: rendered from its anchors for the
     * request's layouts, implicit anchors for a source formula. Without
     * layouts it is the stored text.
     */
    const rendered_formula = (
        text: string,
        anchors: FormulaAnchors | undefined,
        sheet_index: number,
    ): string | Scalar => {
        if (workbook === undefined) return text;
        try {
            const rendered = render_formula(text, anchors, formula_anchor_context(workbook, sheet_index));
            return rendered.kind === 'rendered'
                ? rendered.text
                : { kind: 'unknown', error: unrenderable_formula_reason(rendered.issue) };
        } catch (error) {
            // An overflow here is the recursion's, not this formula's: it
            // belongs to the target, which then goes uncalculated.
            if (is_stack_overflow(error)) throw error;
            return PARSE_ERROR;
        }
    };

    let evaluate_cell!: (
        address: FormulaCalculationAddress,
        supplied?: RenderedCell | null,
    ) => CalculationSteps<Scalar>;

    class Parser {
        private offset = 1;

        constructor(
            private readonly formula: string,
            private readonly formula_sheet_index: number,
            private readonly formula_row: number,
        ) {}

        *parse(): CalculationSteps<Scalar> {
            if (
                !is_xlsx_formula_text(this.formula)
                || this.formula.length > MAX_CALCULATED_FORMULA_LENGTH
            ) return PARSE_ERROR;
            // Excel evaluates any formula holding `#REF!` to that error, and
            // no function the calculator supports can catch one.
            if (formula_ref_error_count(this.formula) > 0) return INVALID_REFERENCE;
            consume_work(this.formula.length);
            const value = yield* this.additive();
            yield* this.whitespace();
            if (this.offset !== this.formula.length || value.kind === 'range') {
                if (this.offset === this.formula.length && value.kind === 'range') {
                    return RANGE_NOT_DISPLAYABLE;
                }
                return value.kind === 'unknown' && value.error === 'unsupported function'
                    ? value
                    : PARSE_ERROR;
            }
            return value;
        }

        private *whitespace(): CalculationSteps<void> {
            let scanned = 0;
            while (/\s/.test(this.formula[this.offset] ?? '')) {
                this.offset += 1;
                scanned += 1;
                if (scanned >= PARSER_WORK_PER_CHECKPOINT) {
                    scanned = 0;
                    yield;
                }
            }
        }

        private *additive(): CalculationSteps<FormulaValue> {
            let left = yield* this.multiplicative();
            while (true) {
                yield* this.whitespace();
                const operator = this.formula[this.offset];
                if (operator !== '+' && operator !== '-') return left;
                this.offset += 1;
                const right = yield* this.multiplicative();
                const a = arithmetic_number(left);
                const b = arithmetic_number(right);
                left = arithmetic_error(a) ?? arithmetic_error(b)
                    ?? finite_number(operator === '+' ? (a as number) + (b as number)
                        : (a as number) - (b as number));
            }
        }

        private *multiplicative(): CalculationSteps<FormulaValue> {
            let left = yield* this.power();
            while (true) {
                yield* this.whitespace();
                const operator = this.formula[this.offset];
                if (operator !== '*' && operator !== '/') return left;
                this.offset += 1;
                const right = yield* this.power();
                const a = arithmetic_number(left);
                const b = arithmetic_number(right);
                left = arithmetic_error(a) ?? arithmetic_error(b)
                    ?? (operator === '/' && b === 0
                        ? NUMERIC_ERROR
                        : finite_number(operator === '*'
                            ? (a as number) * (b as number)
                            : (a as number) / (b as number)));
            }
        }

        private *power(): CalculationSteps<FormulaValue> {
            let left = yield* this.unary();
            while (true) {
                yield* this.whitespace();
                if (this.formula[this.offset] !== '^') return left;
                this.offset += 1;
                const right = yield* this.unary();
                const a = arithmetic_number(left);
                const b = arithmetic_number(right);
                // Excel gives #NUM! for 0^0; JavaScript's `**` gives 1.
                left = arithmetic_error(a) ?? arithmetic_error(b)
                    ?? (a === 0 && b === 0
                        ? NUMERIC_ERROR
                        : finite_number((a as number) ** (b as number)));
            }
        }

        private *unary(): CalculationSteps<FormulaValue> {
            yield* this.whitespace();
            const operator = this.formula[this.offset];
            if (operator === '+' || operator === '-') {
                this.offset += 1;
                nesting += 1;
                const value = arithmetic_number(yield* this.unary());
                nesting -= 1;
                return arithmetic_error(value)
                    ?? finite_number(operator === '-' ? -(value as number) : value as number);
            }
            let value = yield* this.primary();
            yield* this.whitespace();
            while (this.formula[this.offset] === '%') {
                const number = arithmetic_number(value);
                value = arithmetic_error(number) ?? finite_number((number as number) / 100);
                this.offset += 1;
                yield* parser_checkpoint();
                yield* this.whitespace();
            }
            return value;
        }

        private *primary(): CalculationSteps<FormulaValue> {
            yield* parser_checkpoint();
            yield* this.whitespace();
            if (this.formula[this.offset] === '(') {
                this.offset += 1;
                nesting += 1;
                const value = yield* this.additive();
                nesting -= 1;
                yield* this.whitespace();
                if (this.formula[this.offset] !== ')') return PARSE_ERROR;
                this.offset += 1;
                return value;
            }

            const structured = structured_formula_reference_at(this.formula, this.offset);
            if (structured) {
                this.offset += structured.length;
                const ref = structured.reference;
                const source_sheet = ref.sheetName === undefined
                    ? this.formula_sheet_index
                    : sheet_lookup.get(sheet_name_key(ref.sheetName));
                if (source_sheet === undefined) return PARSE_ERROR;
                const sheet = sheets[source_sheet];
                const names = column_names[source_sheet];
                if (!sheet.excelFirstRowHeader?.active || !names) {
                    return HEADER_ROW_OFF;
                }
                const matches = header_columns(source_sheet, names)
                    .get(header_name_key(ref.columnName)) ?? [];
                if (matches.length === 0) return UNKNOWN_COLUMN;
                if (matches.length > 1) return AMBIGUOUS_COLUMN;
                const header_row = sheet.excelFirstRowHeader.sourceRow ?? 0;
                if (ref.intersection) {
                    if (this.formula_row <= header_row
                        || this.formula_row >= row_counts[source_sheet]) {
                        return ROW_OUTSIDE_BODY;
                    }
                    if (reads_output(source_sheet, spill_origin(this.formula_row, matches[0]))) return UNSUPPORTED_FUNCTION;
                    return yield* evaluate_cell({
                        sheetIndex: source_sheet,
                        row: this.formula_row,
                        column: matches[0],
                    });
                }
                return {
                    kind: 'range',
                    sheetIndex: source_sheet,
                    firstRow: header_row + 1,
                    firstColumn: matches[0],
                    lastRow: row_counts[source_sheet] - 1,
                    lastColumn: matches[0],
                };
            }

            const reference = a1_formula_reference_at(this.formula, this.offset);
            if (reference) {
                this.offset += reference.length;
                const ref = reference.reference;
                const source_sheet = ref.sheetName === undefined
                    ? this.formula_sheet_index
                    : sheet_lookup.get(sheet_name_key(ref.sheetName));
                if (source_sheet === undefined) return PARSE_ERROR;
                const sheet = sheets[source_sheet];
                if (!sheet) return PARSE_ERROR;
                if (reads_output(source_sheet, ref)) return UNSUPPORTED_FUNCTION;
                const first_row = Math.max(0, ref.firstRow);
                const first_column = Math.max(0, ref.firstColumn);
                const last_row = Math.min(ref.lastRow, row_counts[source_sheet] - 1);
                const last_column = Math.min(ref.lastColumn, column_counts[source_sheet] - 1);
                const single_cell = ref.firstRow === ref.lastRow
                    && ref.firstColumn === ref.lastColumn;
                if (single_cell && (first_row > last_row || first_column > last_column)) {
                    return BLANK;
                }
                if (single_cell) {
                    return yield* evaluate_cell({
                        sheetIndex: source_sheet,
                        row: first_row,
                        column: first_column,
                    });
                }
                return {
                    kind: 'range',
                    sheetIndex: source_sheet,
                    firstRow: first_row,
                    firstColumn: first_column,
                    lastRow: last_row,
                    lastColumn: last_column,
                };
            }

            const number = this.formula.slice(this.offset).match(
                /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/,
            );
            if (number) {
                this.offset += number[0].length;
                return finite_number(Number(number[0]));
            }

            const identifier = this.formula.slice(this.offset).match(/^([A-Za-z_][A-Za-z0-9_.]*)/);
            if (!identifier) return PARSE_ERROR;
            this.offset += identifier[0].length;
            yield* this.whitespace();
            if (this.formula[this.offset] !== '(') return PARSE_ERROR;
            this.offset += 1;
            nesting += 1;
            const value = yield* this.call(identifier[1].toUpperCase());
            nesting -= 1;
            return value;
        }

        private *call(name: string): CalculationSteps<FormulaValue> {
            if (name !== 'SUM' && name !== 'AVERAGE') {
                // Consume nothing else. The outer full-input check will reject
                // this formula without accidentally recognizing references
                // inside an unsupported function as a partial calculation.
                return UNSUPPORTED_FUNCTION;
            }
            const sum: RangeTotal = { total: 0, count: 0 };
            let calculation_error: Scalar | undefined;
            yield* this.whitespace();
            if (this.formula[this.offset] === ')') {
                this.offset += 1;
                return name === 'SUM' ? finite_number(0) : NUMERIC_ERROR;
            }
            while (true) {
                const argument = yield* this.additive();
                const error = argument.kind === 'range'
                    ? yield* this.aggregate_range(argument, sum)
                    : argument.kind === 'number'
                    ? (sum.total += argument.value, sum.count += 1, undefined)
                    : argument.kind === 'unknown' ? argument : undefined;
                calculation_error ??= error;
                if (!Number.isFinite(sum.total)) return NUMERIC_ERROR;
                yield* this.whitespace();
                if (this.formula[this.offset] === ')') {
                    this.offset += 1;
                    break;
                }
                if (this.formula[this.offset] !== ',') return PARSE_ERROR;
                this.offset += 1;
            }
            if (calculation_error) return calculation_error;
            return name === 'AVERAGE'
                ? sum.count === 0 ? NUMERIC_ERROR : finite_number(sum.total / sum.count)
                : finite_number(sum.total);
        }

        /** The rows of a range that can hold a value, or null to visit them all. */
        private *rows_with_values(range: RangeValue): CalculationSteps<Int32Array | null> {
            // A range past one read, with fewer populated rows in it than it
            // spans, visits only rows that can hold a value. Without a layout a
            // range the sheet fills never builds the index. Under one, source
            // rows move, so the rows in range are counted among the prospective
            // rows to visit; the sheet's total said nothing about the range.
            const span = range.lastRow - range.firstRow + 1;
            const populated = span * (range.lastColumn - range.firstColumn + 1) > MAX_RANGE_CELLS_PER_READ
                ? source.populated_canonical_rows?.(range.sheetIndex)
                : undefined;
            if (populated === undefined) return null;
            const in_range = (rows: ArrayLike<number>): number =>
                first_at_or_after(rows, range.lastRow + 1) - first_at_or_after(rows, range.firstRow);
            const moved = workbook?.worksheets[range.sheetIndex] !== undefined;
            if (!moved && populated.length >= span && in_range(populated) >= span) return null;
            const visit = yield* rows_to_visit(range.sheetIndex, populated);
            return !moved || in_range(visit) < span ? visit : null;
        }

        /** Add the numbers in a range to `sum`; the first Unknown stops it. */
        private *aggregate_range(range: RangeValue, sum: RangeTotal): CalculationSteps<Scalar | undefined> {
            const sheet_index = range.sheetIndex;
            if (reads_output(sheet_index, range)) return UNSUPPORTED_FUNCTION;
            const sparse = yield* this.rows_with_values(range);
            for (
                let first_column = range.firstColumn;
                first_column <= range.lastColumn;
                first_column += MAX_RANGE_COLUMNS_PER_READ
            ) {
                const last_column = Math.min(range.lastColumn, first_column + MAX_RANGE_COLUMNS_PER_READ - 1);
                const width = last_column - first_column + 1;
                const columns = Array.from({ length: width }, (_, index) => first_column + index);
                const rows_per_read = Math.max(1, Math.floor(MAX_RANGE_CELLS_PER_READ / width));
                // A position is a row, or an entry of `sparse` when only those rows are visited.
                const first = sparse === null ? range.firstRow : first_at_or_after(sparse, range.firstRow);
                const end = sparse === null ? range.lastRow + 1 : first_at_or_after(sparse, range.lastRow + 1);
                const shared = end - first >= MIN_SHARED_RANGE_ROWS
                    && range.lastColumn - range.firstColumn < MAX_RANGE_COLUMNS_PER_READ;
                const box = { sheetIndex: sheet_index, firstColumn: first_column, lastColumn: last_column };
                // Adding is left to right, so a total can go on from a shorter
                // range's only if both began with it.
                const start = shared && sum.count === 0
                    ? `${sheet_index}:${range.firstRow}:${first_column}:${last_column}:${sparse === null}`
                    : undefined;
                const known = start === undefined ? undefined : range_memo.longest_finished(start, range.lastRow);
                let position = first;
                let row = range.firstRow;
                if (known !== undefined) {
                    sum.total = known.total;
                    sum.count = known.count;
                    position = known.lastRead;
                    row = known.lastRow + 1;
                    consume_work((position - first) * width);
                }
                let last_read = position;
                let batch_rows = shared ? FIRST_SHARED_READ_ROWS : rows_per_read;
                const unkept_before = unkept_cells;
                while (position < end) {
                    // One read covers consecutive rows up to its height. A row
                    // `sparse` leaves out is blank, so it is never read, and never
                    // charged against the work budget. A cell already kept is
                    // charged like one read again: the budget refuses the same
                    // formulas either way.
                    last_read = position;
                    const read_start = sparse === null ? position : sparse[position];
                    let read_rows = Math.min(rows_per_read, end - position);
                    if (sparse !== null) {
                        let consecutive = 1;
                        while (consecutive < read_rows
                            && sparse[position + consecutive] === read_start + consecutive) consecutive += 1;
                        read_rows = consecutive;
                    }
                    position += read_rows;
                    consume_work(read_rows * width);
                    const read_end = read_start + read_rows;
                    row = Math.max(row, read_start);
                    while (row < read_end) {
                        if (shared) {
                            const reached = range_memo.add(box, row, read_end, sum);
                            if (typeof reached === 'string') return { kind: 'unknown', error: reached };
                            row = reached;
                        }
                        if (row < read_end) {
                            let batch_end = Math.min(row + batch_rows, read_end);
                            if (shared) batch_end = range_memo.next_kept_row(box, row + 1, batch_end);
                            const cells = (batch_end - row) * width;
                            held_cells += cells;
                            const error = yield* this.aggregate_rows(sheet_index, row, batch_end - row, columns, shared, sum);
                            held_cells -= cells;
                            if (error) return error;
                            row = batch_end;
                            batch_rows = Math.min(batch_rows * 2, rows_per_read);
                        }
                        yield;
                    }
                }
                if (start !== undefined && known?.lastRow !== range.lastRow && unkept_cells === unkept_before) {
                    range_memo.finish(start, known, { ...sum, lastRow: range.lastRow, lastRead: last_read });
                }
            }
            return undefined;
        }

        /** Add the numbers in one read of consecutive rows; the first Unknown stops it. */
        private *aggregate_rows(
            sheet_index: number,
            row_start: number,
            row_count: number,
            columns: readonly number[],
            shared: boolean,
            sum: RangeTotal,
        ): CalculationSteps<Scalar | undefined> {
            const rows = read_cells(sheet_index, row_start, row_count, columns);
            for (let row_offset = 0; row_offset < row_count; row_offset += 1) {
                for (let column_offset = 0; column_offset < columns.length; column_offset += 1) {
                    const address = {
                        sheetIndex: sheet_index,
                        row: row_start + row_offset,
                        column: columns[column_offset],
                    };
                    const charges = output_charges;
                    const scalar = yield* evaluate_cell(
                        address,
                        rows[row_offset]?.[column_offset] ?? null,
                    );
                    const unknown = scalar.kind === 'unknown';
                    const number = scalar.kind === 'number' ? scalar.value : undefined;
                    if (shared) {
                        // Keep only what evaluating the cell again would repeat
                        // for free: not a cell whose check for grouped outputs
                        // is charged every time, nor a cycle still being followed.
                        if ((output_charges === charges || memo.has(address_key(address)))
                            && !(unknown && visiting.has(address_key(address)))) {
                            range_memo.keep(sheet_index, address.row, address.column, unknown ? scalar.error : number);
                        } else unkept_cells += 1;
                    }
                    if (unknown) return scalar;
                    if (number !== undefined) {
                        sum.total += number;
                        sum.count += 1;
                    }
                }
            }
            return undefined;
        }
    }

    evaluate_cell = function* (address, supplied): CalculationSteps<Scalar> {
        if (!valid_address(address)) return PARSE_ERROR;
        const key = address_key(address);
        if (nested_deep === 'put off' && leads_deep.has(key)) throw NESTED_TOO_DEEP;
        const cached = memo.get(key);
        if (cached) {
            if (key === resume_at) resume_at = undefined;
            return cached;
        }
        if (visiting.has(key)) return CYCLE;
        const overflowed = waited_for.get(key);
        const tried_as = overflowed && address_key(overflowed);
        // Tried again before the formulas between: they can be many, and it can
        // fit now, because compiled code takes less stack.
        if (overflowed && tried_as && !memo.has(tried_as) && !visiting.has(tried_as)) {
            visiting.add(key);
            unfinished.push(address);
            yield overflowed;
            unfinished.pop();
            visiting.delete(key);
        }

        const edit = edits.get(key);
        if (!edit && check_intermediates && reads_output(address.sheetIndex, {
            firstRow: address.row, lastRow: address.row, firstColumn: address.column, lastColumn: address.column,
        }, targets.has(key))) return UNSUPPORTED_FUNCTION;
        const cache = sheets[address.sheetIndex]?.formulaCache;
        if (cache?.tableOwners) {
            const row = source_row_of(address.sheetIndex, address.row);
            const column = workbook ? source_columns[address.sheetIndex]?.[address.column] : address.column;
            if (!edit && row !== undefined && column !== undefined && table_owner(cache, row, column)) {
                return UNSUPPORTED_FUNCTION;
            }
        }
        // Typed references have no source owner record yet.
        if (edit?.writesFormula && edit.value.includes('[') && cache && (cache.tablesUnknown || cache.tables)) {
            const point = { firstRow: address.row, lastRow: address.row, firstColumn: address.column, lastColumn: address.column };
            if (cache.tablesUnknown || workbook || reads_grouped_output({ outputs: cache.tables! }, point, charge_output)) {
                return UNSUPPORTED_FUNCTION;
            }
        }
        const cell = supplied === undefined ? read_cell(address) : supplied;
        const stored_formula = edit?.writesFormula === true
            ? edit.value
            : edit === undefined ? cell?.formula : undefined;
        const rendered = stored_formula === undefined
            ? undefined
            : rendered_formula(stored_formula, edit?.formulaAnchors, address.sheetIndex);
        if (rendered !== undefined && typeof rendered !== 'string') {
            memo.set(key, rendered);
            return rendered;
        }
        const formula = rendered;
        // Some OOXML formula producers (notably what-if data tables) expose a
        // dependency target but no evaluable formula text. A requested target
        // without source text is opaque, not the cached literal currently in
        // its `<v>`; returning that literal would preserve the stale cache.
        if (edit === undefined && targets.has(key) && formula === undefined) {
            memo.set(key, UNSUPPORTED_FUNCTION);
            return UNSUPPORTED_FUNCTION;
        }
        const evaluates_formula = formula !== undefined
            && (edit !== undefined || targets.has(key) || cell?.formulaResultPending === true
                || (check_intermediates && (yield* affected())?.forSheet(address.sheetIndex)
                    .has(address.row, address.column) !== false));
        if (evaluates_formula) {
            if (key === resume_at) resume_at = undefined;
            if (nesting >= MAX_NESTING_PER_STACK && nested_deep !== 'recurse') {
                if (nested_deep === 'put off') throw NESTED_TOO_DEEP;
                outgrew_stack = true;
                for (const waiting of unfinished.slice(-MAX_NESTING_PER_STACK)) leads_deep.add(address_key(waiting));
                yield address;
                return memo.get(key)!;
            }
            visiting.add(key);
            unfinished.push(address);
            nesting += 1;
            const value = yield* new Parser(formula, address.sheetIndex, address.row).parse();
            nesting -= 1;
            unfinished.pop();
            visiting.delete(key);
            memo.set(key, value);
            return value;
        }
        const value = edit === undefined ? scalar_from_cell(cell) : scalar_from_edit(edit, cell);
        // Retain request-owned edits and targets, but not ordinary source
        // literals. A legal request can contain a million distinct point
        // references; memoizing those values would turn calculation into a
        // second in-memory copy of that part of the workbook. Formula values
        // were handled above and remain memoized for recursive dependents.
        if (edit !== undefined || targets.has(key)) memo.set(key, value);
        return value;
    };

    /**
     * Evaluate a target the way plain recursion would, however deep its
     * formulas nest: the same cells, once each, in the same order, so a cycle
     * is found at the same cell. Each stack waits for the formula on the next.
     * The formulas of a dropped stack stay in `visiting`; each runs again, the
     * innermost first, once the one it was waiting for has a value. A stack is
     * dropped only when many more have piled up on it, so a long chain costs
     * about twice its work, and wide rows cost theirs once.
     *
     * A formula that overflows the native stack runs again on one of its own:
     * those before it on the stack may have left it too little. If it overflows
     * that too, the target gets no result, and what waited for it is noted.
     */
    const evaluate_target = function* (target: FormulaCalculationAddress): Generator<void, Scalar, void> {
        const stacks = [{ root: target, steps: evaluate_cell(target), nesting: 0, cells: 0 }];
        while (true) {
            const stack = stacks[stacks.length - 1];
            ({ nesting, cells: held_cells } = stack);
            let next: FormulaCalculationAddress;
            let step: ReturnType<typeof stack.steps.next>;
            try {
                step = stack.steps.next();
            } catch (error) {
                const deepest = unfinished.pop();
                if (nested_deep !== 'stack' || deepest === undefined || !is_stack_overflow(error)) throw error;
                if (address_key(deepest) === address_key(stack.root)) {
                    for (const waiting of unfinished) waited_for.set(address_key(waiting), deepest);
                    throw error;
                }
                outgrew_stack = true;
                // Rebuilt, because the overflow can have come between the two.
                visiting.clear();
                for (const waiting of unfinished) visiting.add(address_key(waiting));
                resume_at = address_key(deepest);
                stacks.splice(0, stacks.length, { root: deepest, steps: evaluate_cell(deepest), nesting: 0, cells: 0 });
                continue;
            }
            stack.nesting = nesting;
            stack.cells = held_cells;
            if (!step.done) {
                if (!step.value) {
                    yield;
                    continue;
                }
                next = step.value;
                resume_at = address_key(next);
            } else {
                stacks.pop();
                if (stacks.length > 0) continue;
                const reader = unfinished.pop();
                if (reader === undefined) return step.value;
                visiting.delete(address_key(reader));
                next = reader;
                resume_at = address_key(stack.root);
            }
            stacks.push({ root: next, steps: evaluate_cell(next), nesting: 0, cells: 0 });
            let waiting_cells = stacks.reduce((sum, { cells }) => sum + cells, 0);
            while (stacks.length > MAX_WAITING_STACKS || waiting_cells > MAX_WAITING_CELLS) {
                waiting_cells -= stacks.shift()!.cells;
            }
        }
    };

    const results: (FormulaCalculationResult | undefined)[] = request.targets.map(() => undefined);
    const keep_result = (index: number, calculated: Scalar): void => {
        const target = request.targets[index];
        results[index] = calculated.kind === 'number'
            ? { ...target, value: result_text(calculated.value) }
            : { ...target, error: calculated.kind === 'unknown'
                ? calculated.error
                : 'numeric error' };
    };
    /** Returns whether the budgets lasted. */
    const calculate_targets = function* (indexes: Iterable<number>): Generator<void, boolean, void> {
        for (const index of indexes) {
            if (results[index] !== undefined) continue;
            resume_at = undefined;
            try {
                keep_result(index, yield* evaluate_target(request.targets[index]));
            } catch (error) {
                const too_deep = error === NESTED_TOO_DEEP || is_stack_overflow(error);
                if (too_deep && nested_deep === 'put off') {
                    put_off.push(index);
                    for (const key of visiting) leads_deep.add(key);
                }
                visiting.clear();
                unfinished.length = 0;
                if (error === CALCULATION_WORK_EXHAUSTED) return false;
                if (!too_deep) throw error;
                // Overflowed the native stack, in one formula's parentheses or
                // in a chain on a single stack: this target gets no result, so
                // Save leaves its cache for Excel to recalculate, and the rest
                // still calculate. Only finished cells were memoized.
            }
            yield;
        }
        return true;
    };

    const outputs_remaining = output_budget.remaining;
    const finished = yield* calculate_targets(request.targets.keys());
    if (!finished && outgrew_stack) {
        // Formulas this deep can use up a budget that would have lasted for the
        // other targets had they overflowed the native stack and been skipped.
        // So the others are calculated again without them, and then the deep
        // ones by themselves on a single stack, which skips the deepest. Each
        // time has the whole budget: a save takes at most three times its own.
        // What is finished stays: the error of a cell in a loop depends on
        // where the loop was entered, and only the first pass kept the order.
        // Reading it costs nothing now. A formula that needed another stack for
        // it is still put off, or it could use up this budget as well.
        const restore_budgets = (): void => {
            output_budget.remaining = outputs_remaining;
            work_remaining = max_work;
        };
        request.targets.forEach((target, index) => {
            const finished_value = memo.get(address_key(target));
            if (finished_value !== undefined && results[index] === undefined) keep_result(index, finished_value);
        });
        restore_budgets();
        waited_for.clear();
        range_memo = new FormulaRangeMemo();
        nested_deep = 'put off';
        yield* calculate_targets(request.targets.keys());
        const outputs_charged = outputs_remaining - output_budget.remaining;
        restore_budgets();
        nested_deep = 'recurse';
        leads_deep.clear();
        yield* calculate_targets(put_off);
        output_budget.remaining -= outputs_charged;
    }
    return results.filter((result) => result !== undefined);
}

/**
 * Whether `error` is V8 running out of native stack. Usually a RangeError, but
 * a regular expression compiled at that depth fails as a SyntaxError ending in
 * either "Maximum call stack size exceeded" or "Stack overflow".
 */
function is_stack_overflow(error: unknown): boolean {
    if (error instanceof RangeError) return error.message === 'Maximum call stack size exceeded';
    return error instanceof SyntaxError
        && error.message.startsWith('Invalid regular expression: ')
        && (error.message.endsWith(': Maximum call stack size exceeded') || error.message.endsWith(': Stack overflow'));
}

/** Calculate synchronously for save planning and focused callers. */
export function calculate_workbook_formulas(
    source: DataSource,
    request: FormulaCalculationRequest,
): readonly FormulaCalculationResult[] {
    const steps = calculate_workbook_formula_steps(source, request);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
}

/**
 * Calculate as much trustworthy cache data as a synchronous save can afford.
 * Missing results intentionally mean "invalidate only" to the XLSX write-plan
 * factory, so work beyond the budget is delegated to Excel after reopen.
 */
export function calculate_workbook_formulas_bounded(
    source: DataSource,
    request: FormulaCalculationRequest,
): readonly FormulaCalculationResult[] {
    const steps = calculate_workbook_formula_steps(
        source,
        request,
        MAX_SYNCHRONOUS_CALCULATION_WORK,
    );
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
}

/**
 * Calculate without monopolizing the host event loop. Range reads stay bounded,
 * and stale live requests stop between chunks instead of finishing discarded work.
 */
export async function calculate_workbook_formulas_cooperatively(
    source: DataSource,
    request: FormulaCalculationRequest,
    schedule: FormulaCalculationSchedule,
): Promise<readonly FormulaCalculationResult[] | undefined> {
    const steps = calculate_workbook_formula_steps(source, request);
    const work_slice_ms = Math.max(0, schedule.workSliceMs ?? 8);
    const yield_control = schedule.yieldControl ?? (() => new Promise<void>((resolve) => {
        globalThis.setTimeout(resolve, 0);
    }));
    if (schedule.isCancelled()) return undefined;
    let slice_started = performance.now();
    let step = steps.next();
    while (!step.done) {
        if (schedule.isCancelled()) return undefined;
        if (performance.now() - slice_started >= work_slice_ms) {
            await yield_control();
            if (schedule.isCancelled()) return undefined;
            slice_started = performance.now();
        }
        step = steps.next();
    }
    return schedule.isCancelled() ? undefined : step.value;
}

/** Wire/UI spelling for a missing calculation. */
export function displayed_formula_result(result: FormulaCalculationResult): string {
    return result.value
        ?? `${UNKNOWN_XLSX_FORMULA_RESULT} (${result.error})`;
}
