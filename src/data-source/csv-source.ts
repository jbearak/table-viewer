// src/data-source/csv-source.ts
import { isUtf8 } from 'node:buffer';
import type {
    ColumnWindow,
    DataSource,
    IndexedRows,
    RenderedCell,
    RowWindow,
    StoredRows,
    WorkbookMeta,
} from './interface';
import { build_line_index, build_line_map, split_csv_rows, type LineIndex } from './line-index';
import { text_screen_test, type TextBlock, type TextScreen } from './text-screen';
import { MAX_CSV_COLUMNS, MAX_CSV_FIELD_BYTES } from '../spreadsheet-safety';

/** Bytes of rows `screen_text` tests at a time: about 0.1 ms of work. */
const SCREEN_BLOCK_BYTES = 256 * 1024;

/**
 * DataSource backed by a UTF-8 CSV/TSV byte buffer.
 *
 * Construction cost: one O(n) byte scan (build_line_index) that yields both the
 * row offsets and each row's field count, so the sheet's shape (row and column
 * counts) is known without ever decoding the whole buffer or materialising every
 * parsed row. This matters at scale: the old "decode all + PapaParse all" shape
 * pass transiently held the entire file as a JS string plus a string[][] of every
 * cell (~1 GB RSS at 1M rows). Thereafter, read_rows pays only for the requested
 * window (a byte subarray slice + PapaParse of that fragment).
 *
 * NOTE on byte vs. char offsets: line-index offsets are UTF-8 byte positions.
 * read_rows therefore slices `this.buf` (Uint8Array) using those byte offsets and
 * decodes the fragment with TextDecoder — not via String.prototype.slice, which
 * uses UTF-16 char indices. The two coincide for pure ASCII but diverge for any
 * multibyte characters (e.g. 'é' is 1 UTF-16 char but 2 UTF-8 bytes). The byte-
 * slice approach is correct for all encodings.
 */
export class CsvDataSource implements DataSource {
    readonly truncationMessage?: string;
    /** Per-row field counts before padding, capped to kept rows (save path). */
    readonly originalColumnCounts: Int32Array;
    /**
     * Fields in the shortest record, the header line included: a structural
     * save writes every record at the prospective width, so the Save button's description
     * notes when that pads short rows.
     */
    readonly shortestRecordWidth: number;
    /** Detected line terminator so re-serialization round-trips (save path). */
    readonly lineEnding: '\r\n' | '\r' | '\n';
    /** Verbatim header line (terminator stripped) when row 0 was consumed as the
     *  column names; undefined otherwise. The save path re-prepends it. */
    readonly headerLine?: string;
    /** The text ends inside a quoted field that never closes; saving refuses
     *  (see `LineIndex.endsInsideQuotedField`). Covers the whole file, not
     *  only the rows kept for display. */
    readonly endsInsideQuotedField: boolean;
    /** A closing quote is followed by more text, so a save would respell
     *  rows nobody edited; saving refuses (see
     *  `LineIndex.textAfterClosingQuote`). Covers the whole file. */
    readonly textAfterClosingQuote: boolean;
    private readonly index: LineIndex;
    private readonly _rowCount: number;
    private readonly _colCount: number;
    /** Absolute index row that grid row 0 maps to: 1 when the first row was
     *  consumed as the header, else 0. */
    private readonly _dataStart: number;
    /** Buffer with any leading UTF-8 BOM removed (see constructor). */
    private readonly buf: Uint8Array;
    /** The file's bytes exactly as given, BOM included; `buf` is a view of it. */
    private readonly fileBytes: Uint8Array;
    /** Reused across read_rows: decode() is stateless for non-streaming calls,
     *  so one decoder serves every page request (this is a per-scroll hot path). */
    private readonly decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    /** Structurally immutable after construction; built once (see constructor). */
    private readonly _meta: WorkbookMeta;
    /** Lazily-built row -> source-line map (preview scroll sync only). */
    private _lineMap?: number[];

