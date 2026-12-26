import { Buffer } from 'node:buffer';
import { formatValue } from '@jbearak/dta-parser';
import {
    MISSING,
    isMissing,
    missingValue,
    openParquet,
    type ColumnChunk,
    type DtaError,
    type ParquetOptions,
    type ParquetReader,
    type ParquetVariable,
    type Statistic,
    type TableCell,
    type TableColumn,
    type ValueLabels,
} from 'pqparser';
import {
    assert_safe_sheet_shape,
    create_workbook_budget,
} from '../spreadsheet-safety';
import { capped_column_details, list_text } from './column-details';
import type {
    ColumnDetails,
    IndexedRawColumns,
    IndexedRows,
    RawCell,
    RenderedCell,
    StoredColumn,
    StoredColumnPart,
} from './interface';
import { PARQUET_READ_BYTES, type ParquetFileReads } from './parquet-file-reads';
import type { RowRange } from './parquet-page-map';
import { temporal_text, type TemporalColumn } from './parquet-temporal';
import { is_source_file_changed } from './source-file';
import { raw_stata_missing_cell } from './stata-missing-cell';
import {
    DECODE_WINDOW_ROWS,
    MAX_TEXT_STRL_BYTES,
    STORED_BYTES_PER_READ,
    TableReaderSource,
    assert_value_label_limits,
    is_missing_code,
    label_for,
    rendered_cell,
    yield_to_event_loop,
    type CachedWindow,
    type SourceNaming,
} from './table-reader-source';

export const PARQUET_NAMING: SourceNaming = {
    format: 'Parquet',
    corrupt: 'Corrupt Parquet file',
    failed: 'Could not read Parquet file',
};

// Limits checked from the footer before any data or value label is decoded.
export const MAX_PARQUET_FOOTER_BYTES = 64 * 1024 * 1024;
export const MAX_PARQUET_ROWS = 2_000_000;
export const MAX_PARQUET_COLUMNS = 10_000;
/**
 * Column chunks (columns times row groups): their statistics are parsed at
 * once and kept until the reader closes. 400,000 hold about 61 MiB of heap
 * (1,000,000, the plan's first limit, held 152 MiB; see
 * docs/plans/parquet-measurements.md).
 */
export const MAX_PARQUET_COLUMN_CHUNKS = 400_000;
/** The dta profile, from which value labels are parsed on first use. */
export const MAX_PARQUET_PROFILE_BYTES = 16 * 1024 * 1024;
/**
 * What one window of rows may decode, by the footer's sizes. The reader's
 * module holds 256 MiB, and a read took about five times the values it
 * returned: 256 rows of 300 KB each (77 MB) did not fit, and a file of rows
 * averaging over 1 MiB was refused before windows were sized by this.
 */
export const PARQUET_WINDOW_BUDGET = 32 * 1024 * 1024;
export const MAX_PARQUET_DICTIONARY_PAGE_BYTES = 16 * 1024 * 1024;

/**
 * Decompressed pages each reader keeps between reads. Measured on the
 * source (docs/plans/parquet-measurements.md): the smallest size within 10%
 * of the best of 8, 16, and 32 MiB.
 */
export const PARQUET_PAGE_CACHE_BYTES = 32 * 1024 * 1024;

/** Rows decoded at a time for rendered windows, at most. */
export const PARQUET_BLOCK_ROWS = 2048;
/** What one block's decoded columns may hold, by the footer's bounds. */
export const PARQUET_BLOCK_BUDGET = 32 * 1024 * 1024;
/** What one batch of a raw scan may hold, by the footer's bounds. */
export const PARQUET_SCAN_BUDGET = 64 * 1024 * 1024;
/** Raw scans read at least this many rows a chunk, so pages are not reread. */
export const PARQUET_SCAN_ROWS = 2048;
/** Columns one read asks for, at most. */
export const PARQUET_BATCH_COLUMNS = 16;
/**
 * Rows one read of a column alone takes, at most, and the bytes more than a
 * window of them may decode (see `alone_rows`): long text gains nothing from
 * larger reads, which only hold more of it.
 */
export const PARQUET_ALONE_READ_ROWS = 16_384;
export const PARQUET_ALONE_READ_BUDGET = 4 * 1024 * 1024;

// Bytes counted per decoded value: a number or bigint and its missing code;
// a text value's array slot and string header (plus twice its length); a
// binary value's Uint8Array, ArrayBuffer, and backing store (plus its
// length). The plan's 160 bytes for a binary value was low: 32,768 copies
// of 16 bytes took 549 bytes each of RSS (240 of heap and array buffers),
// so 544 is counted (docs/plans/parquet-measurements.md).
const NUMBER_VALUE_BYTES = 9;
const TEXT_VALUE_BYTES = 16;
const BINARY_VALUE_BYTES = 544;
/** Encodings with which a stored value may decode more than once. */
const REPEATING_ENCODINGS = new Set(['RLE_DICTIONARY', 'PLAIN_DICTIONARY', 'DELTA_BYTE_ARRAY']);
/** Comparison key of a null in a text, categorical, or binary column. */
export const PARQUET_NULL_KEY = 'parquet:null';
const MAX_WARNING_NAMES = 20;
/** A text bound longer than this, in characters, is left out of the tooltip. */
export const MAX_TEXT_BOUND_CHARACTERS = 64;

const format_value = formatValue;
const missing_value = missingValue;

/** How a column's values become cells. */
type CellKind =
    | 'number'
    | 'bool'
    | 'temporal'
    | 'bigint'
    | 'text'
    | 'decimal'
    | 'binary'
    | 'categorical';

interface ColumnPlan {
    readonly variable: ParquetVariable;
    /** The variable's index in the reader. */
    readonly reader_index: number;
    readonly cell: CellKind;
    /** Numbers, bigints, dates, and bools: every row decodes to `row_bytes`. */
    readonly fixed: boolean;
    /** The display format to apply: non-empty only for a number without a unit. */
    readonly format: string;
    readonly temporal?: TemporalColumn;
    /** Bytes counted per decoded row. */
    readonly row_bytes: number;
    /** Per row group: bytes counted for the chunk's values beyond `row_bytes` a row. */
    readonly chunk_bytes: readonly number[];
    /** Per row group: whether a stored value may decode more than once. */
    readonly repeats: readonly boolean[];
    /** Whether a value is made anew for every row that repeats it: any binary
     *  one, and text by some encodings, where a dictionary's rows share one. */
    readonly copies: boolean;
}

/** One `readRowsAt` of scattered rows. */
interface SparseCall {
    readonly rows: number[];
    /** Which of the columns wanted it reads. */
    readonly positions: number[];
    /** The columns' bounds over the rows' span; infinite for one read alone. */
    bytes: number;
    /**
     * At most what its categorical text comes to with one copy for every row.
     * The reader makes those unless all the rows are in one row group.
     */
    copied: number;
    /** The row group of all its rows, if they are in one. */
    row_group: number | undefined;
}

/** Columns read together, and those read alone. */
interface ReadPlan {
    readonly batches: number[][];
    readonly alone: number[];
    /** A column with a known bound did not fit (only for a cumulative budget). */
    readonly overflow: boolean;
}

/** What is known of a column with no bound from reading it. */
interface AloneReads {
    /** The most rows one read took. */
    rows: number;
    /**
     * The length of the longest value read; infinite once the reader stopped
     * on more rows than a window.
     */
    longest: number;
    /** Every row before this one has been read. */
    end: number;
}

/** One block's decoded columns, by table column. */
interface DecodedBlock {
    readonly start: number;
    readonly count: number;
    readonly columns: Map<number, TableColumn>;
    /** Columns read alone for each window, never held in the block. */
    readonly alone: Set<number>;
    bytes: number;
}

/** Receives decoded column `k` (a position in the columns asked for). */
type ColumnSink = (k: number, column: TableColumn, from: number, at: number, count: number) => void;

/** Rows [at, at + count) of column `k` of a bounded read, decoded. */
interface BoundedPart {
    readonly k: number;
    readonly decoded: TableColumn;
    readonly at: number;
    readonly count: number;
}

function utf8_bytes_at_least(text: string, limit: number): boolean {
    return text.length * 3 + 1 > limit && Buffer.byteLength(text) + 1 > limit;
}

/** A text value over `MAX_TEXT_STRL_BYTES`: its row is shown blank, and a raw read of it fails. */
class TooLargeText extends Error {}

/** Rows read ahead came to more text than they may (see `read_rows_ahead`). */
class TooMuchText extends Error {}

function too_large_text(): Error {
    return new TooLargeText(
        `Parquet text value is too large to show safely (max ${MAX_TEXT_STRL_BYTES} bytes)`,
    );
}

function assert_text_size(value: string | Uint8Array): void {
    if (typeof value === 'string' && utf8_bytes_at_least(value, MAX_TEXT_STRL_BYTES)) {
        throw too_large_text();
    }
}

function longest_value(values: readonly (string | Uint8Array)[]): number {
    let longest = 0;
    for (let i = 0; i < values.length; i++) {
        const { length } = values[i];
        if (length > longest) longest = length;
    }
    return longest;
}

/** Whether `error` is the reader stopping a read that needed more memory than its module may hold. */
function is_reader_out_of_memory(error: unknown): boolean {
    for (let e = error; e instanceof Error; e = e.cause) {
        if ((e as Partial<DtaError>).code === 'DTA_TOO_LARGE') return true;
    }
    return false;
}

