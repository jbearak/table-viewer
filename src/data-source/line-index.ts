// src/data-source/line-index.ts

const QUOTE = 0x22;  // "
const LF = 0x0a;     // \n
const CR = 0x0d;     // \r
const COMMA = 0x2c;  // ,

export interface LineIndex {
    rowCount: number;
    /** Byte offset where row r begins. */
    offsetOf(r: number): number;
    /** Byte offset where row r ends (start of next row, or buffer end). */
    endOffsetOf(r: number): number;
    /**
     * Number of fields in row r (unquoted delimiters + 1) — i.e. the column
     * count PapaParse would report for that row. Computed in the same scan as
     * the offsets so the CSV source never has to materialise every parsed row
     * just to learn the sheet's shape.
     */
    fieldCountOf(r: number): number;
    /** `fieldCountOf` for the retained rows from `first` on. Not a copy. */
    fieldCountsFrom(first: number, count: number): Int32Array;
    /**
     * True when the text ends inside a quoted field that never closes (the
     * whole file is `id,"note`, say). The parsers read such a field to the end
     * of the text, but its bytes cannot be written back as they were read: a
     * save would either copy the open quote through, swallowing whatever it
     * writes after it, or close the field, changing bytes nobody edited.
     */
    endsInsideQuotedField: boolean;
    /**
     * True when a quoted field's closing quote is followed by more text before
     * the delimiter or line end (`"Hello" she said`). The parsers read that as
     * one field without its quotes (`Hello she said`), and a save writes the
     * field back that way, changing a row nobody edited.
     */
    textAfterClosingQuote: boolean;
    /**
     * Bytes in the longest field, quotes included. One quote that never
     * closes makes the rest of the file a single field.
     */
    longestFieldBytes: number;
}

/** Room made at first for rows averaging this many bytes; shorter ones grow it. */
const EXPECTED_ROW_BYTES = 64;

const grown_rows = (rows: number): number => rows * 2;

/** The first `size` entries: `rows` itself when nearly full, else a copy that frees the rest. */
function trimmed<T extends Uint32Array | Int32Array | Float64Array>(rows: T, size: number): T {
    return (size >= rows.length * 0.75 ? rows.subarray(0, size) : rows.slice(0, size)) as T;
}

/** A copy of `rows` with room for `size` entries. */
function resized<T extends Uint32Array | Int32Array | Float64Array>(rows: T, size: number): T {
    const made = new (rows.constructor as new (length: number) => T)(size);
    made.set(rows);
    return made;
}

/**
 * Single O(n) pass over UTF-8 bytes. A row boundary is an unquoted CR, LF, or
 * CRLF; newlines inside a quoted field do not split a row. Returns byte offsets,
 * so a caller can slice + parse any contiguous row range.
 *
 * Quote handling mirrors PapaParse (RFC 4180): a `"` only opens a quoted field
 * when it is the first byte of a field — at buffer start, or immediately after a
 * row boundary or the field delimiter. A `"` anywhere else is a literal data
 * byte. Inside a quoted field, a doubled `""` is an escaped literal quote (both
 * bytes consumed, still quoted); a lone `"` closes the field. This keeps row
 * boundaries aligned with how `read_rows` re-parses each sliced fragment, so
 * stray quotes in unquoted fields can't merge or split rows differently.
 *
 * `delimiter` is the field-separator byte (',' for CSV, 0x09 tab for TSV); it
 * must match the delimiter passed to PapaParse for the boundary detection to be
 * correct on quoted fields that follow a delimiter.
 *
 * `retain_rows` bounds what is stored: offsets and field counts are kept for
 * rows below it (plus the start of the next row, so `endOffsetOf` works for
 * the last retained row), while `rowCount` still counts every row. A caller
 * that shows only the first N rows then pays for N, not for a file of millions
 * of empty lines. Reading a row past the retained range throws.
 */