    /**
     * Async factory mirroring XlsxDataSource.create, so panel-core can build any
     * format via one `await Source.create(...)` without branching on construction
     * style. CSV parsing is synchronous; this just wraps the constructor.
     */
    static async create(
        buf: Uint8Array,
        delimiter: ',' | '\t',
        max_rows: number,
        opts?: { firstRowIsHeader?: boolean },
    ): Promise<CsvDataSource> {
        return new CsvDataSource(buf, delimiter, max_rows, opts);
    }

    constructor(
        buf: Uint8Array,
        private readonly delimiter: ',' | '\t',
        max_rows: number,
        opts?: { firstRowIsHeader?: boolean },
    ) {
        // Strip a leading UTF-8 BOM (EF BB BF) up front so the byte scan and the
        // decoded fragments in read_rows operate on identical content. Otherwise
        // the index would see the BOM as 3 literal bytes before the first field
        // (so a following `"` would NOT be treated as a field start), while the
        // string parser — fed BOM-free text — would open a quoted field. Removing
        // it once here keeps both views aligned; the save path writes it back.
        this.fileBytes = buf;
        this.buf = (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
            ? buf.subarray(3)
            : buf;
        // Pass the delimiter byte so the indexer's field-start quote detection
        // matches the cell parser (a `"` only opens a quoted field at a field
        // start). The index also yields per-row field counts, so the shape below
        // is read straight off the byte scan — no whole-buffer decode or full
        // parse. A trailing newline produces no extra empty row (build_line_index
        // skips the end-of-buffer boundary), matching the cell parser's rule.
        // Only the rows that can be shown (plus a possible header row) are
        // indexed; the rest are just counted for the truncation banner.
        this.index = build_line_index(this.buf, delimiter.charCodeAt(0), max_rows + 1);
        if (this.index.longestFieldBytes > MAX_CSV_FIELD_BYTES) {
            throw new Error(
                `File has a cell too long to open safely (max ${MAX_CSV_FIELD_BYTES / (1024 * 1024)} MiB in one cell). `
                + 'A quote that never closes makes the rest of the file one cell.',
            );
        }
        this.endsInsideQuotedField = this.index.endsInsideQuotedField;
        this.textAfterClosingQuote = this.index.textAfterClosingQuote;

        // When the first row is the header, grid row 0 is the second physical row
        // (_dataStart = 1) and the header's cells become the column names. An empty
        // buffer has no header row, so there is nothing to consume.
        const total = this.index.rowCount;
        const header = (opts?.firstRowIsHeader ?? false) && total > 0;
        this._dataStart = header ? 1 : 0;

        const dataTotal = total - this._dataStart;
        let kept = dataTotal;
        if (dataTotal > max_rows) {
            kept = max_rows;
            this.truncationMessage =
                `Showing ${max_rows.toLocaleString()} of ${dataTotal.toLocaleString()} rows`;
        }
        this._rowCount = kept;

        // colCount spans the header row (when present) and the kept data rows, so a
        // header wider than every data row still shows all of its columns.
        let colCount = header ? this.index.fieldCountOf(0) : 0;
        const originalColumnCounts = this.index.fieldCountsFrom(this._dataStart, kept);
        for (let i = 0; i < kept; i++) {
            if (originalColumnCounts[i] > colCount) colCount = originalColumnCounts[i];
        }
        if (colCount > MAX_CSV_COLUMNS) {
            // Every row read materializes one slot per column, so a single
            // line of commas would make each page of rows cost gigabytes.
            throw new Error(
                `File has too many columns to open safely (max ${MAX_CSV_COLUMNS.toLocaleString('en-US')})`,
            );
        }
        this._colCount = colCount;
        this.originalColumnCounts = originalColumnCounts;
        let shortest = header ? this.index.fieldCountOf(0) : colCount;
        for (let i = 0; i < kept; i++) {
            if (originalColumnCounts[i] < shortest) shortest = originalColumnCounts[i];
        }
        this.shortestRecordWidth = shortest;
        this.lineEnding = detect_line_ending(this.buf, delimiter.charCodeAt(0));

        let columnNames: string[] | undefined;
        if (header) {
            // The row-0 byte slice runs up to the next row's start, so it carries
            // the line terminator; trim those bytes off so headerLine is the
            // verbatim header text (quoting preserved) the save path re-prepends.
            const start = this.index.offsetOf(0);
            let end = this.index.endOffsetOf(0);
            while (end > start && (this.buf[end - 1] === LF || this.buf[end - 1] === CR)) end--;
            this.headerLine = this.decoder.decode(this.buf.subarray(start, end));
            const fields = split_csv_rows(this.headerLine, delimiter)[0] ?? [];
            columnNames = new Array(colCount);
            for (let c = 0; c < colCount; c++) columnNames[c] = c < fields.length ? fields[c] : '';
        }

        this._meta = {
            hasFormatting: false,
            sheets: [{
                name: 'Sheet1',
                unnamedSingleSheet: true,
                rowCount: this._rowCount,
                sourceRowCount: this._rowCount,
                columnCount: this._colCount,
                merges: [],
                hasFormatting: false,
                columnNames,
            }],
        };
    }

    meta(): WorkbookMeta {
        return this._meta;
    }

    /**
     * The file's bytes exactly as parsed, BOM included: what a Structural
     * Basis digests and what the prefix-growth test compares. No copy.
     */
    file_bytes(): Uint8Array {
        return this.fileBytes;
    }

    /**
     * The source bytes of `count` data rows from `start_row` when serializing
     * those rows, unedited, writes exactly these bytes; undefined when it might
     * not. Without a `"`, each field is its own source text and never needs
     * quoting, so only the record terminators are left to check: each must be
     * `line_ending`, the last one included. The caller has checked that the
     * file is UTF-8. No copy.
     */
    verbatim_rows(
        start_row: number,
        count: number,
        delimiter: string,
        line_ending: '\r\n' | '\r' | '\n',
    ): Uint8Array | undefined {
        if (delimiter !== this.delimiter || count <= 0 || start_row < 0 || start_row + count > this._rowCount) {
            return undefined;
        }
        const first = start_row + this._dataStart;
        const bytes = this.buf.subarray(this.index.offsetOf(first), this.index.endOffsetOf(first + count - 1));
        if (bytes.length === 0 || bytes.indexOf(QUOTE) !== -1) return undefined;
        // Every CR and LF outside quotes ends a record, so with one kind of
        // terminator the other byte never appears.
        if (line_ending === '\n') {
            return bytes[bytes.length - 1] === LF && bytes.indexOf(CR) === -1 ? bytes : undefined;
        }
        if (line_ending === '\r') {
            return bytes[bytes.length - 1] === CR && bytes.indexOf(LF) === -1 ? bytes : undefined;
        }
        for (let row = first; row < first + count; row++) {
            const end = this.index.endOffsetOf(row);
            if (end - this.index.offsetOf(row) < 2 || this.buf[end - 1] !== LF || this.buf[end - 2] !== CR) {
                return undefined;
            }
        }
        return bytes;
    }

    /** A block is the rows that begin in one `SCREEN_BLOCK_BYTES` stretch of the file. */
    screen_text(_sheet: number, query: string, locale: string): TextScreen {
        const may_match = text_screen_test(query, locale, this.delimiter);
        const blocks: (TextBlock | undefined)[] = [];
        const offset_of = (row: number) => this.index.offsetOf(row + this._dataStart);
        /** The first row that begins at or past `offset`. */
        const first_row_at = (offset: number): number => {
            let low = 0;
            let high = this._rowCount;
            while (low < high) {
                const middle = (low + high) >>> 1;
                if (offset_of(middle) < offset) low = middle + 1;
                else high = middle;
            }
            return low;
        };
        return {
            block_at: (row) => {
                const at = Math.floor(offset_of(row) / SCREEN_BLOCK_BYTES);
                let block = blocks[at];
                if (block === undefined) {
                    const first = first_row_at(at * SCREEN_BLOCK_BYTES);
                    const last = first_row_at((at + 1) * SCREEN_BLOCK_BYTES) - 1;
                    // Whole records, so the text decodes as `read_rows` decodes it.
                    const text = this.decoder.decode(this.buf.subarray(
                        offset_of(first),
                        this.index.endOffsetOf(last + this._dataStart),
                    ));
                    block = { first, last, may_match: may_match(text) };
                    blocks[at] = block;
                }
                return block;
            },
        };
    }

    /**
     * Undefined where equal bytes might not mean equal cells, or different
     * ones different cells: bytes that are not UTF-8 all read as U+FFFD, and
     * a quoted field that never closes holds the text's last line end.
     */
    stored_rows(sheet_index: number): StoredRows | undefined {
        if (sheet_index !== 0 || this.endsInsideQuotedField || !isUtf8(this.buf)) return undefined;
        return {
            kind: 'text',
            delimiter: this.delimiter,
            bytes: this.buf,
            row_start: (row) => this.index.offsetOf(row + this._dataStart),
            row_end: (row) => this.index.endOffsetOf(row + this._dataStart),
        };
    }

    record_is_blank_line(row: number): boolean {
        const end = this.index.endOffsetOf(row + this._dataStart);
        for (let at = this.index.offsetOf(row + this._dataStart); at < end; at++) {
            const byte = this.buf[at];
            if (byte === 0x0a || byte === 0x0d) return true;
            // A tab separates TSV fields: only one field can be blank.
            if (byte !== 0x20 && (byte !== 0x09 || this.delimiter === '\t')) return false;
        }
        return true;
    }

    read_rows(_sheet: number, start_row: number, count: number): RowWindow {
        const start = Math.max(0, Math.min(start_row, this._rowCount));
        const end = Math.min(start + count, this._rowCount);
        if (start >= end) return { startRow: start, rows: [] };

        // Grid rows are offset past the consumed header row (_dataStart) when in
        // header mode, so a grid row maps to index row (grid row + _dataStart).
        const byteStart = this.index.offsetOf(start + this._dataStart);
        const byteEnd = this.index.endOffsetOf(end - 1 + this._dataStart);

        // Slice the Uint8Array by byte offsets, then decode — correct for multibyte
        // characters. (String.prototype.slice uses UTF-16 char indices, which
        // diverge from UTF-8 byte offsets whenever multibyte chars are present.)
        // ignoreBOM:true so the decoder never strips a leading U+FEFF: the real
        // BOM was already removed at construction, and we need the string indices
        // to line up byte-for-byte with the index scan that produced the offsets.
        const fragment_bytes = this.buf.subarray(byteStart, byteEnd);
        const fragment = this.decoder.decode(fragment_bytes);

        // Use the shared row parser so the cells here always match the per-row
        // field counts the index derived from the same model — no save-path drift.
        const parsed = split_csv_rows(fragment, this.delimiter);

        const rows: (RenderedCell | null)[][] = [];
        for (let i = 0; i < end - start; i++) {
            rows.push(this.to_cells(parsed[i] ?? []));
        }
        return { startRow: start, rows };
    }

    read_rows_indexed(sheet_index: number, row_indices: ArrayLike<number>): IndexedRows {
        if (sheet_index !== 0) {
            throw new RangeError(`sheet index ${sheet_index} out of range (1 sheet)`);
        }
        const requested = Array.from(row_indices);
        for (const row of requested) {
            if (!Number.isInteger(row) || row < 0 || row >= this._rowCount) {
                throw new RangeError(
                    `row index ${row} out of range (${this._rowCount} rows)`,
                );
            }
        }
        if (requested.length === 0) return { rows: [] };

        // Parse only consecutive requested runs. Sorting unique indices lets
        // duplicate/random/reverse requests share decoding work without ever
        // widening a read across an unrequested sparse gap.
        const unique = [...new Set(requested)].sort((a, b) => a - b);
        const materialized = new Map<number, (RenderedCell | null)[]>();
        let position = 0;
        while (position < unique.length) {
            const first = unique[position];
            let run_length = 1;
            while (
                position + run_length < unique.length
                && unique[position + run_length] === first + run_length
            ) {
                run_length += 1;
            }
            const physical_start = first + this._dataStart;
            const physical_end = first + run_length - 1 + this._dataStart;
            const byte_start = this.index.offsetOf(physical_start);
            const byte_end = this.index.endOffsetOf(physical_end);
            const parsed = split_csv_rows(
                this.decoder.decode(this.buf.subarray(byte_start, byte_end)),
                this.delimiter,
            );
            for (let offset = 0; offset < run_length; offset++) {
                materialized.set(first + offset, this.to_cells(parsed[offset] ?? []));
            }
            position += run_length;
        }
        return { rows: requested.map((row) => materialized.get(row)!) };
    }

    read_columns(
        _sheet: number,
        start_row: number,
        count: number,
        column_indices: readonly number[],
    ): ColumnWindow {
        for (const column of column_indices) {
            if (!Number.isInteger(column) || column < 0 || column >= this._colCount) {
                throw new RangeError(
                    `column index ${column} out of range (${this._colCount} columns)`,
                );
            }
        }
        const start = Math.max(0, Math.min(start_row, this._rowCount));
        const end = Math.min(start + count, this._rowCount);
        if (start >= end) return { startRow: start, rows: [] };

        const byte_start = this.index.offsetOf(start + this._dataStart);
        const byte_end = this.index.endOffsetOf(end - 1 + this._dataStart);
        const fragment = this.decoder.decode(this.buf.subarray(byte_start, byte_end));
        const parsed = split_csv_selected_columns(
            fragment,
            this.delimiter,
            column_indices,
        );
        const rows: (RenderedCell | null)[][] = [];
        for (let index = 0; index < end - start; index++) {
            rows.push(this.to_selected_cells(parsed[index] ?? []));
        }
        return { startRow: start, rows };
    }

    /**
     * Row -> 0-based source-line map for the CSV preview pane's scroll sync.
     * Built from the same row boundaries as the grid (so its length always equals
     * the grid's rowCount) and cached, since the preview reads it on every reload.
     */
    lineMap(): number[] {
        if (!this._lineMap) {
            this._lineMap = build_line_map(this.buf, this.index, this._rowCount, this._dataStart);
        }
        return this._lineMap;
    }

    close(): void { /* nothing to release */ }

    private to_cells(row: string[]): (RenderedCell | null)[] {
        const cells: (RenderedCell | null)[] = [];
        for (let c = 0; c < this._colCount; c++) {
            const v = c < row.length ? row[c] : '';
            cells.push(v === '' ? null : {
                raw: v,
                formatted: v,
                bold: false,
                italic: false,
                rawType: 'string',
            });
        }
        return cells;
    }

    private to_selected_cells(row: string[]): (RenderedCell | null)[] {
        return row.map((value) => value === '' ? null : {
            raw: value,
            formatted: value,
            bold: false,
            italic: false,
            rawType: 'string',
        });
    }
}

/** Parse every row boundary but retain text only for requested fields. CSV is
 * inherently sequential, so delimiters and quote state must still be scanned;
 * avoiding string accumulation and cell creation for unrequested fields keeps
 * transform materialization proportional to selected columns rather than sheet
 * width. Requested order and duplicates are preserved. */
export function split_csv_selected_columns(
    text: string,
    delimiter: string,
    column_indices: readonly number[],
): string[][] {
    const requested_positions = new Map<number, number[]>();
    for (let position = 0; position < column_indices.length; position++) {
        const column = column_indices[position];
        const positions = requested_positions.get(column);
        if (positions) positions.push(position);
        else requested_positions.set(column, [position]);
    }

    const rows: string[][] = [];
    let selected = new Array<string>(column_indices.length).fill('');
    // A requested field is built from slices of `text`, joined once, not a
    // character at a time (see split_csv_rows_with in line-index.ts).
    let parts: string[] = [];
    // Start of the pending plain run: text[run, index) belongs to the field.
    let run = 0;
    let field_index = 0;
    let requested = requested_positions.get(0);
    let in_quotes = false;
    let field_start = true;
    let row_dirty = false;

    const take = (end: number) => {
        if (requested && end > run) parts.push(text.slice(run, end));
    };
    const end_field = (end: number) => {
        if (requested) {
            take(end);
            // A lone slice would keep the whole decoded fragment alive for as
            // long as a transform holds this one value, so it is copied: V8
            // flattens the concatenation into a new string before slicing it.
            const field = parts.length === 1 ? (` ${parts[0]}`).slice(1) : parts.join('');
            for (const position of requested) selected[position] = field;
            parts = [];
        }
        field_index += 1;
        requested = requested_positions.get(field_index);
        field_start = true;
    };
    const end_row = (end: number) => {
        end_field(end);
        rows.push(selected);
        selected = new Array<string>(column_indices.length).fill('');
        field_index = 0;
        requested = requested_positions.get(0);
        row_dirty = false;
    };

    for (let index = 0; index < text.length; index++) {
        const character = text[index];
        if (in_quotes) {
            if (character === '"') {
                if (index + 1 < text.length && text[index + 1] === '"') {
                    take(index + 1);
                    run = index + 2;
                    index += 1;
                    continue;
                }
                take(index);
                run = index + 1;
                in_quotes = false;
            }
            continue;
        }
        if (character === '"' && field_start) {
            take(index);
            run = index + 1;
            in_quotes = true;
            field_start = false;
            row_dirty = true;
            continue;
        }
        if (character === delimiter) {
            end_field(index);
            run = index + 1;
            row_dirty = true;
            continue;
        }
        if (character === '\n' || character === '\r') {
            end_row(index);
            if (character === '\r' && index + 1 < text.length && text[index + 1] === '\n') {
                index += 1;
            }
            run = index + 1;
            continue;
        }
        field_start = false;
        row_dirty = true;
    }
    if (row_dirty) end_row(text.length);
    return rows;
}

const LF = 0x0a; // \n
const CR = 0x0d; // \r
const QUOTE = 0x22; // "

/** First *unquoted* line terminator wins; defaults to '\n' for single-line
 *  sources. Mirrors build_line_index's quote rule so a newline embedded in a
 *  quoted field (which is not a row boundary) can't be mistaken for the file's
 *  terminator and silently rewrite every ending on save. Scans the raw bytes
 *  (stopping at the first real terminator) so we never decode the whole buffer
 *  just to learn its line ending. */
function detect_line_ending(buf: Uint8Array, delimiter: number): '\r\n' | '\r' | '\n' {
    let in_quotes = false;
    // A `"` only opens a quoted field at a field start (buffer start, post-
    // delimiter, or post-boundary). The loop returns at the first boundary, so
    // field_start only needs maintaining across delimiters within the first row.
    let field_start = true;
    for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (in_quotes) {
            if (b === QUOTE) {
                if (i + 1 < buf.length && buf[i + 1] === QUOTE) {
                    i++; // escaped quote ("") — consume both, stay quoted
                    continue;
                }
                in_quotes = false; // closing quote
            }
            continue;
        }
        if (b === QUOTE && field_start) {
            in_quotes = true;
            field_start = false;
            continue;
        }
        if (b === delimiter) {
            field_start = true;
            continue;
        }
        if (b === CR) {
            return (i + 1 < buf.length && buf[i + 1] === LF) ? '\r\n' : '\r';
        }
        if (b === LF) return '\n';
        field_start = false;
    }
    return '\n';
}
