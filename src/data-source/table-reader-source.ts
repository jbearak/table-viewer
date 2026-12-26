import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { raw_stata_missing_cell } from './stata-missing-cell';
import {
    MISSING,
    formatValue,
    isMissing,
    missingCodes,
    missingValue,
    type Cell,
    type Column,
    type DtaError,
    type TableColumn,
    type TableReader,
    type ValueLabels,
    type Variable,
} from '@jbearak/dta-parser';
import { MAX_SHEET_COLUMNS } from '../spreadsheet-safety';
import { SourceFileChangedError } from './source-file';
import {
    DEFERRED_COMPARISON_IDENTITY,
    DEFERRED_FILTER_IDENTITY,
    type ColumnDetails,
    type ColumnFilterMetadata,
    type ColumnWindow,
    type DataSource,
    type DeferredCellIdentity,
    type IndexedRawColumns,
    type IndexedRows,
    type RawCell,
    type RawColumnWindow,
    type RenderedCell,
    type RowWindow,
    type StoredColumn,
    type StoredColumnPart,
    type StoredRows,
    type WorkbookMeta,
} from './interface';

/** Budget for the decoded value labels a table's variables use, shared by
 *  every reader-backed format (Stata and Parquet, in memory or on disk). */
export const MAX_VALUE_LABEL_BYTES = 16 * 1024 * 1024;
export const MAX_VALUE_LABEL_ENTRIES = 65_536;

/**
 * Decoded value labels of every set a variable uses must stay within budget.
 * `format` names the file's format in the message ("Stata", "Parquet").
 */
export function assert_value_label_limits(
    reader: Pick<TableReader, 'valueLabels'>,
    variables: readonly Variable[],
    format = 'Stata',
): void {
    let entries = 0;
    let characters = 0;
    const names = new Set(variables.map((variable) => variable.valueLabels));
    for (const name of names) {
        const labels = name ? reader.valueLabels(name) : undefined;
        if (!labels) continue;
        entries += labels.size;
        for (const label of labels.values()) characters += label.length;
    }
    if (entries > MAX_VALUE_LABEL_ENTRIES) {
        throw new Error(
            `${format} value-label data exceeds the `
            + `${MAX_VALUE_LABEL_ENTRIES.toLocaleString('en-US')} entry safety limit`,
        );
    }
    if (characters * 2 > MAX_VALUE_LABEL_BYTES) {
        throw new Error(`Decoded ${format} value-label data exceeds the memory safety limit`);
    }
}

export const DECODE_WINDOW_ROWS = 256;
const MAX_DECODED_WINDOWS = 8;
const MAX_DECODED_CELLS = DECODE_WINDOW_ROWS * MAX_SHEET_COLUMNS;
const MAX_DECODED_CACHE_BYTES = 16 * 1024 * 1024;
/** Text strLs above this are refused. 1.0 decodes a strL before its size is
 * known, so this is checked after the parser has produced the string. */
export const MAX_TEXT_STRL_BYTES = 16 * 1024 * 1024;
/** Cells decoded between cooperative yields in the async paths. */
const ASYNC_CELLS_PER_CHUNK = 64 * 1024;
export const ASYNC_MAX_ROWS_PER_CHUNK = 4096;
/** Cells `stored_parts` decodes at a time, and bytes, as the file stores them. */
const STORED_CELLS_PER_READ = 512 * 1024;
export const STORED_BYTES_PER_READ = 8 * 1024 * 1024;
/**
 * Rows and cells it decodes at a time of a table with a strL, which many rows
 * may share: the reader copies it for each. It stops a read of too many (see
 * `is_read_too_large`), which is then done in smaller parts.
 */
const STORED_STRL_ROWS_PER_READ = 512;
const STORED_STRL_CELLS_PER_READ = 64 * 1024;
const BINARY_IDENTITY_CHUNK_BYTES = 256 * 1024;
const BINARY_GSO_PREVIEW_BYTES = 32;
const BINARY_GSO_COMPARISON_PREFIX = 'stata-binary:sha256:';
/** Decoded binary strLs kept so rereads share one identity (and its digest). */
const MAX_BINARY_CACHE_ENTRIES = 256;
const MAX_BINARY_CACHE_BYTES = 16 * 1024 * 1024;
const MISSING_CODE = /^\.[a-z]?$/u;
// Called once per cell. Bundled, a call to an import goes through a getter
// for the CommonJS package's export; local bindings skip it (about 10% of a
// rendered page).
const format_value = formatValue;
const missing_value = missingValue;

/** Whether a raw number is a missing code. Formatted numbers never start with `.`. */
export function is_missing_code(raw: string): boolean {
    return raw.charCodeAt(0) === 0x2e && MISSING_CODE.test(raw);
}

/**
 * The missing values a reader's value label sets are keyed by. Each reader
 * package makes its own objects (`@jbearak/dta-parser` for `.dta`,
 * `pqparser` for Parquet), and a set is looked up by identity.
 */
export type MissingValues = typeof MISSING;