export function build_line_index(
    buf: Uint8Array,
    delimiter: number = COMMA,
    retain_rows: number = Number.POSITIVE_INFINITY,
): LineIndex {
    // Both are typed arrays from the start and grown in place of being pushed to:
    // a number[] of a million rows cost 8 MB more, dropped at the end, and up to
    // twice that while it grew. Offsets fit 32 bits below 4 GiB.
    const expected_rows = Math.max(16, Math.min(Math.ceil(buf.length / EXPECTED_ROW_BYTES), retain_rows + 1));
    let offsets: Uint32Array | Float64Array = buf.length < 2 ** 32
        ? new Uint32Array(expected_rows)
        : new Float64Array(expected_rows);
    let offset_count = 0;
    let row_count = 0;
    if (buf.length > 0) {
        offset_count = 1;
        row_count = 1;
    }
    // Field count for each row (unquoted delimiters + 1), pushed when a row ends.
    // Stays length-aligned with `offsets`: each row contributes one offset (at its
    // start) and one field count (at its end), so both arrays equal rowCount.
    let field_counts: Int32Array = new Int32Array(expected_rows);
    let count_count = 0;
    let fields = 1;

    let in_quotes = false;
    // True when the next byte begins a fresh field (buffer start, post-delimiter,
    // or post-row-boundary) — only then can a `"` open a quoted field.
    let field_start = true;
    // A quoted field just closed: only a delimiter or a line end may follow.
    let after_close = false;
    let text_after_close = false;
    // Where the current field's bytes begin, and the longest field so far.
    let field_begin = 0;
    let longest_field = 0;
    for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (after_close) {
            after_close = false;
            if (b !== delimiter && b !== LF && b !== CR) text_after_close = true;
        }
        if (in_quotes) {
            if (b === QUOTE) {
                if (i + 1 < buf.length && buf[i + 1] === QUOTE) {
                    i++; // escaped quote ("") — consume both, stay quoted
                    continue;
                }
                in_quotes = false; // closing quote
                after_close = true;
            }
            continue;
        }
        if (b === QUOTE && field_start) {
            in_quotes = true;
            field_start = false;
            continue;
        }
        if (b === delimiter) {
            fields++;
            field_start = true;
            if (i - field_begin > longest_field) longest_field = i - field_begin;
            field_begin = i + 1;
            continue;
        }
        if (b === LF || b === CR) {
            if (i - field_begin > longest_field) longest_field = i - field_begin;
            let next = i + 1;
            if (b === CR && next < buf.length && buf[next] === LF) next++;
            // The row that just ended contributes its field count here; the next
            // row (if any) resets the running tally to a single field.
            if (count_count < retain_rows) {
                if (count_count === field_counts.length) field_counts = resized(field_counts, grown_rows(count_count));
                field_counts[count_count++] = fields;
            }
            fields = 1;
            // A boundary at end-of-buffer does not start a new (empty) row.
            if (next < buf.length) {
                if (row_count <= retain_rows) {
                    if (offset_count === offsets.length) offsets = resized(offsets, grown_rows(offset_count));
                    offsets[offset_count++] = next;
                }
                row_count++;
            }
            i = next - 1;
            field_begin = next;
            field_start = true;
            continue;
        }
        field_start = false;
    }
    if (buf.length - field_begin > longest_field) longest_field = buf.length - field_begin;
    // No trailing newline: the final row never hit a boundary, so flush its count.
    if (count_count < Math.min(row_count, retain_rows)) {
        if (count_count === field_counts.length) field_counts = resized(field_counts, count_count + 1);
        field_counts[count_count++] = fields;
    }

    // 4 bytes per row each (~8 MB per 1M rows); offsets take 8 in a file of
    // 4 GiB or more. A row's field count is bounded by the buffer length,
    // which a 32-bit signed int holds for any file the host will open.
    const arr = trimmed(offsets, offset_count);
    const counts = trimmed(field_counts, count_count);
    const retained = (r: number, stored: number): number => {
        if (r >= stored && r < row_count) {
            throw new RangeError(`row ${r} is past the ${stored.toLocaleString('en-US')} rows the line index retained`);
        }
        return r;
    };
    return {
        rowCount: row_count,
        offsetOf: (r) => arr[retained(r, arr.length)],
        endOffsetOf: (r) => (r + 1 < row_count ? arr[retained(r + 1, arr.length)] : buf.length),
        fieldCountOf: (r) => counts[retained(r, counts.length)],
        fieldCountsFrom: (first, count) => {
            if (count > 0) retained(first + count - 1, counts.length);
            return counts.subarray(first, first + count);
        },
        endsInsideQuotedField: in_quotes,
        textAfterClosingQuote: text_after_close,
        longestFieldBytes: longest_field,
    };
}

/**
 * Map each grid row to the 0-based source text line where it begins — the data
 * the CSV preview pane needs for scroll synchronization. Row r's value is the
 * number of physical line terminators (LF, CR, or CRLF — CRLF counted once) that
 * appear before row r's start byte, which equals the editor line that row sits
 * on. Embedded newlines inside a quoted field advance the line counter (the
 * editor still renders them as separate lines) but not the row, so a multi-line
 * quoted field correctly leaves a gap in the returned values.
 *
 * Derived from the SAME row boundaries as build_line_index (passed in as
 * `index`), so the result is always exactly `min(rowCount, index.rowCount)` long
 * and can never disagree with the grid's row count. Line counting here needs no
 * quote awareness: the editor treats every physical newline as a line break, and
 * the index already tells us where each row starts.
 *
 * `first_row` is the absolute index row that grid row 0 maps to: 0 normally, or 1
 * when the CSV source consumed row 0 as the header (so the preview still scrolls
 * to the correct source line for each data row). The returned map is indexed by
 * grid row; its values are absolute source line numbers (the header line is just
 * skipped over by the line counter, leaving the data rows correctly numbered).
 */