/** Whether two readers see the same rows, row groups, and columns. */
function same_layout(a: ParquetReader, b: ParquetReader): boolean {
    if (a.info.nobs !== b.info.nobs || a.variables.length !== b.variables.length) return false;
    const [x, y] = [a.info.rowGroups, b.info.rowGroups];
    return x.length === y.length && x.every((group, g) => group.firstRow === y[g].firstRow
        && group.rows === y[g].rows && group.uncompressedBytes === y[g].uncompressedBytes)
        && a.variables.every((variable, v) => variable.name === b.variables[v].name
            && variable.columnKind === b.variables[v].columnKind);
}

function unreadable_cell_error(row: number): Error {
    return new Error(`Parquet row ${(row + 1).toLocaleString('en-US')} is too large to read safely`);
}

function text_null_cell(): RawCell {
    return { raw: null, rawType: 'empty', comparisonKey: PARQUET_NULL_KEY };
}

function mib(bytes: number): string {
    return `${bytes / 1024 / 1024} MiB`;
}

function limit_error(message: string): Error {
    return new Error(message);
}

/**
 * Rows a rendered window of rows averaging `row_bytes` decodes: the largest
 * power of two, from 1 to `DECODE_WINDOW_ROWS`, whose rows fit
 * `PARQUET_WINDOW_BUDGET`. A power of two divides every block's rows.
 */
export function parquet_window_rows(row_bytes: number): number {
    let rows = DECODE_WINDOW_ROWS;
    while (rows > 1 && rows * row_bytes > PARQUET_WINDOW_BUDGET) rows /= 2;
    return rows;
}

/** The cell kind of a readable variable. */
function cell_kind(variable: ParquetVariable): CellKind {
    switch (variable.columnKind) {
        case 'bigint':
            return 'bigint';
        case 'dictionary':
            return 'categorical';
        case 'string':
            if (variable.type === 'binary') return 'binary';
            return variable.type === 'decimal' ? 'decimal' : 'text';
        default:
            if (variable.unit !== undefined) return 'temporal';
            return variable.type === 'bool' ? 'bool' : 'number';
    }
}

function plan_column(variable: ParquetVariable, reader_index: number): ColumnPlan {
    const cell = cell_kind(variable);
    const temporal = variable.unit === undefined
        ? undefined
        : { type: variable.type, unit: variable.unit, timeZone: variable.timeZone };
    const chunks = variable.chunks;
    const fixed = cell !== 'text' && cell !== 'decimal' && cell !== 'binary'
        && cell !== 'categorical';
    let row_bytes = NUMBER_VALUE_BYTES;
    let chunk_bytes: number[] = [];
    let repeats: boolean[] = [];
    if (!fixed) {
        const binary = cell === 'binary';
        row_bytes = binary ? BINARY_VALUE_BYTES : TEXT_VALUE_BYTES;
        chunk_bytes = chunks.map((chunk) => chunk === null
            ? 0
            : (binary ? 1 : 2) * chunk.uncompressedBytes);
        // A categorical holds each level once, so it is bounded by its chunk;
        // text and binary values may repeat a stored value in many rows.
        repeats = cell === 'categorical'
            ? chunks.map((chunk) => chunk === null)
            : chunks.map((chunk) => chunk_repeats(chunk));
    }
    return {
        variable,
        reader_index,
        cell,
        fixed,
        format: cell === 'number' ? variable.format : '',
        temporal: cell === 'temporal' || (cell === 'bigint' && temporal) ? temporal : undefined,
        row_bytes,
        chunk_bytes,
        repeats,
        copies: cell === 'binary'
            ? repeats.includes(true)
            : !fixed && chunks.some((chunk) => chunk?.encodings.includes('DELTA_BYTE_ARRAY')),
    };
}

function chunk_repeats(chunk: ColumnChunk | null): boolean {
    if (chunk === null) return true;
    if (chunk.dictionaryPageBytes !== null) return true;
    return chunk.encodings.some((encoding) => REPEATING_ENCODINGS.has(encoding));
}

/**
 * The text a value of a planned column shows with Formatting on: its value
 * label, else its date or time, `true` or `false`, or display format.
 */
function format_cell(
    plan: ColumnPlan,
    labels: ValueLabels | undefined,
    raw_cell: RawCell,
    value: TableCell,
): string {
    const raw = raw_cell.raw ?? '';
    if (isMissing(value)) return raw_cell.raw === null ? '' : labels?.get(value) ?? raw;
    if (typeof value === 'bigint') {
        return plan.temporal === undefined ? raw : temporal_text(value, plan.temporal);
    }
    if (typeof value !== 'number') return raw;
    const label = labels?.get(value);
    if (label !== undefined) return label;
    switch (plan.cell) {
        case 'bool':
            return value === 1 ? 'true' : value === 0 ? 'false' : raw;
        case 'temporal':
            return temporal_text(value, plan.temporal!);
        case 'number':
            return plan.format !== '' && Number.isFinite(value)
                ? format_value(value, plan.format)
                : raw;
        default:
            return raw;
    }
}

// ------------------------------------------------------------ column details

/**
 * The tooltip's type line: the reader's type and display format, then
 * Parquet's physical and logical type, then the codecs the chunks use, as
 * `byte, %8.0g; Parquet DOUBLE; snappy`.
 */
function parquet_type_text(variable: ParquetVariable): string {
    const parquet = [variable.physicalType, variable.logicalType]
        .filter((type) => type !== '')
        .join(' ');
    let text = variable.format === '' ? variable.type : `${variable.type}, ${variable.format}`;
    if (parquet !== '') text += `; Parquet ${parquet}`;
    const codecs = new Set<string>();
    for (const chunk of variable.chunks) {
        if (chunk !== null) codecs.add(chunk.codec === 'none' ? 'uncompressed' : chunk.codec);
    }
    if (codecs.size > 0) text += `; ${list_text([...codecs])}`;
    return text;
}

/** Nulls in every row group, when each reports its count. */
function null_count(chunks: readonly (ColumnChunk | null)[]): number | undefined {
    if (chunks.length === 0) return undefined;
    let nulls = 0;
    for (const chunk of chunks) {
        if (chunk === null || chunk.nullCount === null) return undefined;
        nulls += chunk.nullCount;
    }
    return nulls;
}

/**
 * Compare two strings by code point, which is the order of their UTF-8
 * bytes, the order Parquet's statistics use for text (UTF-16 code units
 * order characters past U+FFFF before U+E000 to U+FFFF).
 */
export function compare_utf8(a: string, b: string): number {
    const length = Math.min(a.length, b.length);
    for (let i = 0; i < length;) {
        const x = a.codePointAt(i)!;
        const y = b.codePointAt(i)!;
        if (x !== y) return x < y ? -1 : 1;
        i += x > 0xffff ? 2 : 1;
    }
    return a.length - b.length;
}

type Bound = number | bigint | string;

/** How a column's bounds are combined: by value, by UTF-8 bytes, or not at all. */
function bound_order(cell: CellKind): 'value' | 'text' | undefined {
    switch (cell) {
        case 'number':
        case 'bigint':
        case 'temporal':
            return 'value';
        case 'text':
        case 'categorical':
            return 'text';
        default:
            // Binary bounds are not shown; decimals and bools have no range.
            return undefined;
    }
}

function is_bound(value: Statistic | null, order: 'value' | 'text'): value is Bound {
    if (order === 'text') return typeof value === 'string';
    return typeof value === 'bigint' || (typeof value === 'number' && !Number.isNaN(value));
}

function bound_less(a: Bound, b: Bound, order: 'value' | 'text'): boolean {
    return order === 'text' ? compare_utf8(a as string, b as string) < 0 : a < b;
}

/**
 * The least and greatest bound over every row group, when each reports both
 * and the column's bounds can be combined. Text bounds that are not valid
 * UTF-8 come from the package as bytes, and are not combined.
 */
function combined_range(plan: ColumnPlan): [Bound, Bound] | undefined {
    const order = bound_order(plan.cell);
    const chunks = plan.variable.chunks;
    if (order === undefined || chunks.length === 0) return undefined;
    let low: Bound | undefined;
    let high: Bound | undefined;
    for (const chunk of chunks) {
        if (chunk === null) return undefined;
        const { min, max } = chunk;
        if (!is_bound(min, order) || !is_bound(max, order)) return undefined;
        if (low === undefined || bound_less(min, low, order)) low = min;
        if (high === undefined || bound_less(high, max, order)) high = max;
    }
    return [low!, high!];
}

/** Whether `text` has more than `limit` characters (code points). */
function longer_than(text: string, limit: number): boolean {
    if (text.length <= limit) return false;
    let characters = 0;
    for (const _ of text) {
        if (++characters > limit) return true;
    }
    return false;
}

/**
 * A bound as the column's cells show it with Formatting on; text in quotes,
 * so the range reads unambiguously and a line break stays on one line.
 * Undefined for text longer than `MAX_TEXT_BOUND_CHARACTERS`.
 */
function bound_text(plan: ColumnPlan, labels: ValueLabels | undefined, bound: Bound): string | undefined {
    if (typeof bound === 'string') {
        return longer_than(bound, MAX_TEXT_BOUND_CHARACTERS) ? undefined : JSON.stringify(bound);
    }
    let value: number | bigint = bound;
    if (typeof value === 'number' && plan.cell === 'bigint' && Number.isSafeInteger(value)) {
        value = BigInt(value);
    } else if (typeof value === 'bigint' && plan.cell !== 'bigint') {
        const number = Number(value);
        if (Number.isSafeInteger(number)) value = number;
    }
    return format_cell(plan, labels, { raw: String(value), rawType: 'number' }, value);
}

/**
 * The tooltip's statistics line, from the footer: the null count when every
 * row group reports one, and the range ("between <min> and <max>", since a
 * writer may record bounds that are not values) when every row group
 * reports both.
 */