export function label_for(
    labels: ValueLabels | undefined,
    raw: string,
    missing: MissingValues = MISSING,
): string | undefined {
    if (labels === undefined) return undefined;
    if (is_missing_code(raw)) return labels.get(missing[raw]);
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? labels.get(numeric) : undefined;
}

export function filter_metadata_from_labels(
    labels: ValueLabels | undefined,
    missing: MissingValues = MISSING,
): ColumnFilterMetadata | undefined {
    if (!labels || labels.size === 0) return undefined;
    let categorical_codes = false;
    for (const value of labels.keys()) {
        // Missing-value labels describe absence, not a categorical domain.
        if (typeof value === 'number') {
            categorical_codes = true;
            break;
        }
    }
    return {
        categoricalCodes: categorical_codes,
        valueLabel: (raw) => label_for(labels, raw, missing),
    };
}

export async function yield_to_event_loop(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
}

function is_strictly_increasing(values: ArrayLike<number>): boolean {
    for (let index = 1; index < values.length; index++) {
        if (values[index] <= values[index - 1]) return false;
    }
    return true;
}

/** A binary value as the parser returned it, with its bounded display preview. */
interface BinaryGso {
    readonly kind: 'binary-gso';
    readonly bytes: Uint8Array;
    readonly formatted: string;
    key?: string;
}

function binary_gso(bytes: Uint8Array): BinaryGso {
    const preview_length = Math.min(bytes.length, BINARY_GSO_PREVIEW_BYTES);
    let preview = '';
    for (let offset = 0; offset < preview_length; offset++) {
        preview += bytes[offset].toString(16).padStart(2, '0');
    }
    const suffix = bytes.length > preview_length ? '…' : '';
    return {
        kind: 'binary-gso',
        bytes,
        formatted: `binary (${bytes.length} bytes): ${preview}${suffix}`,
    };
}

export function rendered_cell(raw_cell: RawCell, formatted: string): RenderedCell {
    const cell = raw_cell as RenderedCell;
    cell.formatted = formatted;
    cell.bold = false;
    cell.italic = false;
    return cell;
}

export interface CachedWindow {
    readonly rows: (RenderedCell | null)[][];
    readonly cellCount: number;
    readonly byteCount: number;
}

/** How a source names its format in errors. */
export interface SourceNaming {
    /** `Stata` or `Parquet`: "Stata source is closed". */
    readonly format: string;
    /** The message for a read the package calls corrupt (`DTA_CORRUPT`). */
    readonly corrupt: string;
    /** The message for any other failed read. */
    readonly failed: string;
}

export interface TableShape {
    /** The table's columns, in order. */
    readonly variables: readonly Variable[];
    readonly estimatedRowBytes: number;
    readonly naming: SourceNaming;
    /** The header tooltip's details, by column (see `SheetMeta.columnDetails`). */
    readonly columnDetails?: (ColumnDetails | null)[];
}

/**
 * Read-only source over a dta-parser `TableReader`. The reader seeks and
 * decodes; this class keeps a small cache of rendered windows, applies value
 * labels and display formats, reads in bounded chunks for the async paths,
 * and gives binary values deferred identities.
 *
 * The cell loops here are the `.dta` ones (#309 tuned them). A format whose
 * columns take other kinds overrides `render_window`, `read_raw_range`, and
 * `render_raw_cell` rather than adding a branch to them.
 */
/**
 * The reader calls this source makes. dta-parser 1.2 added
 * `valueLabelNames`, `characteristics` and `notes` to `TableReader`;
 * pqparser's Parquet reader has none of them, and nothing here calls them.
 */
export type SourceReader = Omit<TableReader, 'valueLabelNames' | 'characteristics' | 'notes'>;

export class TableReaderSource<R extends SourceReader = SourceReader> implements DataSource {
    protected readonly _meta: WorkbookMeta;
    protected readonly nobs: number;
    protected readonly variables: readonly Variable[];
    protected readonly all_columns: readonly number[];
    protected readonly naming: SourceNaming;
    private readonly windows = new Map<string, CachedWindow>();
    private window_cache_cells = 0;
    private window_cache_bytes = 0;
    private reader_handle?: R;
    private lifecycle_epoch = 0;
    /** Whether `checked_once` is running, which checks the file for the reads in it. */
    private check_later = false;
    private readonly binaries = new Map<string, TableBinaryIdentity>();
    private binary_bytes = 0;
    /** The missing values the reader's value label sets are keyed by. */
    protected readonly missing_values: MissingValues = MISSING;

    protected constructor(reader: R, shape: TableShape) {
        this.reader_handle = reader;
        this.naming = shape.naming;
        this.nobs = reader.info.nobs;
        this.variables = shape.variables;
        this.all_columns = shape.variables.map((_, index) => index);
        this._meta = {
            hasFormatting: true,
            sheets: [{
                name: 'Sheet1',
                unnamedSingleSheet: true,
                rowCount: this.nobs,
                sourceRowCount: this.nobs,
                columnCount: this.variables.length,
                estimatedRowBytes: shape.estimatedRowBytes,
                pagedByMeasuredText: true,
                readsFileOnDemand: true,
                merges: [],
                hasFormatting: true,
                columnNames: this.variables.map((variable) => variable.name),
                ...(shape.columnDetails === undefined ? {} : { columnDetails: shape.columnDetails }),
            }],
        };
    }

