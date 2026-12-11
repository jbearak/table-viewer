// src/data-source/line-index.ts

const QUOTE = 0x22;  // "
const LF = 0x0a;     // \n
const CR = 0x0d;     // \r
const COMMA = 0x2c;  // ,
/** Separators other delimited files use (a tab only matters in a CSV: a
 *  quote after the delimiter itself starts a field). A comma is left out:
 *  JSON in a TSV field (`{"a":1,"b":2}`) holds `,"` without being a CSV. */
const FOREIGN_SEPARATORS = new Set([0x3b /* ; */, 0x7c /* | */, 0x09 /* tab */]);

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
    /**
     * True when the text ends inside a quoted field that never closes (the
     * whole file is `id,"note`, say). The parsers read such a field to the end
     * of the text, but its bytes cannot be written back as they were read: a
     * save would either copy the open quote through, swallowing whatever it
     * writes after it, or close the field, changing bytes nobody edited.
     */
    endsInsideQuotedField: boolean;
    /**
     * True when some `"` sits outside RFC 4180 quoting in a way a save would
     * change for other readers: a closing quote followed by more text before
     * the delimiter or line end (`"Hello" she said`), or a whole quoted
     * field under another file type's separator inside an unquoted field
     * (`a;"b; c";d` read with commas). A save writes fields back with standard quoting, so
     * rows nobody edited would change: `"Hello" she said` loses its quotes,
     * and a semicolon-separated file has its fields merged. A quote after
     * other text (`12" ruler`) is respelled `"12"" ruler"`, which CSV readers
     * read the same, so it doesn't count.
     */
    hasIrregularQuote: boolean;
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
    const offsets: number[] = [];
    let row_count = 0;
    if (buf.length > 0) {
        offsets.push(0);
        row_count = 1;
    }
    // Field count for each row (unquoted delimiters + 1), pushed when a row ends.
    // Stays length-aligned with `offsets`: each row contributes one offset (at its
    // start) and one field count (at its end), so both arrays equal rowCount.
    const field_counts: number[] = [];
    let fields = 1;

    let in_quotes = false;
    // True when the next byte begins a fresh field (buffer start, post-delimiter,
    // or post-row-boundary) — only then can a `"` open a quoted field.
    let field_start = true;
    // A quoted field just closed: only a delimiter or a line end may follow.
    let after_close = false;
    let irregular_quote = false;
    // The other file type's separator byte when a quote right after it may
    // open a quoted field under that separator; -1 otherwise.
    let foreign_separator = -1;
    for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (after_close) {
            after_close = false;
            if (b !== delimiter && b !== LF && b !== CR) irregular_quote = true;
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
            foreign_separator = -1;
            continue;
        }
        // A whole quoted field under another separator, inside an unquoted
        // field: `a;"b; c";d` read with commas. It must open right after the
        // separator and close right before it or the line end, so JSON in a
        // TSV field (`{"a":"x;","b":1}`) and a quote after other text
        // (`12" ruler`) are left alone.
        if (b === QUOTE && foreign_separator !== -1) {
            if (i + 1 < buf.length && buf[i + 1] === QUOTE) {
                i++; // an escaped quote inside the candidate field
            } else {
                const next = buf[i + 1];
                if (next === undefined || next === foreign_separator || next === LF || next === CR) {
                    irregular_quote = true;
                }
                foreign_separator = -1;
            }
            field_start = false;
            continue;
        }
        if (b === QUOTE && FOREIGN_SEPARATORS.has(buf[i - 1])) {
            foreign_separator = buf[i - 1];
            field_start = false;
            continue;
        }
        if (b === delimiter) {
            fields++;
            field_start = true;
            continue;
        }
        if (b === LF || b === CR) {
            let next = i + 1;
            if (b === CR && next < buf.length && buf[next] === LF) next++;
            // The row that just ended contributes its field count here; the next
            // row (if any) resets the running tally to a single field.
            if (field_counts.length < retain_rows) field_counts.push(fields);
            fields = 1;
            // A boundary at end-of-buffer does not start a new (empty) row.
            if (next < buf.length) {
                if (row_count <= retain_rows) offsets.push(next);
                row_count++;
            }
            i = next - 1;
            field_start = true;
            foreign_separator = -1;
            continue;
        }
        field_start = false;
    }
    // No trailing newline: the final row never hit a boundary, so flush its count.
    if (field_counts.length < Math.min(row_count, retain_rows)) field_counts.push(fields);

    // Use a typed array for memory; Float64Array (8 bytes/row) -> ~8 MB per 1M rows.
    // Float64Array is required because byte offsets can exceed the signed 32-bit max (~2 GB).
    const arr = Float64Array.from(offsets);
    // Per-row field counts in an Int32Array (4 bytes/row, ~4 MB per 1M rows). A
    // row's field count is bounded by the buffer length, which a 32-bit signed
    // int holds for any file the host will open.
    const counts = Int32Array.from(field_counts);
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
        endsInsideQuotedField: in_quotes,
        hasIrregularQuote: irregular_quote,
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
    let field = '';
    let in_quotes = false;
    // True when the next char begins a fresh field — only then can a `"` open a
    // quoted field. Matches build_line_index's `field_start` gate.
    let field_start = true;
    // True once any char belonging to the current row has been seen. Governs the
    // final-row flush: a terminator at end-of-text leaves this false, so we emit
    // no phantom empty row (matching build_line_index's end-of-buffer rule).
    let row_dirty = false;
    const n = text.length;

    const end_row = () => {
        fields.push(field);
        rows.push(fields.slice());
        fields.length = 0;
        field = '';
        field_start = true;
        row_dirty = false;
    };

    for (let i = 0; i < n; i++) {
        const ch = text[i];
        if (in_quotes) {
            if (ch === '"') {
                if (i + 1 < n && text[i + 1] === '"') {
                    field += raw ? '""' : '"'; // escaped quote ("") -> one literal "
                    i++;
                    continue;
                }
                in_quotes = false; // closing quote
                if (raw) field += '"';
                continue;
            }
            field += ch;
            continue;
        }
        if (ch === '"' && field_start) {
            if (raw) field += '"';
            in_quotes = true;
            field_start = false;
            row_dirty = true;
            continue;
        }
        if (ch === delimiter) {
            fields.push(field);
            field = '';
            field_start = true;
            row_dirty = true;
            continue;
        }
        if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && i + 1 < n && text[i + 1] === '\n') i++; // CRLF
            end_row();
            continue;
        }
        field += ch; // literal char (incl. a stray quote in an unquoted field)
        field_start = false;
        row_dirty = true;
    }
    // Flush the final row only if it carried content (no trailing terminator).
    if (row_dirty) {
        fields.push(field);
        rows.push(fields.slice());
    }
    return rows;
}