export function build_line_map(
    buf: Uint8Array,
    index: LineIndex,
    rowCount: number = index.rowCount,
    first_row: number = 0,
): number[] {
    const n = Math.min(rowCount, Math.max(0, index.rowCount - first_row));
    const line_map = new Array<number>(n);
    let line = 0;
    let r = 0; // grid row; the absolute index row is r + first_row
    for (let i = 0; i < buf.length && r < n; i++) {
        // Record the line for every row that starts at byte i (offsets are
        // strictly increasing, so at most one row matches per byte).
        while (r < n && index.offsetOf(r + first_row) === i) {
            line_map[r] = line;
            r++;
        }
        const b = buf[i];
        if (b === LF) {
            line++;
        } else if (b === CR) {
            if (i + 1 < buf.length && buf[i + 1] === LF) i++; // CRLF counts once
            line++;
        }
    }
    // Defensive: any rows whose start offset is at/after buffer end (not emitted
    // by build_line_index) take the final line count.
    while (r < n) { line_map[r] = line; r++; }
    return line_map;
}

/**
 * Parse a decoded CSV/TSV text fragment into rows of string fields, using the
 * EXACT model as build_line_index above. This is the single source of truth for
 * cell values: because the byte scanner (which yields row offsets and per-row
 * field counts) and this string parser apply identical quote/field/terminator
 * rules, the shape derived from the index can never disagree with the cells
 * produced here. That invariant is what keeps the save path lossless — serialize
 * reads `originalColumnCounts` (from the index) and the cell values (from here),
 * and the two always describe the same grid.
 *
 * Rules (mirroring build_line_index):
 *  - A row boundary is an unquoted CR, LF, or CRLF (CRLF consumed as one); a
 *    terminator at end-of-text does NOT create a trailing empty row.
 *  - Fields split on an unquoted `delimiter`.
 *  - A `"` opens a quoted field only at a field start (text start, post-
 *    delimiter, or post-boundary). Inside quotes, `""` is a literal `"` and a
 *    lone `"` closes the field. A `"` anywhere else is a literal data char.
 *
 * The caller must pass text decoded WITHOUT BOM stripping mid-fragment (i.e. a
 * TextDecoder with `ignoreBOM: true`, or a buffer whose leading BOM was already
 * removed) so the string indices line up byte-for-byte with the index scan.
 */
export function split_csv_rows(text: string, delimiter: string): string[][] {
    return split_csv_rows_with(text, delimiter, false);
}

/**
 * The fields of the first record of `text` as their exact source text, quotes
 * and escapes included, under the same rules as {@link split_csv_rows}: each
 * raw field unquotes to the matching parsed field. Rewriting a header whose
 * columns were permuted copies untouched fields byte for byte. Text with no
 * record (empty) yields one empty field, as a blank header line has.
 */
export function split_csv_raw_fields(text: string, delimiter: string): string[] {
    return split_csv_rows_with(text, delimiter, true)[0] ?? [''];
}

function split_csv_rows_with(text: string, delimiter: string, raw: boolean): string[][] {
    const rows: string[][] = [];
    const fields: string[] = [];
    // A field is built from slices of `text` between the characters that end a
    // plain run (quotes, delimiters, terminators), joined once per field.
    // Appending one character at a time would make V8 build a rope node per
    // character, some 32 bytes of heap for each byte of a long cell.
    let parts: string[] = [];
    // Start of the pending plain run: text[run, i) belongs to the field.
    let run = 0;
    let in_quotes = false;
    // True when the next char begins a fresh field — only then can a `"` open a
    // quoted field. Matches build_line_index's `field_start` gate.
    let field_start = true;
    // True once any char belonging to the current row has been seen. Governs the
    // final-row flush: a terminator at end-of-text leaves this false, so we emit
    // no phantom empty row (matching build_line_index's end-of-buffer rule).
    let row_dirty = false;
    const n = text.length;

    const take = (end: number) => {
        if (end > run) parts.push(text.slice(run, end));
    };
    const end_field = (end: number) => {
        take(end);
        fields.push(parts.length === 1 ? parts[0] : parts.join(''));
        parts = [];
    };
    const end_row = (end: number) => {
        end_field(end);
        rows.push(fields.slice());
        fields.length = 0;
        field_start = true;
        row_dirty = false;
    };

    for (let i = 0; i < n; i++) {
        const ch = text[i];
        if (in_quotes) {
            if (ch === '"') {
                if (i + 1 < n && text[i + 1] === '"') {
                    // Escaped quote ("") -> one literal ", or both in raw mode.
                    if (!raw) {
                        take(i + 1);
                        run = i + 2;
                    }
                    i++;
                    continue;
                }
                in_quotes = false; // closing quote
                if (!raw) {
                    take(i);
                    run = i + 1;
                }
            }
            continue;
        }
        if (ch === '"' && field_start) {
            if (!raw) {
                take(i);
                run = i + 1;
            }
            in_quotes = true;
            field_start = false;
            row_dirty = true;
            continue;
        }
        if (ch === delimiter) {
            end_field(i);
            run = i + 1;
            field_start = true;
            row_dirty = true;
            continue;
        }
        if (ch === '\n' || ch === '\r') {
            end_row(i);
            if (ch === '\r' && i + 1 < n && text[i + 1] === '\n') i++; // CRLF
            run = i + 1;
            continue;
        }
        // A literal char (incl. a stray quote in an unquoted field) extends the run.
        field_start = false;
        row_dirty = true;
    }
    // Flush the final row only if it carried content (no trailing terminator).
    if (row_dirty) end_row(n);
    return rows;
}