    meta(): WorkbookMeta {
        return this._meta;
    }

    /** Every Stata type but strL takes the same room in each row. */
    rows_weigh_alike(_sheet_index: number): boolean {
        return this.variables.every(({ type }) => type !== 'strL');
    }

    read_rows(sheet_index: number, start_row: number, count: number): RowWindow {
        this.open_reader();
        this.assert_sheet(sheet_index);
        const start = this.clamp_start(start_row);
        const end = Math.min(start + Math.max(0, count), this.nobs);
        return { startRow: start, rows: this.read_range(start, end, this.all_columns) };
    }

    read_rows_indexed(sheet_index: number, row_indices: ArrayLike<number>): IndexedRows {
        this.open_reader();
        this.assert_sheet(sheet_index);
        const requested = Array.from(row_indices);
        for (const row of requested) this.assert_row(row);
        if (requested.length === 0) return { rows: [] };
        const materialized = new Map<number, (RenderedCell | null)[]>();
        for (const { start, count } of row_runs(requested, DECODE_WINDOW_ROWS)) {
            const window = this.decoded_window(start, count, this.all_columns);
            for (let offset = 0; offset < count; offset++) {
                materialized.set(start + offset, window.rows[offset]);
            }
        }
        return { rows: requested.map((row) => materialized.get(row)!) };
    }

    async read_rows_indexed_async(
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
        const raw = await this.read_raw_columns_indexed_async(
            sheet_index, requested, this.all_columns, is_cancelled,
        );
        this.assert_async_active(epoch, is_cancelled);
        const labels = this.all_columns.map((column) => this.labels_of(column));
        const rows: (RenderedCell | null)[][] = [];
        for (let row = 0; row < raw.rows.length; row++) {
            rows.push(raw.rows[row].map((cell, column) => cell === null
                ? null
                : this.render_raw_cell(cell, column, labels[column])));
            if ((row + 1) % ASYNC_MAX_ROWS_PER_CHUNK === 0) {
                await yield_to_event_loop();
                this.assert_async_active(epoch, is_cancelled);
            }
        }
        return { rows };
    }

    read_columns(
        sheet_index: number,
        start_row: number,
        count: number,
        column_indices: readonly number[],
    ): ColumnWindow {
        return this.read_column_projection(
            sheet_index, start_row, count, column_indices,
            (start, end, columns) => this.read_range(start, end, columns),
        );
    }

    read_raw_columns(
        sheet_index: number,
        start_row: number,
        count: number,
        column_indices: readonly number[],
    ): RawColumnWindow {
        return this.read_column_projection(
            sheet_index, start_row, count, column_indices,
            (start, end, columns) => this.read_raw_range(start, end, columns),
        );
    }

    async read_raw_columns_async(
        sheet_index: number,
        start_row: number,
        count: number,
        column_indices: readonly number[],
        is_cancelled: () => boolean,
    ): Promise<RawColumnWindow> {
        const epoch = this.capture_lifecycle_epoch();
        this.assert_sheet(sheet_index);
        for (const column of column_indices) this.assert_column(column);
        const start = this.clamp_start(start_row);
        const end = Math.min(start + Math.max(0, count), this.nobs);
        this.assert_async_active(epoch, is_cancelled);
        if (start >= end || column_indices.length === 0) {
            return { startRow: start, rows: Array.from({ length: end - start }, () => []) };
        }
        const columns = [...new Set(column_indices)].sort((a, b) => a - b);
        const per_chunk = this.async_scan_rows_per_chunk(columns.length);
        const rows: (RawCell | null)[][] = [];
        for (let row = start; row < end;) {
            this.assert_async_active(epoch, is_cancelled);
            const chunk = Math.min(per_chunk, end - row);
            rows.push(...this.read_raw_range(row, row + chunk, columns));
            row += chunk;
            if (row < end) {
                await yield_to_event_loop();
                this.assert_async_active(epoch, is_cancelled);
            }
        }
        this.assert_async_active(epoch, is_cancelled);
        return { startRow: start, rows: project(rows, columns, column_indices) };
    }

    stored_rows(sheet_index: number): StoredRows {
        this.assert_sheet(sheet_index);
        return {
            kind: 'table',
            column_kinds: this.all_columns.map((column) => this.stored_kind(column)),
            parts: (start, count) => this.stored_parts(start, count),
        };
    }

    protected stored_kind(column: number): StoredColumn['kind'] {
        return this.variables[column].type.startsWith('str') ? 'text' : 'number';
    }