function statistics_text(plan: ColumnPlan, labels: ValueLabels | undefined): string | undefined {
    const parts: string[] = [];
    const nulls = null_count(plan.variable.chunks);
    if (nulls !== undefined) {
        parts.push(nulls === 0
            ? 'no nulls'
            : `${nulls.toLocaleString('en-US')} ${nulls === 1 ? 'null' : 'nulls'}`);
    }
    const range = combined_range(plan);
    if (range !== undefined) {
        const low = bound_text(plan, labels, range[0]);
        const high = bound_text(plan, labels, range[1]);
        if (low !== undefined && high !== undefined) parts.push(`between ${low} and ${high}`);
    }
    if (parts.length === 0) return undefined;
    const text = parts.join('; ');
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function column_details_of(plan: ColumnPlan, labels: ValueLabels | undefined): ColumnDetails {
    const variable = plan.variable;
    const details: ColumnDetails = {};
    if (variable.label !== '') details.label = variable.label;
    details.type = parquet_type_text(variable);
    if (variable.valueLabels !== '') details.valueLabels = variable.valueLabels;
    const statistics = statistics_text(plan, labels);
    if (statistics !== undefined) details.statistics = statistics;
    return details;
}

/** A readable Parquet variable's header tooltip details; `labels` is its value label set. */
export function parquet_column_details(
    variable: ParquetVariable,
    labels?: ValueLabels,
): ColumnDetails {
    return column_details_of(plan_column(variable, 0), labels);
}

/** Each left-out column named, in one warning; then the profile's warnings. */
function parquet_warnings(reader: ParquetReader): string[] {
    const left_out = reader.variables.filter((variable) => variable.columnKind === null);
    const warnings: string[] = [];
    if (left_out.length > 0) {
        const described = left_out.slice(0, MAX_WARNING_NAMES).map((variable) =>
            variable.role === 'nested'
                ? `"${variable.name}" (a list, map, or struct)`
                : `"${variable.name}" (${variable.notRead ?? 'a type Table Viewer does not read'})`);
        const more = left_out.length > MAX_WARNING_NAMES
            ? ` and ${left_out.length - MAX_WARNING_NAMES} more`
            : '';
        warnings.push(
            `${left_out.length === 1 ? 'A column is' : `${left_out.length} columns are`} `
            + `not shown: ${described.join(', ')}${more}.`,
        );
    }
    warnings.push(...reader.info.warnings);
    return warnings;
}

/**
 * Check the footer length in the file's last 8 bytes, before the parser reads
 * the footer: a file whose footer is longer than the limit is refused here.
 */
export function assert_parquet_footer_length(tail: Uint8Array, file_bytes: number): void {
    const magic = String.fromCharCode(...tail.subarray(4, 8));
    if (file_bytes < 12 || tail.length < 8 || magic !== 'PAR1') {
        const error = new Error('Corrupt Parquet file: it does not end with a Parquet footer') as DtaError;
        error.code = 'DTA_CORRUPT';
        throw error;
    }
    const footer = new DataView(tail.buffer, tail.byteOffset, 8).getUint32(0, true);
    if (footer > MAX_PARQUET_FOOTER_BYTES) {
        throw limit_error(
            `Parquet footer is ${footer.toLocaleString('en-US')} bytes, more than the `
            + `${mib(MAX_PARQUET_FOOTER_BYTES)} safety limit`,
        );
    }
}

/** The limits checked from the footer, before any data or value label is decoded. */
export function assert_parquet_limits(reader: ParquetReader): void {
    const { info, variables } = reader;
    if (info.nobs > MAX_PARQUET_ROWS) {
        throw limit_error(
            `Parquet file has too many rows to open safely `
            + `(max ${MAX_PARQUET_ROWS.toLocaleString('en-US')})`,
        );
    }
    if (variables.length > MAX_PARQUET_COLUMNS) {
        throw limit_error(
            `Parquet file has too many columns to open safely `
            + `(max ${MAX_PARQUET_COLUMNS.toLocaleString('en-US')})`,
        );
    }
    if (variables.length * info.rowGroups.length > MAX_PARQUET_COLUMN_CHUNKS) {
        throw limit_error(
            `Parquet file has too many column chunks (columns times row groups) to open safely `
            + `(max ${MAX_PARQUET_COLUMN_CHUNKS.toLocaleString('en-US')})`,
        );
    }
    const profile = info.keyValue.find(({ key }) => key === 'dta');
    if (profile !== undefined && profile.bytes > MAX_PARQUET_PROFILE_BYTES) {
        throw limit_error(
            `Parquet file's dta metadata is larger than the `
            + `${mib(MAX_PARQUET_PROFILE_BYTES)} safety limit`,
        );
    }
    for (const variable of variables) {
        if (variable.columnKind === null) continue;
        for (const chunk of variable.chunks) {
            if ((chunk?.dictionaryPageBytes ?? 0) > MAX_PARQUET_DICTIONARY_PAGE_BYTES) {
                throw limit_error(
                    `Parquet column "${variable.name}" has a dictionary page larger than the `
                    + `${mib(MAX_PARQUET_DICTIONARY_PAGE_BYTES)} safety limit`,
                );
            }
        }
    }
}

/** Options a Parquet source opens its reader with. */
export interface ParquetSourceOptions {
    /** Bytes of decompressed pages kept between reads; default `PARQUET_PAGE_CACHE_BYTES`. */
    readonly pageCacheBytes?: number;
}

export function parquet_reader_options(options: ParquetSourceOptions = {}): ParquetOptions {
    return {
        nested: 'error',
        int64: 'auto',
        pageCacheBytes: options.pageCacheBytes ?? PARQUET_PAGE_CACHE_BYTES,
    };
}

/** "Could not open Parquet file: ...", calling a damaged file corrupt. */
export function parquet_open_error(error: unknown): Error {
    const detail = error instanceof Error ? error.message : String(error);
    const corrupt = (error as Partial<DtaError>)?.code === 'DTA_CORRUPT'
        && !detail.startsWith(PARQUET_NAMING.corrupt);
    return new Error(
        `Could not open Parquet file: ${corrupt ? `${PARQUET_NAMING.corrupt}: ` : ''}${detail}`,
        { cause: error },
    );
}

/**
 * Read-only source over a Parquet reader. The table's columns are the
 * reader's readable variables, in order; nested and unreadable ones are
 * left out and named in `warnings`. Rendered windows are built from blocks
 * of up to `PARQUET_BLOCK_ROWS` rows decoded `PARQUET_BATCH_COLUMNS` columns
 * at a time, each request bounded by the footer's sizes before it is made.
 */
export class ParquetReaderSource extends TableReaderSource<ParquetReader> {
    protected override readonly missing_values = MISSING;
    readonly warnings: string[];
    /** Rows a block decodes: a multiple of 256, from 256 to 2,048. */
    readonly block_rows: number;
    private readonly plans: readonly ColumnPlan[];
    private readonly group_starts: readonly number[];
    /** Rows a window decodes in each row group (see `parquet_window_rows`), halved after a read the reader stopped. */
    private readonly group_windows: number[];
    private block?: DecodedBlock;
    /** The start of the last block found too large to keep. */
    private oversized_block?: number;
    /**
     * Rows, by column, whose value could not be read: the reader ran out of
     * memory decoding it alone, or its text is over `MAX_TEXT_STRL_BYTES`.
     * Such a row is shown blank (see `row_unreadable`); a raw read of the
     * cell fails.
     */
    private readonly unreadable = new Map<number, Set<number>>();
    private readonly unreadable_rows = new Set<number>();
    /** What the reads so far of a column read alone found, by column (see `alone_rows`). */
    private readonly alone_reads = new Map<number, AloneReads>();
    /** Cells the reader could not read alone, so a read can tell its descent found one. */
    private unreadable_reads = 0;

    protected constructor(
        reader: ParquetReader,
        /** The reader's reads of its file, for one on disk. */
        protected readonly reads?: ParquetFileReads,
    ) {
        const readable: { variable: ParquetVariable; index: number }[] = [];
        reader.variables.forEach((variable, index) => {
            if (variable.columnKind !== null) readable.push({ variable, index });
        });
        const uncompressed = reader.info.rowGroups.reduce(
            (sum, group) => sum + group.uncompressedBytes, 0,
        );
        // Every column's chunks (and their statistics) are parsed here, once.
        const plans = readable.map(({ variable, index }) => plan_column(variable, index));
        super(reader, {
            variables: readable.map(({ variable }) => variable),
            estimatedRowBytes: reader.info.nobs > 0 ? Math.ceil(uncompressed / reader.info.nobs) : 0,
            naming: PARQUET_NAMING,
            columnDetails: capped_column_details(plans.length, (column) => {
                const name = plans[column].variable.valueLabels;
                return column_details_of(plans[column], name ? reader.valueLabels(name) : undefined);
            }),
        });
        this.warnings = parquet_warnings(reader);
        this.plans = plans;
        this.group_starts = reader.info.rowGroups.map((group) => group.firstRow);
        this.group_windows = reader.info.rowGroups.map((group) =>
            parquet_window_rows(group.rows > 0 ? group.uncompressedBytes / group.rows : 0));
        this.block_rows = this.choose_block_rows();
    }

    /**
     * The fewest rows a window decodes in any row group of `row`'s 256-row
     * stretch, so a heavy group does not slow the light ones elsewhere.
     */
    protected override window_rows_at(row: number): number {
        const chunk = Math.floor(row / DECODE_WINDOW_ROWS) * DECODE_WINDOW_ROWS;
        const end = Math.min(chunk + DECODE_WINDOW_ROWS, this.nobs);
        let rows = DECODE_WINDOW_ROWS;
        const groups = this.group_starts;
        for (let g = this.group_of(chunk); g < groups.length && groups[g] < end; g++) {
            rows = Math.min(rows, this.group_windows[g]);
        }
        return rows;
    }

    protected override on_close(): void {
        this.block = undefined;
        this.oversized_block = undefined;
        this.reads?.close();
    }

    /**
     * A new reader over the same file, for one that stopped on a read that
     * needed more memory than it may have; undefined when there is none.
     */
    protected reopen_reader(): ParquetReader | undefined {
        return undefined;
    }

    /** Whether rows of this source are shown blank because a value could not be read. */
    row_unreadable(sheet_index: number, source_row: number): boolean {
        return sheet_index === 0 && this.unreadable_rows.has(source_row);
    }

    override rows_weigh_alike(_sheet_index: number): boolean {
        return this.plans.every(({ fixed, cell }) => fixed || cell === 'decimal');
    }

    private mark_unreadable(row: number, column: number): void {
        let rows = this.unreadable.get(column);
        if (rows === undefined) this.unreadable.set(column, rows = new Set());
        if (rows.has(row)) return;
        rows.add(row);
        if (this.unreadable_rows.has(row)) return;
        this.unreadable_rows.add(row);
        // A window kept from before, of other columns, still shows the row.
        this.forget_windows();
    }

    /** The first row in [start, start + count) whose `column` could not be read, or -1. */
    private first_unreadable(column: number, start: number, count: number): number {
        const rows = this.unreadable.get(column);
        if (rows === undefined) return -1;
        let first = -1;
        for (const row of rows) {
            if (row >= start && row < start + count && (first === -1 || row < first)) first = row;
        }
        return first;
    }

    /**
     * After the reader stopped for want of memory: a new reader over the same
     * file. False when the error is another, or no new reader can be opened;
     * a file changed on disk since it opened throws `SourceFileChangedError`.
     */
    private recover(error: unknown): boolean {
        return is_reader_out_of_memory(error) && this.renew_reader();
    }

    /** Read on with a new reader over the same file; false when none can be opened. */
    private renew_reader(): boolean {
        const old = this.open_reader();
        const reader = this.reopen_reader();
        if (reader === undefined) return false;
        if (!same_layout(old, reader)) {
            // The file changed under its descriptor: the plans no longer fit.
            reader.close();
            return false;
        }
        this.replace_reader(reader);
        this.block = undefined;
        this.oversized_block = undefined;
        return true;
    }

    /**
     * After a read of `rows` rows in [start, end) was too large for the
     * reader, though none of its rows was too large alone: later windows in
     * those row groups decode at most half as many rows.
     */
    private shrink(start: number, end: number, rows: number): void {
        if (rows <= 1) return;
        const groups = this.group_starts;
        for (let g = this.group_of(start); g < groups.length && groups[g] < end; g++) {
            while (this.group_windows[g] > 1 && this.group_windows[g] >= rows) this.group_windows[g] /= 2;
        }
    }

    /**
     * Decode `column` over rows [start, start + count), handing each part to
     * `part` with its offset from `start`. A read the reader stops for want
     * of memory is halved, on a new reader, down to single rows; a row it
     * still cannot read is marked unreadable and left out.
     */
    private decode_alone(
        column: number,
        start: number,
        count: number,
        part: (decoded: TableColumn, at: number, n: number) => void,
    ): void {
        this.decode_range(column, start, count, start, part);
    }

    /** `decode_alone` of rows [from, from + n), parts handed with offsets from `origin`. */
    private decode_range(
        column: number,
        from: number,
        n: number,
        origin: number,
        part: (decoded: TableColumn, at: number, n: number) => void,
    ): void {
        if (n <= 0) return;
        const skip = this.first_unreadable(column, from, n);
        if (skip !== -1) {
            this.decode_range(column, from, skip - from, origin, part);
            this.decode_range(column, skip + 1, from + n - skip - 1, origin, part);
            return;
        }
        let decoded: TableColumn;
        try {
            [decoded] = this.decode([column], from, n);
        } catch (error) {
            if (!this.recover(error)) throw error;
            if (n === 1) {
                this.mark_unreadable(from, column);
                this.unreadable_reads += 1;
                return;
            }
            const found = this.unreadable_reads;
            const half = n >> 1;
            this.decode_range(column, from, half, origin, part);
            this.decode_range(column, from + half, n - half, origin, part);
            // A row too large alone is skipped from now on; a range too large
            // in itself makes later windows here smaller.
            if (this.unreadable_reads === found) this.shrink(from, from + n, n);
            return;
        }
        part(decoded, from - origin, n);
    }

    /** Whether a cell of `columns` in rows [start, start + count) could not be read. */
    private any_unreadable(columns: readonly number[], start: number, count: number): boolean {
        return columns.some((column) => this.first_unreadable(column, start, count) !== -1);
    }

    /**
     * Decode `columns` over rows [start, start + count) together, handing
     * each to `sink`; if the reader stops for want of memory, each column is
     * read alone instead (see `decode_alone`).
     */
    private decode_batch(
        columns: readonly number[],
        start: number,
        count: number,
        sink: (j: number, decoded: TableColumn, at: number, n: number) => void,
    ): void {
        const alone = () => columns.forEach((column, j) => this.decode_alone(
            column, start, count, (part, at, n) => sink(j, part, at, n),
        ));
        // Not read again together: each column alone skips its unreadable rows.
        if (this.any_unreadable(columns, start, count)) {
            alone();
            return;
        }
        let decoded: TableColumn[];
        try {
            decoded = this.decode(columns, start, count);
        } catch (error) {
            if (!this.recover(error)) throw error;
            const found = this.unreadable_reads;
            alone();
            if (this.unreadable_reads === found) this.shrink(start, start + count, count);
            return;
        }
        decoded.forEach((column, j) => sink(j, column, 0, count));
    }

    protected override decode(
        columns: readonly number[],
        start: number,
        count: number,
    ): TableColumn[] {
        const indices = columns.map((column) => this.plans[column].reader_index);
        return this.reading(() => this.held_reader().readColumns(indices, { start, count }));
    }

    protected override async_scan_rows_per_chunk(column_count: number): number {
        return Math.max(PARQUET_SCAN_ROWS, this.async_rows_per_chunk(column_count));
    }

    // ------------------------------------------------------------ windows

    protected override render_window(
        start: number,
        count: number,
        columns: readonly number[],
    ): CachedWindow {
        const rows: (RenderedCell | null)[][] = Array.from(
            { length: count }, () => new Array<RenderedCell | null>(columns.length),
        );
        let bytes = 0;
        const labels = columns.map((column) => this.labels_of(column));
        const block_start = Math.floor(start / this.block_rows) * this.block_rows;
        this.checked_once(() => {
            const [from_row, row_count] = this.reads === undefined || this.keeps_block(columns, block_start)
                ? [block_start, this.block_rows]
                : [start, count];
            const held = this.block?.start === block_start ? this.block.columns : undefined;
            for (const { first, part } of this.parts(columns, from_row, row_count, held)) {
                this.read_window(start, count, part, (k, column, from, at, n) => {
                    bytes += this.render_column(
                        rows, first + k, part[k], labels[first + k], column, from, at, n, start,
                    );
                });
            }
        });
        this.blank_unreadable(rows, start);
        return { rows, cellCount: count * columns.length, byteCount: bytes };
    }

    /** Every cell of each of `rows` (rows from `start`) with a value that could not be read: null. */
    private blank_unreadable(rows: (RenderedCell | null)[][], start: number): void {
        if (this.unreadable_rows.size === 0) return;
        rows.forEach((row, i) => {
            if (this.unreadable_rows.has(start + i)) row.fill(null);
        });
    }

    /**
     * `columns` in parts to read one after another. A part is read in batches
     * and then a column at a time, going back over the same stretch of the
     * file, so each needs no more of the file for rows [start, start + count)
     * than `reads` keeps. Columns already `held` need none.
     */
    private *parts(
        columns: readonly number[],
        start: number,
        count: number,
        held?: ReadonlyMap<number, unknown>,
    ): Generator<{ first: number; part: readonly number[] }> {
        let first = 0;
        let bytes = 0;
        if (this.reads !== undefined) {
            for (let k = 0; k < columns.length; k++) {
                if (held?.has(columns[k])) continue;
                const needed = this.reads.needed_bytes(this.plans[columns[k]].reader_index, [[start, count]]);
                if (k > first && bytes + needed > PARQUET_READ_BYTES) {
                    yield { first, part: columns.slice(first, k) };
                    first = k;
                    bytes = 0;
                }
                bytes += needed;
            }
        }
        yield { first, part: columns.slice(first) };
    }

    /**
     * Whether the block from `block_start` can be kept with all of `columns`,
     * remembering when it cannot. Asked before they are read in parts: a part
     * that fits alone would be read for the whole block, not only the window.
     */
    private keeps_block(columns: readonly number[], block_start: number): boolean {
        if (this.oversized_block === block_start) return false;
        const block = this.block?.start === block_start ? this.block : undefined;
        const count = Math.min(this.block_rows, this.nobs - block_start);
        const plan = this.plan_reads(
            columns.filter((column) => block?.columns.has(column) !== true && block?.alone.has(column) !== true),
            block_start, block_start + count, PARQUET_BLOCK_BUDGET - (block?.bytes ?? 0), true,
        );
        if (!plan.overflow && !plan.batches.some((batch) => this.any_unreadable(batch, block_start, count))) return true;
        this.block = undefined;
        this.oversized_block = block_start;
        return false;
    }

    /** Tell `reads` which rows of which columns are read next, a call of the reader after another. */
    private expect_reads(...reads: { columns: readonly number[]; start: number; count: number }[]): void {
        this.reads?.expect(reads.map(({ columns, start, count }) => ({
            columns: columns.map((column) => this.plans[column].reader_index),
            rows: [[start, count]],
        })));
    }

    /**
     * Hand each of `columns` over rows [start, start + count) to `sink`, from
     * the kept block when the columns fit it, else read for the window alone.
     */
    private read_window(
        start: number,
        count: number,
        columns: readonly number[],
        sink: ColumnSink,
    ): void {
        if (columns.length === 0 || count === 0) return;
        const block_start = Math.floor(start / this.block_rows) * this.block_rows;
        if (this.oversized_block === block_start) {
            this.read_bounded(start, count, columns, PARQUET_BLOCK_BUDGET, sink);
            return;
        }
        if (this.block?.start !== block_start) {
            // Evict before decoding the next, so at most one block is held.
            this.block = undefined;
            this.block = {
                start: block_start,
                count: Math.min(this.block_rows, this.nobs - block_start),
                columns: new Map(),
                alone: new Set(),
                bytes: 0,
            };
        }
        const block = this.block;
        const wanted: number[] = [];
        for (const column of columns) {
            if (!block.columns.has(column) && !block.alone.has(column)) wanted.push(column);
        }
        let batches: readonly number[][] = [];
        if (wanted.length > 0) {
            const plan = this.plan_reads(
                wanted, block.start, block.start + block.count,
                PARQUET_BLOCK_BUDGET - block.bytes, true,
            );
            if (plan.overflow) {
                // Not kept: this window and later ones in the block are read alone.
                this.block = undefined;
                this.oversized_block = block_start;
                this.read_bounded(start, count, columns, PARQUET_BLOCK_BUDGET, sink);
                return;
            }
            if (plan.batches.some((batch) => this.any_unreadable(batch, block.start, block.count))) {
                // A block with a row that could not be read is read a window at a time.
                this.block = undefined;
                this.oversized_block = block_start;
                this.read_bounded(start, count, columns, PARQUET_BLOCK_BUDGET, sink);
                return;
            }
            batches = plan.batches;
            for (const column of plan.alone) block.alone.add(column);
        }
        this.expect_reads(
            ...batches.map((batch) => ({ columns: batch, start: block.start, count: block.count })),
            ...columns.filter((column) => block.alone.has(column)).map((column) => ({ columns: [column], start, count })),
        );
        for (const batch of batches) {
            let decoded: TableColumn[];
            try {
                decoded = this.decode(batch, block.start, block.count);
            } catch (error) {
                if (!this.recover(error)) throw error;
                const found = this.unreadable_reads;
                // Not kept: this window and later ones in the block are read alone.
                this.oversized_block = block_start;
                this.read_bounded(start, count, columns, PARQUET_BLOCK_BUDGET, sink);
                if (this.unreadable_reads === found) this.shrink(block.start, block.start + block.count, block.count);
                return;
            }
            batch.forEach((column, j) => {
                block.columns.set(column, decoded[j]);
                block.bytes += this.bound(column, block.start, block.start + block.count);
            });
        }
        columns.forEach((column, k) => {
            const held = block.columns.get(column);
            if (held !== undefined) {
                sink(k, held, start - block.start, 0, count);
                return;
            }
            // Read for this window only, rendered, and dropped.
            this.decode_alone(column, start, count, (alone, at, n) => sink(k, alone, 0, at, n));
        });
    }

    /**
     * Read `columns` over rows [start, start + count) in batches bounded by
     * `budget` each, giving each batch before reading the next. A column with
     * no bound, or whose bound passes the budget, is read alone (see
     * `alone_rows`). With `copies`, a bound counts `level_copies`.
     */
    private *bounded_parts(
        start: number,
        count: number,
        columns: readonly number[],
        budget: number,
        copies = false,
    ): Generator<BoundedPart, void> {
        const position = new Map(columns.map((column, k) => [column, k]));
        const plan = this.plan_reads(columns, start, start + count, budget, false, copies);
        this.expect_reads(...[...plan.batches, ...plan.alone.map((column) => [column])].map((read) => ({ columns: read, start, count })));
        for (const batch of plan.batches) {
            const parts: BoundedPart[] = [];
            this.decode_batch(batch, start, count, (j, decoded, at, n) => {
                parts.push({ k: position.get(batch[j])!, decoded, at, count: n });
            });
            yield* parts;
        }
        for (const column of plan.alone) {
            for (let at = 0; at < count;) {
                const row = start + at;
                const n = Math.min(this.alone_rows(column, row), count - at);
                const parts: BoundedPart[] = [];
                const part = (decoded: TableColumn, offset: number, m: number) => {
                    this.note_values(column, decoded, row + offset, m);
                    parts.push({ k: position.get(column)!, decoded, at: at + offset, count: m });
                };
                if (n <= DECODE_WINDOW_ROWS) this.decode_alone(column, row, n, part);
                // Too much for one read after all: the next try reads fewer rows.
                else if (!this.decode_many(column, row, n, part)) continue;
                yield* parts;
                at += n;
            }
        }
    }

    private read_bounded(
        start: number,
        count: number,
        columns: readonly number[],
        budget: number,
        sink: ColumnSink,
    ): void {
        for (const part of this.bounded_parts(start, count, columns, budget)) {
            sink(part.k, part.decoded, 0, part.at, part.count);
        }
    }

    /**
     * Rows the next read of `column` alone takes from `row`, at most. The
     * footer does not say how often a few stored values repeat, so the first
     * read takes one window. Each later one takes four times the rows of the
     * largest before it, while that many values as long as the longest read
     * so far fit `PARQUET_ALONE_READ_BUDGET`.
     */
    private alone_rows(column: number, row: number): number {
        const window = this.window_rows_at(row);
        const reads = this.alone_reads.get(column);
        if (window === DECODE_WINDOW_ROWS && reads !== undefined && !this.unreadable.has(column)) {
            const rows = Math.min(reads.rows * 4, PARQUET_ALONE_READ_ROWS, this.rows_that_fit(column, reads, row));
            if (rows > DECODE_WINDOW_ROWS) return rows;
        }
        return Math.min(window, DECODE_WINDOW_ROWS - row % DECODE_WINDOW_ROWS);
    }

    private rows_that_fit(column: number, reads: AloneReads, row: number): number {
        const { cell, row_bytes } = this.plans[column];
        const copied = Math.floor(PARQUET_ALONE_READ_BUDGET / (row_bytes + 2 * reads.longest));
        if (cell !== 'categorical' || reads.longest === Number.POSITIVE_INFINITY) return copied;
        // However many rows of one row group are read, each level is held once.
        const shared = Math.floor(PARQUET_ALONE_READ_BUDGET / row_bytes);
        return Math.max(copied, Math.min(shared, this.group_end(row) - row));
    }

    /** Record a read of `count` rows of `column` from `start`, for `alone_rows`. */
    private note_values(column: number, decoded: TableColumn, start: number, count: number): void {
        // A read of a categorical column decodes every level, however few rows
        // it takes: at a window each, those reads take longer than the rows.
        if (decoded.kind !== 'string' && decoded.kind !== 'dictionary') return;
        const reads = this.alone_reads.get(column) ?? { rows: 0, longest: 0, end: 0 };
        reads.longest = Math.max(reads.longest, longest_value(decoded.values));
        reads.rows = Math.max(reads.rows, count);
        if (start <= reads.end) reads.end = Math.max(reads.end, start + count);
        this.alone_reads.set(column, reads);
    }

    /**
     * Read `count` rows of `column` alone, more than a window, for `part`.
     * False when they are too much for one read; fewer are then to be tried.
     *
     * A small file can hold a long value that many rows repeat, after short
     * ones. So of rows not read before, one in each of 256 even stretches,
     * picked at random, is looked at first: as many rows as a window, each with
     * its own copy of its value. That finds any run of long values over two
     * stretches long, and misses 450 scattered ones less than once in 1,000
     * reads. Past that the reader's own memory limit stops the read, as it does
     * a window's.
     */
    private decode_many(
        column: number,
        start: number,
        count: number,
        part: (decoded: TableColumn, at: number, n: number) => void,
    ): boolean {
        const reads = this.alone_reads.get(column)!;
        let decoded: TableColumn;
        try {
            if (
                start + count > reads.end
                && (this.plans[column].cell !== 'categorical' || start + count > this.group_end(start))
            ) {
                const stretch = count / DECODE_WINDOW_ROWS;
                const rows = Array.from({ length: DECODE_WINDOW_ROWS }, (_, i) =>
                    start + Math.floor((i + Math.random()) * stretch));
                for (const [value] of this.read_rows_at(rows, [column])) {
                    if (typeof value === 'string' || value instanceof Uint8Array) {
                        reads.longest = Math.max(reads.longest, value.length);
                    }
                }
                if (count > this.rows_that_fit(column, reads, start)) return false;
            }
            [decoded] = this.decode([column], start, count);
        } catch (error) {
            if (!this.recover(error)) throw error;
            reads.longest = Number.POSITIVE_INFINITY;
            return false;
        }
        part(decoded, 0, count);
        return true;
    }

    /**
     * Batches of at most `PARQUET_BATCH_COLUMNS` columns whose bounds over
     * rows [start, end) fit `budget`: in all (`cumulative`, for a kept
     * block) or per batch. Columns without a bound are read alone; so is a
     * column whose bound does not fit, which, for a cumulative budget, is an
     * overflow.
     */
    private plan_reads(
        columns: readonly number[],
        start: number,
        end: number,
        budget: number,
        cumulative: boolean,
        copies = false,
    ): ReadPlan {
        const batches: number[][] = [];
        const alone: number[] = [];
        let overflow = false;
        let batch: number[] = [];
        let batch_bytes = 0;
        let remaining = budget;
        for (const column of columns) {
            const bound = this.bound(column, start, end) + (copies ? this.level_copies(column, start, end) : 0);
            if (!Number.isFinite(bound)) {
                alone.push(column);
                continue;
            }
            if (bound > (cumulative ? remaining : budget)) {
                alone.push(column);
                if (cumulative) overflow = true;
                continue;
            }
            if (
                batch.length === PARQUET_BATCH_COLUMNS
                || (!cumulative && batch_bytes + bound > budget)
            ) {
                batches.push(batch);
                batch = [];
                batch_bytes = 0;
            }
            batch.push(column);
            batch_bytes += bound;
            remaining -= bound;
        }
        if (batch.length > 0) batches.push(batch);
        return { batches, alone, overflow };
    }

    /**
     * Bytes a read of `column` over rows [start, end) decodes at most, by the
     * footer: exact for numbers; for text and binary, per row plus the
     * chunks' uncompressed bytes. Infinity when a chunk in range may decode a
     * stored value more than once (a dictionary, or DELTA_BYTE_ARRAY).
     */
    bound(column: number, start: number, end: number): number {
        const plan = this.plans[column];
        let bytes = plan.row_bytes * (end - start);
        if (plan.fixed) return bytes;
        const groups = this.group_starts;
        for (let g = this.group_of(start); g < groups.length && groups[g] < end; g++) {
            if (plan.repeats[g]) return Number.POSITIVE_INFINITY;
            bytes += plan.chunk_bytes[g];
        }
        return bytes;
    }

    /**
     * Bytes `bound` leaves out of a read of categorical `column` over several
     * row groups, at most: there the reader copies a level for every row, and
     * no level is longer than its chunk.
     */
    private level_copies(column: number, start: number, end: number): number {
        const plan = this.plans[column];
        if (plan.cell !== 'categorical' || end <= this.group_end(start)) return 0;
        const chunks = plan.chunk_bytes.slice(this.group_of(start), this.group_of(end - 1) + 1);
        return (end - start) * Math.max(...chunks);
    }

    /**
     * An estimate, from the footer, of what a scan of every row of a text
     * column keeps, which column analysis holds as one string a row: per
     * row, plus every chunk's uncompressed bytes counted two bytes each.
     * Every value a chunk stores is decoded at least once, whatever its
     * encoding, so this covers a chunk that starts with a dictionary and
     * falls back to PLAIN pages. A dictionary or DELTA_BYTE_ARRAY chunk may
     * decode to more than its bytes; that excess is not counted. Undefined
     * for other columns: a binary value is kept only as a short preview.
     */
    column_scan_bytes(sheet_index: number, column_index: number): number | undefined {
        if (sheet_index !== 0) return undefined;
        const plan = this.plans[column_index];
        if (plan?.cell !== 'text') return undefined;
        return plan.chunk_bytes.reduce((sum, bytes) => sum + bytes, plan.row_bytes * this.nobs);
    }

    /** Where the row group holding `row` ends. */
    private group_end(row: number): number {
        return this.group_starts[this.group_of(row) + 1] ?? this.nobs;
    }

    /** The row group holding `row`. */
    private group_of(row: number): number {
        const groups = this.group_starts;
        let low = 0;
        let high = groups.length - 1;
        while (low < high) {
            const middle = (low + high + 1) >> 1;
            if (groups[middle] <= row) low = middle;
            else high = middle - 1;
        }
        return low;
    }

    /** 2,048 rows, or fewer (by 256s, at least 256) so a block is estimated at the budget. */
    private choose_block_rows(): number {
        const rows = Math.max(1, this.nobs);
        let per_row = 0;
        this.plans.forEach((plan, column) => {
            const bound = this.bound(column, 0, this.nobs);
            if (Number.isFinite(bound)) per_row += bound / rows;
            else per_row += plan.row_bytes;
        });
        const fit = Math.floor(PARQUET_BLOCK_BUDGET / Math.max(1, per_row) / DECODE_WINDOW_ROWS)
            * DECODE_WINDOW_ROWS;
        return Math.max(DECODE_WINDOW_ROWS, Math.min(PARQUET_BLOCK_ROWS, fit));
    }

    /**
     * Render rows [from, from + n) of decoded `column` (table column
     * `table_column`) into `rows[at + i][k]`; returns the bytes counted.
     */
    private render_column(
        rows: (RenderedCell | null)[][],
        k: number,
        table_column: number,
        labels: ValueLabels | undefined,
        column: TableColumn,
        from: number,
        at: number,
        n: number,
        window_start: number,
    ): number {
        const plan = this.plans[table_column];
        let bytes = 0;
        if (column.kind === 'number' && (plan.cell === 'number')) {
            const format = plan.format;
            for (let i = 0; i < n; i++) {
                const code = column.missing[from + i];
                let cell: RenderedCell;
                if (code === 0) {
                    const value = column.values[from + i];
                    const raw = String(value);
                    const formatted = labels?.get(value)
                        ?? (format !== '' && Number.isFinite(value) ? format_value(value, format) : raw);
                    bytes += raw.length * 2;
                    if (formatted !== raw) bytes += formatted.length * 2;
                    cell = { raw, rawType: 'number', formatted, bold: false, italic: false };
                } else {
                    cell = this.render_missing(code, labels);
                    bytes += 4;
                }
                rows[at + i][k] = cell;
            }
            return bytes;
        }
        for (let i = 0; i < n; i++) {
            const cell = this.render_cell(
                plan, labels, cell_at(column, from + i), window_start + at + i, table_column,
            );
            rows[at + i][k] = cell;
            if (cell === null) continue;
            const raw = cell.raw ?? '';
            bytes += raw.length * 2 + (cell.rawByteLength ?? 0);
            if (cell.formatted !== raw) bytes += cell.formatted.length * 2;
        }
        return bytes;
    }

    private render_missing(code: number, labels: ValueLabels | undefined): RenderedCell {
        const missing = missing_value(code);
        return rendered_cell(
            raw_stata_missing_cell(missing.missing),
            labels?.get(missing) ?? missing.missing,
        );
    }

    /** `render_value`, or null for text too large to show, whose row is then shown blank. */
    private render_cell(
        plan: ColumnPlan,
        labels: ValueLabels | undefined,
        value: TableCell,
        row: number,
        column: number,
    ): RenderedCell | null {
        try {
            return this.render_value(plan, labels, value, row, column);
        } catch (error) {
            if (!(error instanceof TooLargeText)) throw error;
            this.mark_unreadable(row, column);
            return null;
        }
    }

    /** The rendered cell of one value (as `readRowsAt` gives it) of a planned column. */
    private render_value(
        plan: ColumnPlan,
        labels: ValueLabels | undefined,
        value: TableCell,
        row: number,
        column: number,
    ): RenderedCell {
        const raw_cell = this.raw_value(plan, value, row, column);
        return rendered_cell(raw_cell, format_cell(plan, labels, raw_cell, value));
    }

    /** The raw cell of one value of a planned column. */
    private raw_value(plan: ColumnPlan, value: TableCell, row: number, column: number): RawCell {
        if (isMissing(value)) {
            return plan.cell === 'text' || plan.cell === 'decimal'
                || plan.cell === 'binary' || plan.cell === 'categorical'
                ? text_null_cell()
                : raw_stata_missing_cell(value.missing);
        }
        if (value instanceof Uint8Array) return this.binary_raw_cell(value, row, column);
        if (typeof value === 'string') {
            assert_text_size(value);
            return { raw: value, rawType: plan.cell === 'decimal' ? 'number' : 'string' };
        }
        return { raw: String(value), rawType: 'number' };
    }

    protected override render_raw_cell(
        raw_cell: RawCell,
        column: number,
        labels: ValueLabels | undefined,
    ): RenderedCell {
        const raw = raw_cell.raw;
        if (raw === null) return rendered_cell(raw_cell, '');
        if (raw_cell.rawType !== 'number') return rendered_cell(raw_cell, raw);
        const plan = this.plans[column];
        if (is_missing_code(raw)) return rendered_cell(raw_cell, label_for(labels, raw, this.missing_values) ?? raw);
        if (plan.cell === 'decimal') return rendered_cell(raw_cell, raw);
        if (plan.cell === 'bigint') {
            return rendered_cell(raw_cell, format_cell(plan, labels, raw_cell, BigInt(raw)));
        }
        return rendered_cell(raw_cell, format_cell(plan, labels, raw_cell, Number(raw)));
    }

    // ------------------------------------------------------------ raw reads

    protected override read_raw_range(
        start: number,
        end: number,
        columns: readonly number[],
    ): (RawCell | null)[][] {
        const count = end - start;
        if (count <= 0) return [];
        const rows: (RawCell | null)[][] = Array.from(
            { length: count }, () => new Array<RawCell | null>(columns.length),
        );
        if (columns.length === 0) return rows;
        this.checked_once(() => {
            for (const { first, part } of this.parts(columns, start, count)) {
                this.read_bounded(start, count, part, PARQUET_SCAN_BUDGET, (k, column, from, at, n) => {
                    const plan = this.plans[part[k]];
                    for (let i = 0; i < n; i++) {
                        rows[at + i][first + k] = this.raw_value(
                            plan, cell_at(column, from + i), start + at + i, part[k],
                        );
                    }
                });
            }
        });
        this.assert_readable(columns, (row) => row >= start && row < end);
        return rows;
    }

    protected override stored_kind(column: number): StoredColumn['kind'] {
        const plan = this.plans[column];
        if (plan.cell === 'bigint') return 'bigint';
        return plan.fixed ? 'number' : 'text';
    }

    protected override *stored_parts(
        start: number,
        count: number,
    ): Generator<StoredColumnPart, void> {
        const still_open = this.lifecycle_check();
        for (const { first, part } of this.parts(this.all_columns, start, count)) {
            for (const { k, decoded, at, count: rows } of this.bounded_parts(start, count, part, STORED_BYTES_PER_READ, true)) {
                const column = first + k;
                const values = stored_column(decoded);
                if (values.kind === 'text') {
                    // A column read alone was measured as it was read.
                    const longest = this.alone_reads.get(column)?.longest ?? longest_value(values.values);
                    if (longest * 3 + 1 > MAX_TEXT_STRL_BYTES) values.values.forEach(assert_text_size);
                }
                yield { column, values, at, count: rows };
                still_open();
            }
        }
        this.assert_readable(this.all_columns, (row) => row >= start && row < start + count);
    }

    // ------------------------------------------------------------ sparse reads

    /**
     * The `readRowsAt` calls for sorted unique `rows` of strictly increasing
     * table `columns`: rows grouped so each call's first and last are at most
     * `block_rows` apart (inclusive), columns batched by their bounds over that
     * span; a column without a bound, or too large, is read alone (see
     * `alone_calls`).
     */
    private *sparse_calls(
        rows: readonly number[],
        columns: readonly number[],
    ): Generator<{ rows: number[]; positions: number[] }> {
        // The reader reads a call's rows in one pass, decompressing each page
        // once, and keeps no page between calls: batched calls of the same
        // columns are joined while their bounds together stay within
        // `PARQUET_BLOCK_BUDGET`, up to `block_rows` rows a call. So must what
        // it copies, once they are not all in one row group.
        const pending = new Map<string, SparseCall & { rows: number[] }>();
        for (const call of this.sparse_spans(rows, columns)) {
            if (!Number.isFinite(call.bytes)) {
                yield call;
                continue;
            }
            const key = call.positions.join(',');
            const joined = pending.get(key);
            const row_group = joined?.row_group === call.row_group ? call.row_group : undefined;
            if (
                joined !== undefined
                && joined.rows.length + call.rows.length <= this.block_rows
                && joined.bytes + call.bytes <= PARQUET_BLOCK_BUDGET
                && (row_group !== undefined || joined.copied + call.copied <= PARQUET_BLOCK_BUDGET)
            ) {
                joined.rows.push(...call.rows);
                joined.bytes += call.bytes;
                joined.copied += call.copied;
                joined.row_group = row_group;
                continue;
            }
            if (joined !== undefined) yield joined;
            pending.set(key, { ...call, rows: [...call.rows] });
        }
        yield* pending.values();
    }

    /**
     * `sparse_calls` before calls are joined, each with its batch's bounds
     * over its span (infinite for a column read alone).
     */
    private *sparse_spans(
        rows: readonly number[],
        columns: readonly number[],
    ): Generator<SparseCall> {
        const position = new Map(columns.map((column, k) => [column, k]));
        // The rows each set of columns is read alone for.
        const alone: { columns: readonly number[]; rows: number[] }[] = [];
        for (const group of span_groups(rows, this.block_rows)) {
            const [start, end] = [group[0], group[group.length - 1] + 1];
            const plan = this.plan_reads(columns, start, end, PARQUET_BLOCK_BUDGET, false);
            for (const batch of plan.batches) {
                const call = (some: number[]): SparseCall => {
                    const groups = some.map((row) => this.group_of(row));
                    return {
                        rows: some,
                        positions: batch.map((column) => position.get(column)!),
                        bytes: batch.reduce((sum, column) =>
                            sum + this.bound(column, some[0], some[some.length - 1] + 1), 0),
                        copied: batch.reduce((sum, column) => this.plans[column].cell !== 'categorical'
                            ? sum
                            : groups.reduce((all, g) => all + (this.plans[column].chunk_bytes[g] ?? 0), sum), 0),
                        row_group: groups[0] === groups[groups.length - 1] ? groups[0] : undefined,
                    };
                };
                const whole = call(group);
                if (whole.row_group !== undefined || whole.copied <= PARQUET_BLOCK_BUDGET) yield whole;
                else yield* this.by_row_group(group).map(call);
            }
            if (plan.alone.length === 0) continue;
            const same = alone.find(({ columns: held }) => held.length === plan.alone.length
                && held.every((column, k) => column === plan.alone[k]));
            if (same === undefined) alone.push({ columns: plan.alone, rows: [...group] });
            else same.rows.push(...group);
        }
        for (const { columns: lone, rows: wanted } of alone) {
            const groups = wanted.map((row) => this.group_of(row));
            const windows = wanted.map((row) => this.window_rows_at(row));
            for (const column of lone) {
                for (const some of this.alone_calls(column, wanted, groups, windows)) {
                    yield {
                        rows: some, positions: [position.get(column)!], bytes: Number.POSITIVE_INFINITY,
                        copied: 0, row_group: undefined,
                    };
                }
            }
        }
    }

    /** Sorted `rows`, those of each row group apart. */
    private by_row_group(rows: readonly number[]): number[][] {
        const parts = new Map<number, number[]>();
        for (const row of rows) {
            const group = this.group_of(row);
            const part = parts.get(group);
            if (part === undefined) parts.set(group, [row]);
            else part.push(row);
        }
        return [...parts.values()];
    }

    /**
     * Sorted `rows` (in row groups `groups`, where windows decode `windows`
     * rows) in the calls that read `column` alone. A call takes about as long
     * for many rows of the pages it decompresses as for one, so it takes as
     * many as a window decodes, however far apart. The reader gives a value a
     * row group's dictionary repeats once, but copies it for every row in a
     * call over several: a call passes into another row group only while such
     * copies of the most the chunks store would fit `PARQUET_WINDOW_BUDGET`.
     * Values that `copies` are copied within a row group too. That is not
     * limited here: `read_rows_at_call` halves a call the reader has no memory for.
     */
    private *alone_calls(
        column: number,
        rows: readonly number[],
        groups: readonly number[],
        windows: readonly number[],
    ): Generator<number[]> {
        const chunk_bytes = this.plans[column].chunk_bytes;
        let from = 0;
        let most = DECODE_WINDOW_ROWS;
        let copies = 0;
        for (let i = 0; i < rows.length; i++) {
            const stored = chunk_bytes[groups[i]] ?? 0;
            most = Math.min(most, windows[i]);
            copies += stored;
            if (i > from && (
                i - from >= most
                || (groups[i] !== groups[from] && copies > PARQUET_WINDOW_BUDGET)
            )) {
                yield rows.slice(from, i);
                from = i;
                most = windows[i];
                copies = stored;
            }
        }
        if (rows.length > from) yield rows.slice(from);
    }

    /** A raw read fails on a cell of `columns` that could not be read, in rows `wanted`. */
    private assert_readable(columns: readonly number[], wanted: (row: number) => boolean): void {
        for (const column of columns) {
            for (const row of this.unreadable.get(column) ?? []) {
                if (wanted(row)) throw unreadable_cell_error(row);
            }
        }
    }

    private read_rows_at(rows: readonly number[], columns: readonly number[]): TableCell[][] {
        const indices = columns.map((column) => this.plans[column].reader_index);
        this.reads?.expect([{ columns: indices, rows: row_ranges(rows) }]);
        return this.reading(() => this.held_reader().readRowsAt(rows, indices));
    }

    /**
     * `read_rows_at` in parts, each handed to `part` with the positions (in
     * `columns`) it holds: a read the reader stops for want of memory is
     * halved, on a new reader, down to one row and one column; a cell it
     * still cannot read is marked unreadable and left out.
     */
    private read_rows_at_parts(
        rows: readonly number[],
        columns: readonly number[],
        part: (rows: readonly number[], positions: readonly number[], cells: TableCell[][]) => void,
    ): void {
        this.read_rows_at_call(rows, columns.map((_, j) => j), columns, part);
    }

    /** `read_rows_at_parts` of `rows` and the columns at `positions`. */
    private read_rows_at_call(
        rows: readonly number[],
        positions: readonly number[],
        columns: readonly number[],
        part: (rows: readonly number[], positions: readonly number[], cells: TableCell[][]) => void,
    ): void {
        const known = (j: number, row: number) => this.unreadable.get(columns[j])?.has(row) === true;
        if (positions.some((j) => rows.some((row) => known(j, row)))) {
            // Not read again: the other columns, and the other rows of this one.
            if (positions.length > 1) {
                for (const j of positions) this.read_rows_at_call(rows, [j], columns, part);
                return;
            }
            rows = rows.filter((row) => !known(positions[0], row));
        }
        if (rows.length === 0 || positions.length === 0) return;
        let cells: TableCell[][];
        try {
            cells = this.read_rows_at(rows, positions.map((j) => columns[j]));
        } catch (error) {
            if (!this.recover(error)) throw error;
            if (rows.length > 1) {
                const found = this.unreadable_reads;
                const half = rows.length >> 1;
                this.read_rows_at_call(rows.slice(0, half), positions, columns, part);
                this.read_rows_at_call(rows.slice(half), positions, columns, part);
                if (this.unreadable_reads === found) {
                    // Only where the rows lie: the row groups between were not read.
                    for (const row of rows) this.shrink(row, row + 1, rows.length);
                }
            } else if (positions.length > 1) {
                for (const j of positions) this.read_rows_at_call(rows, [j], columns, part);
            } else {
                this.mark_unreadable(rows[0], columns[positions[0]]);
                this.unreadable_reads += 1;
            }
            return;
        }
        part(rows, positions, cells);
    }

    override read_rows_indexed(sheet_index: number, row_indices: ArrayLike<number>): IndexedRows {
        return this.render_indexed(sheet_index, row_indices);
    }

    /**
     * The rows no one asked for yet must cost the ones wanted now nothing:
     * their text is counted after each reader call (for every cell, though a
     * dictionary's cells share it), and a read that fails is as if it had not
     * been made, on a new reader in case it stopped the old one. A column that
     * `copies` could hold far more than `max_text_bytes` before the first count,
     * so a file with one is not read ahead.
     */
    read_rows_ahead(
        sheet_index: number,
        row_indices: ArrayLike<number>,
        max_text_bytes: number,
    ): IndexedRows | undefined {
        if (this.plans.some((plan) => plan.copies)) return undefined;
        let left = max_text_bytes;
        try {
            return this.render_indexed(sheet_index, row_indices, (text_bytes) => {
                left -= text_bytes;
                if (left < 0) throw new TooMuchText();
            });
        } catch (error) {
            if (is_source_file_changed(error)) throw error;
            if (!(error instanceof TooMuchText)) this.renew_reader();
            return undefined;
        }
    }

    /** `row_indices` rendered; `on_text` is told the bytes of text each reader call gave. */
    private render_indexed(
        sheet_index: number,
        row_indices: ArrayLike<number>,
        on_text?: (text_bytes: number) => void,
    ): IndexedRows {
        this.open_reader();
        this.assert_sheet(sheet_index);
        const requested = Array.from(row_indices);
        for (const row of requested) this.assert_row(row);
        if (requested.length === 0) return { rows: [] };
        const columns = this.all_columns;
        if (columns.length === 0) return { rows: requested.map(() => []) };
        const labels = columns.map((column) => this.labels_of(column));
        const materialized = new Map<number, (RenderedCell | null)[]>();
        for (const call of this.sparse_calls(sorted_unique(requested), columns)) {
            this.render_call(call, labels, materialized, on_text);
        }
        return { rows: this.rendered_rows(requested, materialized) };
    }

    /** One `sparse_calls` call of every column, rendered into `materialized`. */
    private render_call(
        call: { rows: number[]; positions: number[] },
        labels: readonly (ValueLabels | undefined)[],
        materialized: Map<number, (RenderedCell | null)[]>,
        on_text?: (text_bytes: number) => void,
    ): void {
        const columns = this.all_columns;
        const call_columns = call.positions.map((k) => columns[k]);
        this.read_rows_at_parts(call.rows, call_columns, (rows, positions, cells) => {
            let text_bytes = 0;
            rows.forEach((row, i) => {
                let out = materialized.get(row);
                if (out === undefined) {
                    out = new Array<RenderedCell | null>(columns.length);
                    materialized.set(row, out);
                }
                positions.forEach((p, j) => {
                    const k = call.positions[p];
                    const value = cells[i][j];
                    const cell = this.render_cell(this.plans[columns[k]], labels[k], value, row, columns[k]);
                    out[k] = cell;
                    // The value itself, which a cell too large to show, or cut short, does not count.
                    text_bytes += value instanceof Uint8Array
                        ? value.length
                        : 2 * (typeof value === 'string' ? value : cell?.raw ?? '').length;
                });
            });
            on_text?.(text_bytes);
        });
    }

    /** `requested` rows from `materialized`, a row that could not be read blank. */
    private rendered_rows(
        requested: readonly number[],
        materialized: ReadonlyMap<number, (RenderedCell | null)[]>,
    ): (RenderedCell | null)[][] {
        return requested.map((row) => {
            const out = materialized.get(row);
            if (out !== undefined && !this.unreadable_rows.has(row)) return out;
            return new Array<RenderedCell | null>(this.all_columns.length).fill(null);
        });
    }

    /**
     * `read_rows_indexed` a call at a time between yields, so a row with a
     * value too large to show is blank here too rather than failing the read.
     */
    override async read_rows_indexed_async(
        sheet_index: number,
        row_indices: ArrayLike<number>,
        is_cancelled: () => boolean,
    ): Promise<IndexedRows> {
        const epoch = this.capture_lifecycle_epoch();
        this.assert_sheet(sheet_index);
        const requested = Array.from(row_indices);
        for (const row of requested) this.assert_row(row);
        this.assert_async_active(epoch, is_cancelled);
        if (requested.length === 0) return { rows: [] };
        if (this.all_columns.length === 0) return { rows: requested.map(() => []) };
        const labels = this.all_columns.map((column) => this.labels_of(column));
        const materialized = new Map<number, (RenderedCell | null)[]>();
        for (const call of this.sparse_calls(sorted_unique(requested), this.all_columns)) {
            this.assert_async_active(epoch, is_cancelled);
            this.render_call(call, labels, materialized);
            await yield_to_event_loop();
            this.assert_async_active(epoch, is_cancelled);
        }
        return { rows: this.rendered_rows(requested, materialized) };
    }

    override async read_raw_columns_indexed_async(
        sheet_index: number,
        row_indices: ArrayLike<number>,
        column_indices: readonly number[],
        is_cancelled: () => boolean,
    ): Promise<IndexedRawColumns> {
        const epoch = this.capture_lifecycle_epoch();
        this.assert_sheet(sheet_index);
        const requested = Array.from(row_indices);
        for (const row of requested) this.assert_row(row);
        for (const column of column_indices) this.assert_column(column);
        this.assert_async_active(epoch, is_cancelled);
        if (requested.length === 0) return { rows: [] };
        if (column_indices.length === 0) return { rows: requested.map(() => []) };
        const columns = [...new Set(column_indices)].sort((a, b) => a - b);
        const materialized = new Map<number, (RawCell | null)[]>();
        const unique = sorted_unique(requested);
        for (const call of this.sparse_calls(unique, columns)) {
            this.assert_async_active(epoch, is_cancelled);
            const call_columns = call.positions.map((k) => columns[k]);
            this.read_rows_at_parts(call.rows, call_columns, (rows, positions, cells) => {
                rows.forEach((row, i) => {
                    let out = materialized.get(row);
                    if (out === undefined) {
                        out = new Array<RawCell | null>(columns.length);
                        materialized.set(row, out);
                    }
                    positions.forEach((p, j) => {
                        const k = call.positions[p];
                        out[k] = this.raw_value(this.plans[columns[k]], cells[i][j], row, columns[k]);
                    });
                });
            });
            await yield_to_event_loop();
            this.assert_async_active(epoch, is_cancelled);
        }
        const wanted = new Set(unique);
        this.assert_readable(columns, (row) => wanted.has(row));
        const rows = await this.project_indexed(
            requested, materialized, columns, column_indices,
            this.async_rows_per_chunk(columns.length), epoch, is_cancelled,
        );
        // Published only if no read found the file changed while this one waited.
        this.assert_async_active(epoch, is_cancelled);
        return { rows };
    }
}

/** Sorted `rows` as the runs of consecutive ones they are made of. */
function row_ranges(rows: readonly number[]): RowRange[] {
    const ranges: [number, number][] = [];
    for (const row of rows) {
        const last = ranges.at(-1);
        if (last !== undefined && row === last[0] + last[1]) last[1] += 1;
        else ranges.push([row, 1]);
    }
    return ranges;
}

/** Row `i` of a decoded column, as `readRowsAt` gives it: a null is `MISSING["."]`. */
function cell_at(column: TableColumn, i: number): TableCell {
    switch (column.kind) {
        case 'number':
            return column.missing[i] ? missing_value(column.missing[i]) : column.values[i];
        case 'bigint':
            return column.missing[i] ? MISSING['.'] : column.values[i];
        case 'dictionary':
            return column.missing?.[i] ? MISSING['.'] : column.values[column.codes[i]];
        default:
            return column.missing?.[i] ? MISSING['.'] : column.values[i];
    }
}

function stored_column(column: TableColumn): StoredColumn {
    switch (column.kind) {
        case 'number':
        case 'bigint':
            return column;
        case 'dictionary':
            return { kind: 'text', values: column.values, codes: column.codes, nulls: column.missing };
        default:
            return { kind: 'text', values: column.values, nulls: column.missing };
    }
}

function sorted_unique(rows: readonly number[]): number[] {
    return [...new Set(rows)].sort((a, b) => a - b);
}

/**
 * Sorted `rows` in groups whose first and last are at most `span` rows apart,
 * inclusive (a number, or one for a group's first row and the next row).
 */
function span_groups(
    rows: readonly number[],
    span: number | ((first: number, row: number) => number),
): number[][] {
    const groups: number[][] = [];
    let group: number[] = [];
    for (const row of rows) {
        const limit = typeof span === 'number' ? span : group.length > 0 ? span(group[0], row) : 0;
        if (group.length > 0 && row - group[0] + 1 > limit) {
            groups.push(group);
            group = [];
        }
        group.push(row);
    }
    if (group.length > 0) groups.push(group);
    return groups;
}

/** Read-only, buffer-backed Parquet source: `git:` URIs and compare originals. */
export class ParquetDataSource extends ParquetReaderSource {
    private constructor(
        reader: ParquetReader,
        private readonly bytes: Uint8Array,
        private readonly options: ParquetSourceOptions,
    ) {
        super(reader);
    }

    protected override reopen_reader(): ParquetReader {
        return openParquet(this.bytes, parquet_reader_options(this.options));
    }

    static async create(
        bytes: Uint8Array,
        options: ParquetSourceOptions = {},
    ): Promise<ParquetDataSource> {
        let reader: ParquetReader | undefined;
        try {
            assert_parquet_footer_length(bytes.subarray(Math.max(0, bytes.length - 8)), bytes.length);
            reader = openParquet(bytes, parquet_reader_options(options));
            assert_parquet_limits(reader);
            const readable = reader.variables.filter((variable) => variable.columnKind !== null);
            assert_safe_sheet_shape(create_workbook_budget(), reader.info.nobs, readable.length, 0);
            assert_value_label_limits(reader, readable, 'Parquet');
            return new ParquetDataSource(reader, bytes, options);
        } catch (error) {
            reader?.close();
            throw parquet_open_error(error);
        }
    }
}