    /** See `StoredTableRows.parts`. */
    protected *stored_parts(start: number, count: number): Generator<StoredColumnPart, void> {
        const still_open = this.lifecycle_check();
        if (this.all_columns.length === 0) return;
        const strl = this.variables.some((variable) => variable.type === 'strL');
        const row_bytes = this._meta.sheets[0].estimatedRowBytes!;
        let per_read = Math.max(1, Math.min(
            strl ? STORED_STRL_ROWS_PER_READ : Number.POSITIVE_INFINITY,
            Math.floor((strl ? STORED_STRL_CELLS_PER_READ : STORED_CELLS_PER_READ) / this.all_columns.length),
            Math.floor(STORED_BYTES_PER_READ / Math.max(1, row_bytes)),
        ));
        for (let at = 0; at < count;) {
            const rows = Math.min(per_read, count - at);
            let decoded: Column[];
            try {
                decoded = this.decode(this.all_columns, start + at, rows) as Column[];
            } catch (error) {
                if (rows === 1 || !is_read_too_large(error)) throw error;
                per_read = Math.ceil(rows / 2);
                continue;
            }
            for (let column = 0; column < decoded.length; column++) {
                const values = decoded[column];
                if (values.kind === 'string' && this.variables[column].type === 'strL') {
                    values.values.forEach(assert_text_strl_size);
                }
                yield {
                    column,
                    values: values.kind === 'number'
                        ? { kind: 'number', values: values.values, missing: missingCodes(values) }
                        : { kind: 'text', values: values.values },
                    at,
                    count: rows,
                };
                still_open();
            }
            at += rows;
        }
    }

    async read_raw_columns_indexed_async(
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
        const per_chunk = this.async_rows_per_chunk(columns.length);
        const materialized = new Map<number, (RawCell | null)[]>();
        let since_yield = 0;
        for (const { start, count } of row_runs(requested, per_chunk)) {
            this.assert_async_active(epoch, is_cancelled);
            this.read_raw_range(start, start + count, columns).forEach(
                (row, offset) => materialized.set(start + offset, row),
            );
            since_yield += count;
            if (since_yield >= per_chunk) {
                since_yield = 0;
                await yield_to_event_loop();
                this.assert_async_active(epoch, is_cancelled);
            }
        }
        const rows = await this.project_indexed(
            requested, materialized, columns, column_indices, per_chunk, epoch, is_cancelled,
        );
        // Published only if no read found the file changed while this one waited.
        this.assert_async_active(epoch, is_cancelled);
        return { rows };
    }

    column_filter_metadata(
        sheet_index: number,
        column_index: number,
    ): ColumnFilterMetadata | undefined {
        this.open_reader();
        this.assert_sheet(sheet_index);
        this.assert_column(column_index);
        return filter_metadata_from_labels(this.labels_of(column_index), this.missing_values);
    }

    async column_filter_metadata_async(
        sheet_index: number,
        column_index: number,
        is_cancelled: () => boolean,
    ): Promise<ColumnFilterMetadata | undefined> {
        const epoch = this.capture_lifecycle_epoch();
        this.assert_async_active(epoch, is_cancelled);
        return this.column_filter_metadata(sheet_index, column_index);
    }

    close(): void {
        if (this.reader_handle === undefined) return;
        this.lifecycle_epoch += 1;
        this.windows.clear();
        this.binaries.clear();
        this.binary_bytes = 0;
        this.window_cache_cells = 0;
        this.window_cache_bytes = 0;
        this.on_close();
        const reader = this.reader_handle;
        this.reader_handle = undefined;
        reader.close();
    }

    /** @internal Used only by the module-private TableBinaryIdentity capability. */
    async resolve_binary_comparison_key(
        binary: BinaryGso,
        is_cancelled: () => boolean,
    ): Promise<string> {
        const epoch = this.capture_lifecycle_epoch();
        this.assert_async_active(epoch, is_cancelled);
        if (binary.key !== undefined) return binary.key;
        const hash = createHash('sha256');
        for (let at = 0; at < binary.bytes.length; at += BINARY_IDENTITY_CHUNK_BYTES) {
            if (at > 0) {
                await yield_to_event_loop();
                this.assert_async_active(epoch, is_cancelled);
            }
            hash.update(binary.bytes.subarray(at, at + BINARY_IDENTITY_CHUNK_BYTES));
        }
        this.assert_async_active(epoch, is_cancelled);
        binary.key = `${BINARY_GSO_COMPARISON_PREFIX}${hash.digest('hex')}`
            + `:${binary.bytes.length}`;
        return binary.key;
    }

    /** @internal Used only by the module-private TableBinaryIdentity capability. */
    async binary_exactly_equals(
        binary: BinaryGso,
        other_source: TableReaderSource,
        other: BinaryGso,
        is_cancelled: () => boolean,
    ): Promise<boolean> {
        const epoch = this.capture_lifecycle_epoch();
        const other_epoch = other_source.capture_lifecycle_epoch();
        const assert_active = () => {
            this.assert_async_active(epoch, is_cancelled);
            other_source.assert_async_active(other_epoch, is_cancelled);
        };
        if (binary.bytes.length !== other.bytes.length) return false;
        if (binary.key !== undefined && other.key !== undefined) return binary.key === other.key;
        for (let at = 0; at < binary.bytes.length; at += BINARY_IDENTITY_CHUNK_BYTES) {
            if (at > 0) await yield_to_event_loop();
            assert_active();
            const end = at + BINARY_IDENTITY_CHUNK_BYTES;
            if (Buffer.compare(binary.bytes.subarray(at, end), other.bytes.subarray(at, end)) !== 0) {
                return false;
            }
        }
        assert_active();
        return true;
    }

    /**
     * Rows a rendered window holding `row` decodes at most: a power of two that
     * divides `DECODE_WINDOW_ROWS`, the same for every row of its
     * `DECODE_WINDOW_ROWS`-row stretch. A source of very large rows decodes
     * fewer, and so does `read_range` for a window too wide to keep.
     */
    protected window_rows_at(_row: number): number {
        return DECODE_WINDOW_ROWS;
    }

    /** Forget every rendered window kept, as for cells a later read found out about. */
    protected forget_windows(): void {
        this.windows.clear();
        this.window_cache_cells = 0;
        this.window_cache_bytes = 0;
    }

    /** Read with `reader` from now on, closing the one it replaces. */
    protected replace_reader(reader: R): void {
        const old = this.reader_handle;
        if (old === undefined) {
            reader.close();
            throw new Error(`${this.naming.format} source is closed`);
        }
        // Rendered windows kept are plain cells, and the new reader reads the same file.
        this.reader_handle = reader;
        try {
            old.close();
        } catch {
            // A reader that stopped may fail to close; the new one reads.
        }
    }

    protected open_reader(): R {
        const reader = this.held_reader();
        // Every read starts here, including one a kept window or block would
        // answer, which no read's own check would catch: the file is looked
        // at now (one fstat), and a source whose file changed answers nothing
        // from then on.
        if (this.file_changed()) throw new SourceFileChangedError(this.naming.format);
        return reader;
    }

    /**
     * The reader, for a read `open_reader` already started (it runs per
     * column of a read), or for a check that compares the file itself:
     * checks only the latch.
     */
    protected held_reader(): R {
        if (this.reader_handle === undefined) {
            throw new Error(`${this.naming.format} source is closed`);
        }
        if (this.file_change_found()) throw new SourceFileChangedError(this.naming.format);
        return this.reader_handle;
    }

    /**
     * Whether a check already found the source's file changed on disk since
     * it opened (see `assert_source_current`), without looking at it again.
     */
    protected file_change_found(): boolean {
        return false;
    }

    /**
     * Whether the source's file changed on disk since it opened, checking it
     * now. Such a source reads nothing more, kept windows included; the file
     * is loaded again instead.
     */
    file_changed(): boolean {
        return this.file_change_found();
    }

    /** Called by `close()` before the reader closes. */
    protected on_close(): void {}

    protected labels_of(column: number): ValueLabels | undefined {
        const name = this.variables[column].valueLabels;
        return name ? this.held_reader().valueLabels(name) : undefined;
    }

    /** Rows read between yields by `read_raw_columns_indexed_async`. */
    protected async_rows_per_chunk(column_count: number): number {
        return Math.max(1, Math.min(
            ASYNC_MAX_ROWS_PER_CHUNK,
            Math.floor(ASYNC_CELLS_PER_CHUNK / Math.max(1, column_count)),
        ));
    }

    /** Rows read between yields by `read_raw_columns_async`. */
    protected async_scan_rows_per_chunk(column_count: number): number {
        return this.async_rows_per_chunk(column_count);
    }

    /** Put sparse rows read into `materialized` back in the order asked for. */
    protected async project_indexed(
        requested: readonly number[],
        materialized: ReadonlyMap<number, (RawCell | null)[]>,
        columns: readonly number[],
        column_indices: readonly number[],
        per_chunk: number,
        epoch: number,
        is_cancelled: () => boolean,
    ): Promise<(RawCell | null)[][]> {
        const rows: (RawCell | null)[][] = [];
        for (let at = 0; at < requested.length; at += per_chunk) {
            this.assert_async_active(epoch, is_cancelled);
            for (const row of requested.slice(at, at + per_chunk)) rows.push(materialized.get(row)!);
            if (at + per_chunk < requested.length) await yield_to_event_loop();
        }
        this.assert_async_active(epoch, is_cancelled);
        return project(rows, columns, column_indices);
    }

    private read_column_projection<C>(
        sheet_index: number,
        start_row: number,
        count: number,
        column_indices: readonly number[],
        read_range: (start: number, end: number, columns: readonly number[]) => (C | null)[][],
    ): { startRow: number; rows: (C | null)[][] } {
        this.open_reader();
        this.assert_sheet(sheet_index);
        for (const column of column_indices) this.assert_column(column);
        const start = this.clamp_start(start_row);
        const end = Math.min(start + Math.max(0, count), this.nobs);
        if (start >= end || column_indices.length === 0) {
            return { startRow: start, rows: Array.from({ length: end - start }, () => []) };
        }
        if (is_strictly_increasing(column_indices)) {
            return { startRow: start, rows: read_range(start, end, column_indices) };
        }
        const columns = [...new Set(column_indices)].sort((a, b) => a - b);
        return {
            startRow: start,
            rows: project(read_range(start, end, columns), columns, column_indices),
        };
    }

    private read_range(
        start: number,
        end: number,
        columns: readonly number[],
    ): (RenderedCell | null)[][] {
        const rows: (RenderedCell | null)[][] = [];
        for (let row = start; row < end;) {
            const window_rows = this.window_rows_at(row);
            const chunk = Math.floor(row / DECODE_WINDOW_ROWS) * DECODE_WINDOW_ROWS;
            let window_start = chunk + Math.floor((row - chunk) / window_rows) * window_rows;
            let window_end = Math.min(window_start + window_rows, this.nobs);
            if ((window_end - window_start) * columns.length > MAX_DECODED_CELLS) {
                // Too wide for `decoded_window` to keep: every page in it would
                // decode all of it again. Decode only the rows asked for.
                window_start = row;
                window_end = Math.min(window_end, end);
            }
            const window = this.decoded_window(window_start, window_end - window_start, columns);
            const offset = row - window_start;
            const take = Math.min(window.rows.length - offset, end - row);
            rows.push(...window.rows.slice(offset, offset + take));
            row += take;
        }
        return rows;
    }

    /** Decode rows [start, end) of strictly increasing `columns` as raw cells. */
    protected read_raw_range(
        start: number,
        end: number,
        columns: readonly number[],
    ): (RawCell | null)[][] {
        const count = end - start;
        if (count <= 0) return [];
        if (columns.length === 0) return Array.from({ length: count }, () => []);
        const decoded = this.decode(columns, start, count) as Column[];
        const rows: (RawCell | null)[][] = Array.from(
            { length: count }, () => new Array<RawCell | null>(columns.length),
        );
        decoded.forEach((column, k) => {
            const strl = this.variables[columns[k]].type === 'strL';
            const codes = column.kind === 'number' ? missingCodes(column) : undefined;
            for (let i = 0; i < count; i++) {
                rows[i][k] = this.canonicalize(cell_of(column, codes, i), strl, start + i, columns[k]);
            }
        });
        return rows;
    }

    /** Read table `columns` (the reader's variables of the same index). */
    protected decode(columns: readonly number[], start: number, count: number): TableColumn[] {
        return this.reading(() => this.held_reader().readColumns(columns, { start, count }));
    }

    /**
     * Throw if what the reader reads may no longer be the file it opened
     * over (see `SourceFile.assert_unchanged`). Nothing to check for bytes
     * held in memory.
     */
    protected assert_source_current(): void {}

    /**
     * Run a read of the reader, naming the format in a failure. A read over
     * a file changed since the reader opened fails as that change, whether
     * it threw or not: its values may be the new file's read by the old
     * file's layout, or mix with values read before.
     */
    protected reading<T>(read: () => T): T {
        let result: T;
        try {
            result = read();
        } catch (error) {
            if (this.reader_handle === undefined) throw error;
            this.assert_source_current();
            const detail = error instanceof Error ? error.message : String(error);
            const what = (error as Partial<DtaError>).code === 'DTA_CORRUPT'
                ? this.naming.corrupt
                : this.naming.failed;
            throw new Error(`${what}: ${detail}`, { cause: error });
        }
        if (!this.check_later) this.assert_source_current();
        return result;
    }

    /**
     * Run `read`, which reads the reader many times for one answer, and look
     * at the file once, after the last: a write before or during any of them
     * has moved its change time by then (see `SourceFile.assert_unchanged`).
     * What the reads kept on the way is safe too, since a source whose file
     * changed answers nothing more.
     */
    protected checked_once(read: () => void): void {
        this.check_later = true;
        try {
            read();
        } catch (error) {
            // As in `reading`: what failed may be a mix of two files.
            if (this.reader_handle !== undefined) this.assert_source_current();
            throw error;
        } finally {
            this.check_later = false;
        }
        this.assert_source_current();
    }

    /** Canonical raw representation shared by rendered and raw-only reads. */
    protected canonicalize(cell: Cell, strl: boolean, row: number, column: number): RawCell {
        if (cell instanceof Uint8Array) return this.binary_raw_cell(cell, row, column);
        if (isMissing(cell)) return raw_stata_missing_cell(cell.missing);
        if (typeof cell === 'string') {
            if (strl) assert_text_strl_size(cell);
            return { raw: cell, rawType: 'string' };
        }
        return { raw: String(cell), rawType: 'number' };
    }

    /** A binary value's bounded preview, with deferred comparison and filter identities. */
    protected binary_raw_cell(bytes: Uint8Array, row: number, column: number): RawCell {
        const identity = this.binary_identity(`${row}:${column}`, bytes);
        const raw_cell: RawCell = {
            raw: identity.binary.formatted,
            rawType: 'string',
            rawByteLength: bytes.length,
        };
        Object.defineProperties(raw_cell, {
            [DEFERRED_COMPARISON_IDENTITY]: { value: identity },
            [DEFERRED_FILTER_IDENTITY]: { value: identity },
        });
        return raw_cell;
    }

    private binary_identity(location: string, bytes: Uint8Array): TableBinaryIdentity {
        const cached = this.binaries.get(location);
        if (cached !== undefined) {
            this.binaries.delete(location);
            this.binaries.set(location, cached);
            return cached;
        }
        const identity = new TableBinaryIdentity(this, binary_gso(bytes));
        if (bytes.length > MAX_BINARY_CACHE_BYTES) return identity;
        this.binaries.set(location, identity);
        this.binary_bytes += bytes.length;
        while (this.binaries.size > MAX_BINARY_CACHE_ENTRIES || this.binary_bytes > MAX_BINARY_CACHE_BYTES) {
            const [oldest_key, oldest] = this.binaries.entries().next().value!;
            this.binaries.delete(oldest_key);
            this.binary_bytes -= oldest.binary.bytes.length;
        }
        return identity;
    }

    protected decoded_window(
        start: number,
        count: number,
        columns: readonly number[],
    ): CachedWindow {
        const key = `${start}:${count}:${columns.join(',')}`;
        const cached = this.windows.get(key);
        if (cached) {
            this.windows.delete(key);
            this.windows.set(key, cached);
            return cached;
        }
        const window = this.render_window(start, count, columns);
        if (window.cellCount <= MAX_DECODED_CELLS && window.byteCount <= MAX_DECODED_CACHE_BYTES) {
            this.windows.set(key, window);
            this.window_cache_cells += window.cellCount;
            this.window_cache_bytes += window.byteCount;
            while (
                this.windows.size > MAX_DECODED_WINDOWS
                || this.window_cache_cells > MAX_DECODED_CELLS
                || this.window_cache_bytes > MAX_DECODED_CACHE_BYTES
            ) {
                const oldest_key = this.windows.keys().next().value!;
                const oldest = this.windows.get(oldest_key)!;
                this.windows.delete(oldest_key);
                this.window_cache_cells -= oldest.cellCount;
                this.window_cache_bytes -= oldest.byteCount;
            }
        }
        return window;
    }

    /** Decode and render rows [start, start + count) of strictly increasing `columns`. */
    protected render_window(
        start: number,
        count: number,
        columns: readonly number[],
    ): CachedWindow {
        // Render straight from the parser's values: numbers are labelled and
        // formatted as numbers, without a second pass over raw cells.
        const rows: (RenderedCell | null)[][] = Array.from(
            { length: count }, () => new Array<RenderedCell | null>(columns.length),
        );
        let bytes = 0;
        const decoded = columns.length === 0 ? [] : this.decode(columns, start, count) as Column[];
        decoded.forEach((column, k) => {
            const variable = this.variables[columns[k]];
            const labels = this.labels_of(columns[k]);
            const strl = variable.type === 'strL';
            const codes = column.kind === 'number' ? missingCodes(column) : undefined;
            for (let i = 0; i < count; i++) {
                if (column.kind === 'number' && codes![i] === 0) {
                    // The common cell, built whole: one object of one shape,
                    // not a raw cell that grows three more fields.
                    const value = column.values[i];
                    const raw = String(value);
                    const formatted = labels?.get(value) ?? format_value(value, variable.format);
                    bytes += raw.length * 2;
                    if (formatted !== raw) bytes += formatted.length * 2;
                    rows[i][k] = { raw, rawType: 'number', formatted, bold: false, italic: false };
                    continue;
                }
                let raw_cell: RawCell;
                let formatted: string;
                if (codes !== undefined) {
                    const missing = missing_value(codes[i]);
                    raw_cell = raw_stata_missing_cell(missing.missing);
                    formatted = labels?.get(missing) ?? missing.missing;
                } else {
                    raw_cell = this.canonicalize(column.values[i], strl, start + i, columns[k]);
                    formatted = raw_cell.raw ?? '';
                }
                const raw = raw_cell.raw ?? '';
                bytes += raw.length * 2 + (raw_cell.rawByteLength ?? 0);
                if (formatted !== raw) bytes += formatted.length * 2;
                rows[i][k] = rendered_cell(raw_cell, formatted);
            }
        });
        return { rows, cellCount: count * columns.length, byteCount: bytes };
    }

    /** Render a raw cell of table column `column`, as the window loop would. */
    protected render_raw_cell(
        raw_cell: RawCell,
        column: number,
        labels: ValueLabels | undefined,
    ): RenderedCell {
        const raw = raw_cell.raw ?? '';
        if (raw_cell.rawType !== 'number') return rendered_cell(raw_cell, raw);
        const label = label_for(labels, raw);
        if (is_missing_code(raw)) return rendered_cell(raw_cell, label ?? raw);
        return rendered_cell(
            raw_cell,
            label ?? format_value(Number(raw), this.variables[column].format),
        );
    }

    protected capture_lifecycle_epoch(): number {
        this.open_reader();
        return this.lifecycle_epoch;
    }

    /** Throws an `AbortError` once the source closed since this was called. */
    protected lifecycle_check(): () => void {
        const epoch = this.capture_lifecycle_epoch();
        return () => { if (epoch !== this.lifecycle_epoch) throw this.abort_error(); };
    }

    protected assert_async_active(epoch: number, is_cancelled: () => boolean): void {
        if (epoch !== this.lifecycle_epoch || this.reader_handle === undefined) {
            throw this.abort_error();
        }
        if (is_cancelled()) throw this.abort_error();
        // A read in flight when the file changed, found by another read or
        // by this check (one fstat), publishes nothing: what it read before
        // may be the old file, and what it reads next would not be.
        if (this.file_changed()) throw new SourceFileChangedError(this.naming.format);
    }

    private abort_error(): Error {
        const error = new Error(`${this.naming.format} source read was cancelled.`);
        error.name = 'AbortError';
        return error;
    }

    private clamp_start(start: number): number {
        return Math.max(0, Math.min(start, this.nobs));
    }

    protected assert_sheet(sheet_index: number): void {
        if (!Number.isInteger(sheet_index) || sheet_index !== 0) {
            throw new RangeError(`sheet index ${sheet_index} out of range (1 sheet)`);
        }
    }

    protected assert_row(row: number): void {
        if (!Number.isInteger(row) || row < 0 || row >= this.nobs) {
            throw new RangeError(`row index ${row} out of range (${this.nobs} rows)`);
        }
    }

    protected assert_column(column: number): void {
        if (!Number.isInteger(column) || column < 0 || column >= this.variables.length) {
            throw new RangeError(
                `column index ${column} out of range (${this.variables.length} columns)`,
            );
        }
    }
}

/** Whether a Stata read stopped because the strings of its rows come to too many bytes. */
function is_read_too_large(error: unknown): boolean {
    return error instanceof Error
        && ((error as NodeJS.ErrnoException).code === 'DTA_TOO_LARGE' || is_read_too_large(error.cause));
}

function assert_text_strl_size(value: string | Uint8Array): void {
    if (
        typeof value === 'string'
        && value.length * 3 + 1 > MAX_TEXT_STRL_BYTES
        && Buffer.byteLength(value) + 1 > MAX_TEXT_STRL_BYTES
    ) {
        throw new Error(
            `Stata text strL payload is too large to decode safely `
            + `(max ${MAX_TEXT_STRL_BYTES} bytes)`,
        );
    }
}

/** A cell of `column`; `codes` is `missingCodes(column)` for a number column. */
function cell_of(column: Column, codes: Uint8Array | undefined, row: number): Cell {
    if (column.kind === 'string') return column.values[row];
    const code = codes![row];
    return code === 0 ? column.values[row] : missing_value(code);
}

/** Contiguous runs of the unique sorted rows, each at most `max` long. */
export function row_runs(
    rows: readonly number[],
    max: number,
): Array<{ start: number; count: number }> {
    const unique = [...new Set(rows)].sort((a, b) => a - b);
    const runs: Array<{ start: number; count: number }> = [];
    let position = 0;
    while (position < unique.length) {
        const start = unique[position];
        let count = 1;
        while (
            count < max
            && position + count < unique.length
            && unique[position + count] === start + count
        ) count += 1;
        runs.push({ start, count });
        position += count;
    }
    return runs;
}

/** Reorder (and duplicate) cells read for sorted unique `columns` into `wanted`. */
export function project<C>(rows: C[][], columns: readonly number[], wanted: readonly number[]): C[][] {
    if (columns.length === wanted.length && columns.every((c, i) => c === wanted[i])) return rows;
    const positions = new Map(columns.map((column, index) => [column, index]));
    return rows.map((row) => wanted.map((column) => row[positions.get(column)!]));
}

/** Shared-prototype identity capability for one decoded binary value. */
class TableBinaryIdentity implements DeferredCellIdentity {
    constructor(
        private readonly source: TableReaderSource,
        readonly binary: BinaryGso,
    ) {}

    cachedKey(): string | undefined {
        return this.binary.key;
    }

    resolveKey(is_cancelled: () => boolean): Promise<string> {
        return this.source.resolve_binary_comparison_key(this.binary, is_cancelled);
    }

    exactlyEquals(
        other: DeferredCellIdentity,
        is_cancelled: () => boolean,
    ): boolean | Promise<boolean> | undefined {
        if (!(other instanceof TableBinaryIdentity)) return undefined;
        if (this.binary.bytes.length !== other.binary.bytes.length) return false;
        return this.source.binary_exactly_equals(
            this.binary, other.source, other.binary, is_cancelled,
        );
    }
}
