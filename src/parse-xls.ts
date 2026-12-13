import { randomBytes } from 'node:crypto';
import { read_compound_file_stream } from './ole-compound-file';
import { MergeIndex } from './webview/merge-index';
import {
    FileSizeLimitExceededError,
    MAX_SHEET_MERGES,
    assert_safe_merge_ranges,
    assert_safe_sheet_count,
    assert_safe_sheet_shape,
    create_workbook_budget,
    type WorkbookBudget,
} from './spreadsheet-safety';
import {
    BLANK_CELL,
    cell_has_formatting,
    densify,
    make_streaming_sheet,
    render_cell,
    working_has_formatting,
    type CellSink,
    type SparseCellSink,
    type WorkingSet,
    type StreamingSheet,
    type StreamingWorkbook,
} from './data-source/cell-fill';
import {
    bounded_number_format_code,
    format_value,
    get_style,
    is_date_format,
    is_valid_excel_date_serial,
    serial_to_iso,
} from './spreadsheet-format';
import type { FontEntry, XfEntry, DateMode } from './spreadsheet-format';
import type { WorkbookData, SheetData, CellData, MergeRange } from './types';

// --- Constants ---

const RECORD_CONTINUE = 0x003C;
const RT_BOF = 0x0809;
const RT_EOF = 0x000A;
const RT_BOUNDSHEET8 = 0x0085;
const RT_DATEMODE = 0x0022;
const RT_SST = 0x00FC;
const RT_FONT = 0x0031;
const RT_XF = 0x00E0;
const RT_FORMAT = 0x041E;
const RT_DIMENSION = 0x0200;
const RT_LABELSST = 0x00FD;
const RT_NUMBER = 0x0203;
const RT_RK = 0x027E;
const RT_MULRK = 0x00BD;
const RT_BOOLERR = 0x0205;
const RT_BLANK = 0x0201;
const RT_MERGECELLS = 0x00E5;
const RT_LABEL = 0x0204;
const RT_FILEPASS = 0x002F;
const RT_FORMULA = 0x0006;
const RT_STRING = 0x0207;
/** Every record type the parser reads; the scan skips the rest. */
const PARSED_RECORD_TYPES: ReadonlySet<number> = new Set([
    RT_BOF, RT_EOF, RT_BOUNDSHEET8, RT_DATEMODE, RT_SST, RT_FONT, RT_XF, RT_FORMAT,
    RT_DIMENSION, RT_LABELSST, RT_NUMBER, RT_RK, RT_MULRK, RT_BOOLERR, RT_BLANK,
    RT_MERGECELLS, RT_LABEL, RT_FILEPASS, RT_FORMULA, RT_STRING,
]);

const BIFF8_VERSION = 0x0600;

// --- Types ---

export interface BiffRecord {
    type: number;
    data: Buffer;
    offset: number;
    /** @internal Used during scanning to collect Continue chunks before final concat */
    _chunks?: Buffer[];
}

export interface ParseResult {
    data: WorkbookData;
    warnings: string[];
}

export interface StringReadResult {
    value: string;
    bytesRead: number;
}

interface SheetEntry {
    name: string;
    offset: number;
}


/** Entries a 16-bit index can name (fonts from an XF, XFs from a cell). */
const MAX_INDEXED_ENTRIES = 65_536;

let malformed_warnings = 0;
/** Logged at most 100 times per workbook: a crafted file can hold millions. */
function warn_malformed_record(message: string): void {
    if (++malformed_warnings > 100) return;
    console.warn(`[parse-xls] ${message}`);
}

// --- Layer 1: Record Scanner ---

export interface ScanResult {
    records: BiffRecord[];
    truncated: boolean;
}

/**
 * Most records a workbook stream may hold, counting only the records the
 * parser reads and their CONTINUE records: the cell count of one full BIFF8
 * sheet (65,536 x 256). Records are held packed (16 bytes each), so the cap
 * bounds the scan's work more than its memory.
 */
export const MAX_XLS_RECORDS = 65_536 * 256;

/** Rows and columns a cell record can name: both are 16-bit. */
const MAX_XLS_ROWS = 65_536;
const MAX_XLS_COLUMNS = 65_536;

/** Record types that add one cell to a sheet's cell table (a MULRK adds its width). */
const CELL_ADDING_TYPES: ReadonlySet<number> = new Set([
    RT_NUMBER, RT_RK, RT_LABELSST, RT_BOOLERR, RT_BLANK, RT_LABEL, RT_FORMULA, RT_STRING,
]);

/** Record types whose CONTINUE records restart a string, so stay chunked. */
const CHUNKED_TYPES: ReadonlySet<number> = new Set([0x00FC /* SST */, RT_LABEL, RT_STRING]);

/** A record's bytes with its CONTINUE records appended, and where each part starts. */
interface ChunkLayout {
    total: Buffer;
    starts: ArrayLike<number>;
}

/**
 * One record of a {@link RecordTable}, built when read and dropped after:
 * its data is sliced from the stream on access.
 */
class ScannedRecord implements BiffRecord {
    constructor(
        readonly type: number,
        readonly offset: number,
        private readonly stream: Buffer,
        private readonly length: number,
        /** How many CONTINUE records follow this one in the stream. */
        private readonly continues: number,
    ) {}

    /** The record's own bytes; for a non-string type, with its CONTINUEs appended. */
    get data(): Buffer {
        const own = this.stream.subarray(this.offset + 4, this.offset + 4 + this.length);
        if (this.continues === 0 || CHUNKED_TYPES.has(this.type)) return own;
        return this.layout().total;
    }

    /** The parts as separate views, for callers that want them (tests). */
    get _chunks(): Buffer[] | undefined {
        if (this.continues === 0 || !CHUNKED_TYPES.has(this.type)) return undefined;
        const { total, starts } = this.layout();
        return Array.from({ length: starts.length }, (_unused, i) =>
            total.subarray(starts[i], i + 1 < starts.length ? starts[i + 1] : total.length));
    }

    has_continues(): boolean {
        return this.continues > 0;
    }

    /** Copies the parts into one buffer without making a view per part. */
    layout(): ChunkLayout {
        const starts = new Float64Array(this.continues + 1);
        let pos = this.offset;
        let size = 0;
        for (let part = 0; part <= this.continues; part++) {
            starts[part] = size;
            const len = this.stream.readUInt16LE(pos + 2);
            size += len;
            pos += 4 + len;
        }
        const total = Buffer.allocUnsafe(size);
        pos = this.offset;
        for (let part = 0; part <= this.continues; part++) {
            const len = this.stream.readUInt16LE(pos + 2);
            this.stream.copy(total, starts[part], pos + 4, pos + 4 + len);
            pos += 4 + len;
        }
        return { total, starts };
    }
}

/** A record's CONTINUE layout, or undefined when it has no CONTINUE records. */
function chunk_layout(rec: BiffRecord): ChunkLayout | undefined {
    if (rec instanceof ScannedRecord) {
        return rec.has_continues() && CHUNKED_TYPES.has(rec.type) ? rec.layout() : undefined;
    }
    if (!rec._chunks) return undefined;
    const starts: number[] = [];
    let running = 0;
    for (const chunk of rec._chunks) {
        starts.push(running);
        running += chunk.length;
    }
    return { total: Buffer.concat(rec._chunks), starts };
}

/**
 * The records of a workbook stream, packed into typed arrays: a type, an
 * offset, a length and a CONTINUE count per record. Readers get transient
 * {@link ScannedRecord} objects, so millions of short records cost what their
 * fields do, not an object and a Buffer view each.
 */
class RecordTable implements Iterable<BiffRecord> {
    private types: Uint16Array;
    private offsets: Float64Array;
    private lengths: Uint16Array;
    private continues: Uint32Array;
    length = 0;

    /** `capacity`: the records the scan will keep, counted beforehand (see scan_record_table). */
    constructor(private readonly stream: Buffer, capacity = 64) {
        const size = Math.max(64, capacity);
        this.types = new Uint16Array(size);
        this.offsets = new Float64Array(size);
        this.lengths = new Uint16Array(size);
        this.continues = new Uint32Array(size);
    }

    /** At most how many cells records [start, end) can add to a sheet's cell table. */
    cell_capacity(start: number, end: number): number {
        let cells = 0;
        for (let index = start; index < end; index++) {
            const type = this.types[index];
            // A MULRK is read with its CONTINUE records appended.
            if (type === RT_MULRK) cells += Math.max(0, Math.floor((this.total_length_at(index) - 6) / 6));
            else if (CELL_ADDING_TYPES.has(type)) cells++;
        }
        return cells;
    }

    push(type: number, offset: number, length: number): void {
        if (this.length === this.types.length) {
            const grow = <T extends Uint16Array | Float64Array | Uint32Array>(old: T): T => {
                const next = new (old.constructor as new (n: number) => T)(old.length * 2);
                next.set(old);
                return next;
            };
            this.types = grow(this.types);
            this.offsets = grow(this.offsets);
            this.lengths = grow(this.lengths);
            this.continues = grow(this.continues);
        }
        this.types[this.length] = type;
        this.offsets[this.length] = offset;
        this.lengths[this.length] = length;
        this.continues[this.length] = 0;
        this.length++;
    }

    add_continue(): void {
        this.continues[this.length - 1]++;
    }

    type_at(index: number): number {
        return this.types[index];
    }

    offset_at(index: number): number {
        return this.offsets[index];
    }

    /** The record's own length, without its CONTINUE records. */
    length_at(index: number): number {
        return this.lengths[index];
    }

    /** The record's length with its CONTINUE records', which follow it in the stream. */
    total_length_at(index: number): number {
        let total = 0;
        let pos = this.offsets[index];
        for (let part = 0; part <= this.continues[index]; part++) {
            const length = this.stream.readUInt16LE(pos + 2);
            total += length;
            pos += 4 + length;
        }
        return total;
    }

    /** The 16-bit field at `at` in the record's own bytes, read in place. */
    uint16_at(index: number, at: number): number {
        return this.stream.readUInt16LE(this.offsets[index] + 4 + at);
    }

    uint32_at(index: number, at: number): number {
        return this.stream.readUInt32LE(this.offsets[index] + 4 + at);
    }

    int32_at(index: number, at: number): number {
        return this.stream.readInt32LE(this.offsets[index] + 4 + at);
    }

    double_at(index: number, at: number): number {
        return this.stream.readDoubleLE(this.offsets[index] + 4 + at);
    }

    at(index: number): BiffRecord {
        return new ScannedRecord(
            this.types[index], this.offsets[index], this.stream, this.lengths[index], this.continues[index],
        );
    }

    *range(start: number, end: number): Generator<BiffRecord> {
        for (let index = start; index < end; index++) yield this.at(index);
    }

    [Symbol.iterator](): Iterator<BiffRecord> {
        return this.range(0, this.length);
    }

    *of_type(type: number): Generator<BiffRecord> {
        for (let index = 0; index < this.length; index++) {
            if (this.types[index] === type) yield this.at(index);
        }
    }
}

/**
 * Split a workbook stream into a packed record table. With `keep`, records of
 * any other type are skipped, along with the CONTINUE records that follow
 * them, so a stream padded with records the parser never reads costs nothing.
 */
function scan_record_table(
    buf: Buffer,
    max_records = MAX_XLS_RECORDS,
    keep?: ReadonlySet<number>,
): { table: RecordTable; truncated: boolean } {
    // Counted first, so the table is sized once: grown by doubling, a dense
    // sheet's 2.5 M records took arrays for 4.2 M, and both copies while growing.
    let kept = 0;
    for (let at = 0; at + 4 <= buf.length && kept <= max_records;) {
        const type = buf.readUInt16LE(at);
        const len = buf.readUInt16LE(at + 2);
        if (at + 4 + len > buf.length) break;
        if (type !== RECORD_CONTINUE && (keep === undefined || keep.has(type))) kept++;
        at += 4 + len;
    }
    const table = new RecordTable(buf, kept + 1);
    let pos = 0;
    let truncated = false;
    let skipping = false;
    // Records and the CONTINUE records attached to them both count.
    let held = 0;
    const hold = () => {
        if (++held > max_records) {
            throw new Error(
                `Workbook has too many records to open safely (max ${max_records.toLocaleString('en-US')})`,
            );
        }
    };

    while (pos + 4 <= buf.length) {
        const type = buf.readUInt16LE(pos);
        const len = buf.readUInt16LE(pos + 2);

        if (pos + 4 + len > buf.length) {
            truncated = true;
            break;
        }
        const offset = pos;
        pos += 4 + len;

        if (type === RECORD_CONTINUE && table.length > 0) {
            if (skipping) continue;
            hold();
            table.add_continue();
            continue;
        }
        skipping = keep !== undefined && !keep.has(type);
        if (skipping) continue;
        hold();
        table.push(type, offset, len);
    }
    return { table, truncated };
}

/**
 * Split a workbook stream into records. A record of a string type (SST,
 * LABEL, STRING) exposes its CONTINUE records as `_chunks`, since each starts
 * a fresh option byte; any other type has them appended to its `data`.
 */
export function scan_records(
    buf: Buffer,
    max_records = MAX_XLS_RECORDS,
    keep?: ReadonlySet<number>,
): ScanResult {
    const { table, truncated } = scan_record_table(buf, max_records, keep);
    return { records: Array.from(table), truncated };
}

// --- Layer 2 Helpers: Decoders ---

const f64_buf = new Float64Array(1);
const u8_view = new Uint8Array(f64_buf.buffer);

export function decode_rk(rk: number): number {
    const is_integer = (rk & 0x02) !== 0;
    const div_100 = (rk & 0x01) !== 0;

    let value: number;
    if (is_integer) {
        value = rk >> 2;
    } else {
        u8_view[0] = 0; u8_view[1] = 0; u8_view[2] = 0; u8_view[3] = 0;
        u8_view[4] = (rk & 0xFC);
        u8_view[5] = (rk >> 8) & 0xFF;
        u8_view[6] = (rk >> 16) & 0xFF;
        u8_view[7] = (rk >> 24) & 0xFF;
        value = f64_buf[0];
    }

    return div_100 ? value / 100 : value;
}

export function read_biff8_string(buf: Buffer, offset: number, char_count: number): StringReadResult {
    let pos = offset;
    if (pos >= buf.length) {
        warn_malformed_record('Skipping truncated BIFF8 string with missing flags byte');
        return { value: '', bytesRead: 0 };
    }
    const flags = buf[pos];
    pos += 1;

    const is_utf16 = (flags & 0x01) !== 0;
    const has_rich_text = (flags & 0x08) !== 0;
    const has_ext_string = (flags & 0x04) !== 0;

    let rich_text_runs = 0;
    let ext_string_size = 0;

    if (has_rich_text) {
        if (pos + 2 > buf.length) {
            warn_malformed_record('Skipping truncated BIFF8 string with missing rich text run count');
            return { value: '', bytesRead: Math.max(0, buf.length - offset) };
        }
        rich_text_runs = buf.readUInt16LE(pos);
        pos += 2;
    }
    if (has_ext_string) {
        if (pos + 4 > buf.length) {
            warn_malformed_record('Skipping truncated BIFF8 string with missing extended string size');
            return { value: '', bytesRead: Math.max(0, buf.length - offset) };
        }
        ext_string_size = buf.readUInt32LE(pos);
        pos += 4;
    }

    let value: string;
    if (is_utf16) {
        const bytes_available = Math.max(0, buf.length - pos);
        const chars_available = Math.floor(bytes_available / 2);
        const chars_to_read = Math.min(char_count, chars_available);
        if (chars_to_read < char_count) {
            warn_malformed_record('Truncated UTF-16 BIFF8 string; returning partial value');
        }
        value = buf.toString('utf16le', pos, pos + chars_to_read * 2);
        pos += chars_to_read * 2;
    } else {
        const chars_to_read = Math.min(char_count, Math.max(0, buf.length - pos));
        if (chars_to_read < char_count) {
            warn_malformed_record('Truncated compressed BIFF8 string; returning partial value');
        }
        // Compressed text is one byte per character, which latin1 decodes as is.
        value = buf.toString('latin1', pos, pos + chars_to_read);
        pos += chars_to_read;
    }

    pos = Math.min(buf.length, pos + rich_text_runs * 4);
    pos = Math.min(buf.length, pos + ext_string_size);

    return { value, bytesRead: pos - offset };
}

/**
 * Read a BIFF8 string from a record that may have CONTINUE chunks.
 * Each CONTINUE chunk starts with a fresh compression flag byte.
 * Falls back to read_biff8_string when there are no chunks.
 */
/**
 * A string's text, decoded a chunk at a time and joined once. Most strings
 * sit in one chunk and are kept as decoded, without an array: allocating one
 * per string slowed 8 M short shared strings from 0.48 s to 0.64-0.79 s.
 */
class TextPieces {
    /** How many strings were joined from an array, for tests. */
    static joined = 0;
    private first: string | undefined;
    private rest: string[] | undefined;

    push(piece: string): void {
        if (this.first === undefined) {
            this.first = piece;
            return;
        }
        if (this.rest === undefined) {
            this.rest = [this.first];
            TextPieces.joined++;
        }
        this.rest.push(piece);
    }

    text(): string {
        return this.rest !== undefined ? this.rest.join('') : this.first ?? '';
    }
}

/** How many strings have been decoded from more than one chunk (TextPieces), for tests. */
export function joined_text_count(): number {
    return TextPieces.joined;
}

function read_biff8_string_chunked(
    rec: BiffRecord, data_offset: number, char_count: number
): StringReadResult {
    const layout = chunk_layout(rec);
    if (!layout) {
        return read_biff8_string(rec.data, data_offset, char_count);
    }
    const total_buf = layout.total;
    const chunk_offsets = layout.starts;

    let abs_pos = data_offset;

    if (abs_pos >= total_buf.length) return { value: '', bytesRead: 0 };
    const flags = total_buf[abs_pos];
    abs_pos += 1;

    const has_rich_text = (flags & 0x08) !== 0;
    const has_ext_string = (flags & 0x04) !== 0;

    let rich_text_runs = 0;
    let ext_string_size = 0;

    if (has_rich_text) {
        if (abs_pos + 2 > total_buf.length) return { value: '', bytesRead: abs_pos - data_offset };
        rich_text_runs = total_buf.readUInt16LE(abs_pos);
        abs_pos += 2;
    }
    if (has_ext_string) {
        if (abs_pos + 4 > total_buf.length) return { value: '', bytesRead: abs_pos - data_offset };
        ext_string_size = total_buf.readUInt32LE(abs_pos);
        abs_pos += 4;
    }

    let is_utf16 = (flags & 0x01) !== 0;
    // Each chunk's text, decoded whole and joined once: a character at a time
    // built a rope node per character, ~32 bytes each.
    const pieces = new TextPieces();
    let chars_remaining = char_count;

    // abs_pos only moves forward, so the chunk holding it is found by a
    // cursor that moves forward too: the last chunk starting at or before
    // abs_pos. Searching from the end on every step was quadratic in the
    // number of CONTINUE records.
    let current_chunk = 0;
    while (chars_remaining > 0 && abs_pos < total_buf.length) {
        while (current_chunk + 1 < chunk_offsets.length && chunk_offsets[current_chunk + 1] <= abs_pos) {
            current_chunk++;
        }

        const chunk_end = current_chunk + 1 < chunk_offsets.length
            ? chunk_offsets[current_chunk + 1]
            : total_buf.length;
        const bytes_left_in_chunk = chunk_end - abs_pos;

        const char_size = is_utf16 ? 2 : 1;
        const chars_in_chunk = Math.min(
            chars_remaining,
            Math.floor(bytes_left_in_chunk / char_size)
        );

        if (is_utf16 && chars_in_chunk === 0 && bytes_left_in_chunk === 1) {
            throw new Error('Truncated UTF-16 input in BIFF8 string continuation');
        }

        if (chars_in_chunk > 0) {
            const bytes = chars_in_chunk * char_size;
            pieces.push(total_buf.toString(is_utf16 ? 'utf16le' : 'latin1', abs_pos, abs_pos + bytes));
            abs_pos += bytes;
            chars_remaining -= chars_in_chunk;
        }

        if (chars_remaining > 0 && abs_pos >= chunk_end && abs_pos < total_buf.length) {
            const new_flags = total_buf[abs_pos];
            abs_pos += 1;
            is_utf16 = (new_flags & 0x01) !== 0;
        }
    }

    abs_pos += rich_text_runs * 4;
    abs_pos += ext_string_size;

    return { value: pieces.text(), bytesRead: abs_pos - data_offset };
}

// --- Layer 2: Record Readers ---

/**
 * Read SST with proper CONTINUE boundary handling.
 *
 * When an SST spans CONTINUE records, a string can be split mid-character.
 * Each CONTINUE chunk starts with a fresh compression flag byte that may
 * differ from the original string's flag. We must decode strings chunk-aware.
 */
function read_sst(records: Iterable<BiffRecord>): string[] {
    const strings: string[] = [];

    for (const rec of records) {
        if (rec.type !== RT_SST) continue;

        // The record and its CONTINUE records in one buffer, with the chunk
        // boundaries kept for flag-byte re-reads.
        const { total: total_buf, starts: chunk_offsets } = chunk_layout(rec)
            ?? { total: rec.data, starts: [0] };
        if (total_buf.length < 8) {
            warn_malformed_record('Skipping truncated SST record header');
            break;
        }

        const unique_count = total_buf.readUInt32LE(4);
        let abs_pos = 8;
        // The chunk holding abs_pos. abs_pos only moves forward, so this does
        // too; searching from the last chunk for every fragment instead made
        // a file of many tiny CONTINUE records quadratic to open.
        let current_chunk = 0;

        for (let i = 0; i < unique_count && abs_pos < total_buf.length; i++) {
            if (abs_pos + 2 > total_buf.length) {
                warn_malformed_record('Stopping SST parsing at truncated character count');
                break;
            }
            const char_count = total_buf.readUInt16LE(abs_pos);
            abs_pos += 2;

            // Read flags
            if (abs_pos >= total_buf.length) {
                warn_malformed_record('Stopping SST parsing at truncated flags byte');
                break;
            }
            const flags = total_buf[abs_pos];
            abs_pos += 1;

            const has_rich_text = (flags & 0x08) !== 0;
            const has_ext_string = (flags & 0x04) !== 0;

            let rich_text_runs = 0;
            let ext_string_size = 0;

            if (has_rich_text) {
                if (abs_pos + 2 > total_buf.length) break;
                rich_text_runs = total_buf.readUInt16LE(abs_pos);
                abs_pos += 2;
            }
            if (has_ext_string) {
                if (abs_pos + 4 > total_buf.length) break;
                ext_string_size = total_buf.readUInt32LE(abs_pos);
                abs_pos += 4;
            }

            // Now read char_count characters, handling CONTINUE boundaries
            let is_utf16 = (flags & 0x01) !== 0;
            // Each chunk's text, decoded whole and joined once (see
            // read_biff8_string_chunked).
            const pieces = new TextPieces();
            let chars_remaining = char_count;
            let trailing_utf16_byte: number | null = null;

            while (chars_remaining > 0 && abs_pos < total_buf.length) {
                // Find which chunk we're in
                while (current_chunk + 1 < chunk_offsets.length
                    && chunk_offsets[current_chunk + 1] <= abs_pos) {
                    current_chunk += 1;
                }

                // How many bytes until the next chunk boundary?
                const chunk_end = current_chunk + 1 < chunk_offsets.length
                    ? chunk_offsets[current_chunk + 1]
                    : total_buf.length;
                const bytes_left_in_chunk = chunk_end - abs_pos;

                // How many characters can we read from this chunk?
                const char_size = is_utf16 ? 2 : 1;
                const chars_in_chunk = Math.min(
                    chars_remaining,
                    Math.floor(bytes_left_in_chunk / char_size)
                );

                if (is_utf16 && chars_in_chunk === 0 && bytes_left_in_chunk === 1) {
                    throw new Error('Truncated UTF-16 input in BIFF8 string continuation');
                }

                if (chars_in_chunk > 0) {
                    const bytes = chars_in_chunk * char_size;
                    pieces.push(total_buf.toString(is_utf16 ? 'utf16le' : 'latin1', abs_pos, abs_pos + bytes));
                    abs_pos += bytes;
                    chars_remaining -= chars_in_chunk;
                } else if (is_utf16 && bytes_left_in_chunk === 1) {
                    trailing_utf16_byte = total_buf[abs_pos];
                    abs_pos += 1;
                }

                // If we hit a chunk boundary mid-string, read the new compression flag
                if (chars_remaining > 0 && abs_pos >= chunk_end && abs_pos < total_buf.length) {
                    const new_flags = total_buf[abs_pos];
                    abs_pos += 1;
                    is_utf16 = (new_flags & 0x01) !== 0;
                    if (trailing_utf16_byte !== null) {
                        if (abs_pos >= total_buf.length) {
                            warn_malformed_record('Stopping SST parsing at truncated UTF-16 continuation');
                            break;
                        }
                        pieces.push(Buffer.from([trailing_utf16_byte, total_buf[abs_pos]]).toString('utf16le'));
                        trailing_utf16_byte = null;
                        abs_pos += 1;
                        chars_remaining -= 1;
                    }
                } else if (chars_in_chunk === 0) {
                    warn_malformed_record('Stopping SST parsing after zero-progress chunk');
                    break;
                }
            }

            // Skip rich text run data and extended string data
            abs_pos = Math.min(total_buf.length, abs_pos + rich_text_runs * 4);
            abs_pos = Math.min(total_buf.length, abs_pos + ext_string_size);

            strings.push(pieces.text());
        }

        break;
    }

    return strings;
}

function read_fonts(records: Iterable<BiffRecord>): FontEntry[] {
    const fonts: FontEntry[] = [];

    for (const rec of records) {
        if (rec.type !== RT_FONT) continue;
        const buf = rec.data;
        if (buf.length < 8) {
            warn_malformed_record('Skipping truncated FONT record');
            continue;
        }
        const grbit = buf.readUInt16LE(2);
        // BIFF8 FONT: 0-1 height, 2-3 grbit, 4-5 color index, 6-7 bold weight
        const weight = buf.readUInt16LE(6);
        const italic = (grbit & 0x02) !== 0;
        const bold = weight >= 700;
        if (fonts.length === 4) {
            fonts.push({ bold: false, italic: false });
        }
        fonts.push({ bold, italic });
        // An XF names its font by a 16-bit index; later fonts are unreachable.
        if (fonts.length >= MAX_INDEXED_ENTRIES) break;
    }

    return fonts;
}

function read_xfs(records: Iterable<BiffRecord>): XfEntry[] {
    const xfs: XfEntry[] = [];

    for (const rec of records) {
        if (rec.type !== RT_XF) continue;
        const buf = rec.data;
        if (buf.length < 4) {
            warn_malformed_record('Skipping truncated XF record');
            continue;
        }
        const font_index = buf.readUInt16LE(0);
        const format_index = buf.readUInt16LE(2);
        xfs.push({ font_index, format_index });
        // A cell names its XF by a 16-bit index; later XFs are unreachable.
        if (xfs.length >= MAX_INDEXED_ENTRIES) break;
    }

    return xfs;
}

function read_formats(records: Iterable<BiffRecord>): Map<number, string> {
    const formats = new Map<number, string>();

    for (const rec of records) {
        if (rec.type !== RT_FORMAT) continue;
        const buf = rec.data;
        if (buf.length < 5) {
            warn_malformed_record('Skipping truncated FORMAT record');
            continue;
        }
        const index = buf.readUInt16LE(0);
        const char_count = buf.readUInt16LE(2);
        const result = read_biff8_string(buf, 4, char_count);
        formats.set(index, bounded_number_format_code(result.value));
    }

    return formats;
}

function read_bound_sheets(records: Iterable<BiffRecord>): SheetEntry[] {
    const sheets: SheetEntry[] = [];

    for (const rec of records) {
        if (rec.type !== RT_BOUNDSHEET8) continue;
        const buf = rec.data;
        if (buf.length < 8) {
            warn_malformed_record('Skipping truncated BOUNDSHEET8 record');
            continue;
        }
        const offset = buf.readUInt32LE(0);
        const char_count = buf[6];
        const result = read_biff8_string(buf, 7, char_count);
        sheets.push({ name: result.value, offset });
        assert_safe_sheet_count(sheets.length);
    }

    return sheets;
}

function read_datemode(records: Iterable<BiffRecord>): DateMode {
    let rec: BiffRecord | undefined;
    for (const record of records) {
        if (record.type === RT_DATEMODE) {
            rec = record;
            break;
        }
    }
    if (!rec || rec.data.length < 2) return 0;
    return rec.data.readUInt16LE(0) === 1 ? 1 : 0;
}

function get_raw_numeric_cell_value(
    value: number,
    xf_index: number,
    xfs: XfEntry[],
    format_map: Map<number, string>,
    datemode: DateMode
): number | string {
    if (!is_date_format(xf_index, xfs, format_map)) return value;
    if (!is_valid_excel_date_serial(value, datemode)) return value;
    return serial_to_iso(value, datemode);
}

// --- Layer 2: Sheet Parser ---

/**
 * The sparse working set for one parsed .xls worksheet, before densification.
 * Extends the shared {@link WorkingSet} shape (cells / merged_cells / dims) with
 * the per-sheet normalized merge ranges, mirroring the .xlsx parser. The
 * null/blank rule, fill seam, densification and hasFormatting computation all
 * live in `./data-source/cell-fill`.
 */
interface SheetWorking extends WorkingSet {
    merges: MergeRange[];
}

const CELL_NUMBER = 1;
const CELL_SST = 2;
const CELL_TEXT = 3;
const CELL_BOOLEAN = 4;
const CELL_ERROR = 5;
const CELL_BLANK = 6;
const CELL_EMPTY_TEXT = 7;

const ERROR_CODES: Readonly<Record<number, string>> = {
    0x00: '#NULL!', 0x07: '#DIV/0!', 0x0F: '#VALUE!',
    0x17: '#REF!', 0x1D: '#NAME?', 0x24: '#NUM!', 0x2A: '#N/A',
};

/** The workbook tables a cell's value and style are read through. */
interface XlsCellContext {
    sst: string[];
    xfs: XfEntry[];
    fonts: FontEntry[];
    format_map: Map<number, string>;
    datemode: DateMode;
}

/**
 * A sheet's cell records, in record order, packed into typed arrays: a row, a
 * column, a kind, an XF and a value (a number, a boolean, an error code, or the
 * index of a string) per record, about 15 bytes each. A {@link CellData} is
 * made only when a cell is read, and dropped after, so a dense sheet of
 * numbers costs its typed arrays, not a keyed object per cell.
 *
 * A cell written twice keeps both records; the later one wins, as when the
 * records were set into a map one by one.
 */
class XlsCellTable {
    length = 0;
    private rows: Uint16Array;
    private cols: Uint16Array;
    private kinds: Uint8Array;
    private xf_indexes: Uint16Array;
    private values: Float64Array;
    /** LABEL and formula STRING text, which the shared strings do not hold. */
    private readonly texts: string[] = [];

    /**
     * `capacity`: how many records the sheet's records can add, counted
     * beforehand, so a dense sheet's arrays are not grown by doubling (which
     * held up to twice their size, and both copies while growing).
     */
    constructor(private readonly context: XlsCellContext, capacity: number) {
        const size = Math.max(16, capacity);
        this.rows = new Uint16Array(size);
        this.cols = new Uint16Array(size);
        this.kinds = new Uint8Array(size);
        this.xf_indexes = new Uint16Array(size);
        this.values = new Float64Array(size);
    }

    add(row: number, col: number, kind: number, xf_index: number, value: number): void {
        if (this.length === this.rows.length) this.grow();
        const at = this.length++;
        this.rows[at] = row;
        this.cols[at] = col;
        this.kinds[at] = kind;
        this.xf_indexes[at] = xf_index;
        this.values[at] = value;
    }

    add_text(row: number, col: number, xf_index: number, text: string): void {
        this.add(row, col, CELL_TEXT, xf_index, this.texts.length);
        this.texts.push(text);
    }

    row(at: number): number { return this.rows[at]; }
    col(at: number): number { return this.cols[at]; }

    /** The record's cell, as the parser used to build it per record. */
    cell(at: number): CellData {
        const { sst, xfs, fonts, format_map, datemode } = this.context;
        const xf_index = this.xf_indexes[at];
        const value = this.values[at];
        const style = get_style(xf_index, xfs, fonts);
        switch (this.kinds[at]) {
            case CELL_NUMBER: {
                const formatted = format_value(value, xf_index, xfs, format_map, datemode);
                const raw = get_raw_numeric_cell_value(value, xf_index, xfs, format_map, datemode);
                return {
                    raw, formatted,
                    rawType: typeof raw === 'string' ? 'date' : undefined,
                    bold: style.bold, italic: style.italic,
                };
            }
            case CELL_SST: {
                const text = value < sst.length ? sst[value] : '';
                return { raw: text, formatted: text, bold: style.bold, italic: style.italic };
            }
            case CELL_TEXT: {
                const text = this.texts[value];
                return { raw: text, formatted: text, bold: style.bold, italic: style.italic };
            }
            case CELL_BOOLEAN:
                return {
                    raw: value === 1,
                    formatted: value === 1 ? 'TRUE' : 'FALSE',
                    bold: style.bold, italic: style.italic,
                };
            case CELL_ERROR: {
                const formatted = ERROR_CODES[value] ?? `#ERR(${value})`;
                return { raw: formatted, formatted, bold: style.bold, italic: style.italic };
            }
            case CELL_EMPTY_TEXT:
                return { raw: '', formatted: '', bold: style.bold, italic: style.italic };
            default:
                return { raw: null, formatted: '', bold: style.bold, italic: style.italic };
        }
    }

    private grow(): void {
        const size = this.rows.length * 2;
        const grown = <T extends Uint8Array | Uint16Array | Float64Array>(old: T, made: T): T => {
            made.set(old);
            return made;
        };
        this.rows = grown(this.rows, new Uint16Array(size));
        this.cols = grown(this.cols, new Uint16Array(size));
        this.kinds = grown(this.kinds, new Uint8Array(size));
        this.xf_indexes = grown(this.xf_indexes, new Uint16Array(size));
        this.values = grown(this.values, new Float64Array(size));
    }
}

/** One parsed .xls worksheet: its packed cells, merges and dimensions. */
interface PackedSheetWorking {
    table: XlsCellTable;
    merged_cells: MergeIndex;
    merges: MergeRange[];
    row_count: number;
    col_count: number;
}

/**
 * The records of `table` grouped by row, in record order within a row, for
 * rows below `row_count` (and columns below `col_count`): row r's records are
 * `order[row_start[r]] .. order[row_start[r + 1] - 1]`.
 */
function records_by_row(
    table: XlsCellTable,
    row_count: number,
    col_count: number,
): { row_start: Int32Array; order: Int32Array } {
    const inside = (at: number) => table.row(at) < row_count && table.col(at) < col_count;
    const row_start = new Int32Array(row_count + 1);
    for (let at = 0; at < table.length; at++) if (inside(at)) row_start[table.row(at) + 1]++;
    for (let r = 0; r < row_count; r++) row_start[r + 1] += row_start[r];
    const next = row_start.slice(0, row_count);
    const order = new Int32Array(row_start[row_count]);
    for (let at = 0; at < table.length; at++) if (inside(at)) order[next[table.row(at)]++] = at;
    return { row_start, order };
}

/**
 * Marks, among one row's records `order[from] .. order[to - 1]`, each that a
 * later record of the same cell replaces: `last[col]` is left holding the
 * position of the record that wins each column.
 */
function last_record_per_column(
    table: XlsCellTable,
    order: Int32Array,
    from: number,
    to: number,
    last: Int32Array,
): void {
    for (let at = from; at < to; at++) last[table.col(order[at])] = at;
}

/** The Map working set the densifying parser and `fill` read. */
function packed_to_working(packed: PackedSheetWorking): SheetWorking {
    const cells = new Map<string, CellData>();
    const { table } = packed;
    for (let at = 0; at < table.length; at++) {
        cells.set(`${table.row(at)}:${table.col(at)}`, table.cell(at));
    }
    return {
        cells,
        merged_cells: packed.merged_cells,
        merges: packed.merges,
        row_count: packed.row_count,
        col_count: packed.col_count,
    };
}

/**
 * `working_has_formatting` for packed sheets: whether any cell's last record,
 * where no merge covers it, carries formatting. Like the map version, it
 * counts cells outside the declared extent.
 */
function packed_has_formatting(sheets: readonly PackedSheetWorking[]): boolean {
    const last = new Int32Array(MAX_XLS_COLUMNS);
    for (const { table, merged_cells } of sheets) {
        const { row_start, order } = records_by_row(table, MAX_XLS_ROWS, MAX_XLS_COLUMNS);
        for (let r = 0; r < MAX_XLS_ROWS; r++) {
            const from = row_start[r];
            const to = row_start[r + 1];
            if (from === to) continue;
            last_record_per_column(table, order, from, to, last);
            let covered: ((col: number) => boolean) | undefined;
            for (let at = from; at < to; at++) {
                const col = table.col(order[at]);
                if (last[col] !== at) continue;
                if (!cell_has_formatting(table.cell(order[at]))) continue;
                covered ??= merged_cells.row_lookup(r);
                if (!covered(col)) return true;
            }
        }
    }
    return false;
}

/**
 * `fill_present` for a packed sheet: each populated row's cells (the last
 * record of each), then the blank or covered remainder of the row, one `set`
 * per cell, exactly as the map working set fills.
 */
function fill_present_packed(packed: PackedSheetWorking, sink: SparseCellSink): void {
    const { table, row_count, col_count, merged_cells } = packed;
    const { row_start, order } = records_by_row(table, row_count, col_count);
    // A row is populated when it holds a cell no merge covers.
    const populated_rows: number[] = [];
    for (let r = 0; r < row_count; r++) {
        if (row_start[r] === row_start[r + 1]) continue;
        const covered = merged_cells.row_lookup(r);
        for (let at = row_start[r]; at < row_start[r + 1]; at++) {
            if (covered(table.col(order[at]))) continue;
            populated_rows.push(r);
            break;
        }
    }
    const populated = Int32Array.from(populated_rows);
    sink.rows(populated);
    const last = new Int32Array(col_count);
    const written = new Uint8Array(col_count);
    for (const r of populated) {
        written.fill(0);
        const from = row_start[r];
        const to = row_start[r + 1];
        last_record_per_column(table, order, from, to, last);
        const covered = merged_cells.row_lookup(r);
        for (let at = from; at < to; at++) {
            const col = table.col(order[at]);
            if (last[col] !== at || covered(col)) continue;
            sink.set(r, col, render_cell(table.cell(order[at])));
            written[col] = 1;
        }
        for (let c = 0; c < col_count; c++) {
            if (written[c] === 1) continue;
            sink.set(r, c, covered(c) ? null : render_cell(BLANK_CELL));
        }
    }
}

/** The streaming seam for a packed sheet; its working set is released once filled. */
function make_packed_streaming_sheet(name: string, packed: PackedSheetWorking): StreamingSheet {
    let pending: PackedSheetWorking | null = packed;
    const take = (): PackedSheetWorking => {
        if (!pending) throw new Error('StreamingSheet.fill called after its working-set was released');
        const taken = pending;
        pending = null;
        return taken;
    };
    return {
        name,
        rowCount: packed.row_count,
        columnCount: packed.col_count,
        merges: packed.merges,
        fill(sink: CellSink): void {
            const taken = take();
            make_streaming_sheet(name, packed_to_working(taken), taken.merges).fill(sink);
        },
        fill_present(sink: SparseCellSink): void {
            fill_present_packed(take(), sink);
        },
    };
}

/**
 * Scan a sheet's BIFF records into the packed working set (cells + merge cover +
 * dims + normalized merges). This is the single place that reads a sheet's
 * records; both the densifying `parse_sheet_records` and the direct-to-store
 * streaming path consume it, so they cannot diverge.
 */
function parse_sheet_working(
    records: Iterable<BiffRecord>,
    context: XlsCellContext,
    budget: WorkbookBudget,
    /** How many cells the records can add, when known (see XlsCellTable). */
    capacity = 1024,
): PackedSheetWorking {
    let row_count = 0;
    let col_count = 0;
    const cells = new XlsCellTable(context, capacity);
    const merges: MergeRange[] = [];
    // The last FORMULA cell with a string result, which a following STRING
    // record fills.
    let pending_formula: { row: number; col: number; xf_index: number } | null = null;

    for (const rec of records) {
        switch (rec.type) {
            case RT_DIMENSION: {
                const buf = rec.data;
                if (buf.length < 12) {
                    warn_malformed_record('Skipping truncated DIMENSION record');
                    break;
                }
                row_count = buf.readUInt32LE(4);
                col_count = buf.readUInt16LE(10);
                break;
            }

            case RT_LABELSST: {
                const buf = rec.data;
                if (buf.length < 10) {
                    warn_malformed_record('Skipping truncated LABELSST record');
                    break;
                }
                cells.add(buf.readUInt16LE(0), buf.readUInt16LE(2), CELL_SST, buf.readUInt16LE(4),
                    buf.readUInt32LE(6));
                break;
            }

            case RT_NUMBER: {
                const buf = rec.data;
                if (buf.length < 14) {
                    warn_malformed_record('Skipping truncated NUMBER record');
                    break;
                }
                cells.add(buf.readUInt16LE(0), buf.readUInt16LE(2), CELL_NUMBER, buf.readUInt16LE(4),
                    buf.readDoubleLE(6));
                break;
            }

            case RT_RK: {
                const buf = rec.data;
                if (buf.length < 10) {
                    warn_malformed_record('Skipping truncated RK record');
                    break;
                }
                cells.add(buf.readUInt16LE(0), buf.readUInt16LE(2), CELL_NUMBER, buf.readUInt16LE(4),
                    decode_rk(buf.readInt32LE(6)));
                break;
            }

            case RT_MULRK: {
                const buf = rec.data;
                if (buf.length < 6) break; // minimum: row(2) + first_col(2) + last_col(2)
                const row = buf.readUInt16LE(0);
                const first_col = buf.readUInt16LE(2);
                const last_col = buf.readUInt16LE(buf.length - 2);
                let pos = 4;
                for (let c = first_col; c <= last_col && pos + 6 <= buf.length - 2; c++) {
                    cells.add(row, c, CELL_NUMBER, buf.readUInt16LE(pos), decode_rk(buf.readInt32LE(pos + 2)));
                    pos += 6;
                }
                break;
            }

            case RT_BOOLERR: {
                const buf = rec.data;
                if (buf.length < 8) {
                    warn_malformed_record('Skipping truncated BOOLERR record');
                    break;
                }
                const is_error = buf[7] === 1;
                cells.add(buf.readUInt16LE(0), buf.readUInt16LE(2), is_error ? CELL_ERROR : CELL_BOOLEAN,
                    buf.readUInt16LE(4), buf[6]);
                break;
            }

            case RT_BLANK: {
                const buf = rec.data;
                if (buf.length < 6) {
                    warn_malformed_record('Skipping truncated BLANK record');
                    break;
                }
                cells.add(buf.readUInt16LE(0), buf.readUInt16LE(2), CELL_BLANK, buf.readUInt16LE(4), 0);
                break;
            }

            case RT_LABEL: {
                const buf = chunk_layout(rec)?.total ?? rec.data;
                if (buf.length < 9) {
                    warn_malformed_record('Skipping truncated LABEL record');
                    break;
                }
                const char_count = buf.readUInt16LE(6);
                const result = read_biff8_string_chunked(rec, 8, char_count);
                cells.add_text(buf.readUInt16LE(0), buf.readUInt16LE(2), buf.readUInt16LE(4), result.value);
                break;
            }

            case RT_FORMULA: {
                // FORMULA record: row(2), col(2), xf(2), result(8), flags(2), reserved(4), ...
                const buf = rec.data;
                if (buf.length < 20) break;
                const row = buf.readUInt16LE(0);
                const col = buf.readUInt16LE(2);
                const xf_index = buf.readUInt16LE(4);

                // The result is the 8 bytes at offset 6. When its last two
                // bytes (offset 12-13) are 0xFFFF it is not a number, and
                // byte 6 says what it is.
                const result_high = buf.readUInt16LE(12);
                if (result_high === 0xFFFF) {
                    const result_type = buf[6];
                    if (result_type === 0) {
                        // String result — the actual string comes in a following STRING record
                        pending_formula = { row, col, xf_index };
                    } else if (result_type === 1) {
                        cells.add(row, col, CELL_BOOLEAN, xf_index, buf[8] === 1 ? 1 : 0);
                    } else if (result_type === 2) {
                        cells.add(row, col, CELL_ERROR, xf_index, buf[8]);
                    } else if (result_type === 3) {
                        cells.add(row, col, CELL_EMPTY_TEXT, xf_index, 0);
                    }
                } else {
                    // Numeric result — read as IEEE 754 double
                    cells.add(row, col, CELL_NUMBER, xf_index, buf.readDoubleLE(6));
                }
                break;
            }

            case RT_STRING: {
                // STRING record follows a FORMULA when the cached result is a string
                if (!pending_formula) break;
                const buf = rec.data;
                if (buf.length < 2) break;
                const char_count = buf.readUInt16LE(0);
                const result = read_biff8_string_chunked(rec, 2, char_count);
                cells.add_text(pending_formula.row, pending_formula.col, pending_formula.xf_index, result.value);
                pending_formula = null;
                break;
            }

            case RT_MERGECELLS: {
                const buf = rec.data;
                if (buf.length < 2) break;
                const count = buf.readUInt16LE(0);
                let pos = 2;
                for (let i = 0; i < count && pos + 8 <= buf.length; i++) {
                    const startRow = buf.readUInt16LE(pos);
                    const endRow = buf.readUInt16LE(pos + 2);
                    const startCol = buf.readUInt16LE(pos + 4);
                    const endCol = buf.readUInt16LE(pos + 6);
                    merges.push({ startRow, startCol, endRow, endCol });
                    pos += 8;
                }
                // Refuse as soon as the count is past the cap, not after
                // every MERGECELLS record in the sheet has been collected.
                if (merges.length > MAX_SHEET_MERGES) {
                    assert_safe_sheet_shape(budget, 0, 0, merges.length);
                }
                break;
            }
        }
    }

    assert_safe_sheet_shape(budget, row_count, col_count, merges.length);

    const normalized_merges: MergeRange[] = [];
    for (const m of merges) {
        if (row_count <= 0 || col_count <= 0) continue;
        if (m.startRow > m.endRow || m.startCol > m.endCol) continue;
        if (m.startRow >= row_count || m.startCol >= col_count) continue;
        if (m.endRow < 0 || m.endCol < 0) continue;

        const clampedStartRow = Math.max(0, m.startRow);
        const clampedEndRow = Math.min(row_count - 1, m.endRow);
        const clampedStartCol = Math.max(0, m.startCol);
        const clampedEndCol = Math.min(col_count - 1, m.endCol);

        if (clampedStartRow > clampedEndRow || clampedStartCol > clampedEndCol) continue;

        normalized_merges.push({
            startRow: clampedStartRow,
            startCol: clampedStartCol,
            endRow: clampedEndRow,
            endCol: clampedEndCol,
        });
    }

    // Merges stay ranges, as in the .xlsx reader: charged against the
    // workbook's merged-area budget and looked up through an index, never
    // expanded cell by cell. A merge overlapping an earlier one is dropped
    // rather than refusing the file, which has always opened.
    const disjoint_merges = without_overlapping_merges(normalized_merges);
    assert_safe_merge_ranges(budget, disjoint_merges);
    const merged_cells = new MergeIndex(disjoint_merges);

    return {
        table: cells,
        merged_cells,
        merges: disjoint_merges,
        row_count,
        col_count,
    };
}

/**
 * `merges` without any range that overlaps one kept before it (taken in row
 * order), in their original order. Excel never writes overlapping merges; a
 * file that has them keeps the first, so every cell has one owner.
 */
function without_overlapping_merges(merges: readonly MergeRange[]): MergeRange[] {
    const order = merges.map((_merge, index) => index)
        .sort((a, b) => merges[a].startRow - merges[b].startRow || a - b);
    const keep = new Uint8Array(merges.length);
    // Kept ranges still open at the current row; disjoint, so at most one per
    // column of the sheet.
    let active: MergeRange[] = [];
    for (const index of order) {
        const m = merges[index];
        active = active.filter((other) => other.endRow >= m.startRow);
        if (active.some((other) => other.startCol <= m.endCol && m.startCol <= other.endCol)) continue;
        keep[index] = 1;
        active.push(m);
    }
    return merges.filter((_merge, index) => keep[index] === 1);
}

/**
 * Parse a sheet's records and densify into the legacy SheetData shape. Kept for
 * back-compat callers (and tests); densification goes through the shared helper
 * so the dense output is byte-identical to the streaming store's reads.
 */
export function parse_sheet_records(
    records: Iterable<BiffRecord>,
    sst: string[],
    xfs: XfEntry[],
    fonts: FontEntry[],
    format_map: Map<number, string>,
    datemode: DateMode,
    budget: WorkbookBudget,
): SheetData {
    const working = packed_to_working(
        parse_sheet_working(records, { sst, xfs, fonts, format_map, datemode }, budget),
    );
    return {
        name: '',
        rows: densify(working),
        merges: working.merges,
        columnCount: working.col_count,
        rowCount: working.row_count,
    };
}

// --- Public API ---

/**
 * Per-sheet slice produced by `open_workbook`: the sheet name plus the record
 * range for that sheet (or null when the sheet's BOF could not be located).
 * Kept as indices and read straight from the record table, since a crafted
 * BOUNDSHEET table can point all 64 sheets at the same records.
 */
interface SheetSlice {
    name: string;
    range: { start: number; end: number } | null;
}

interface OpenedWorkbook extends WorkbookLayout {
    sst: string[];
}

/** An opened workbook before its shared strings are decoded. */
interface WorkbookLayout {
    /** The Workbook stream's length, which the records are read from. */
    stream_length: number;
    records: RecordTable;
    fonts: FontEntry[];
    xfs: XfEntry[];
    format_map: Map<number, string>;
    datemode: DateMode;
    budget: WorkbookBudget;
    sheets: SheetSlice[];
    warnings: string[];
}

/**
 * Open an .xls workbook: validate the container, read the global tables, and
 * slice the records for each sheet. Shared by the densifying `parse_xls` and the
 * streaming `parse_xls_streaming` so the validation, global-table reads, sheet
 * boundary detection and warning ordering are byte-identical across both paths.
 */
function open_workbook(
    buffer: Buffer,
    /** Called before the shared strings, often most of the text, are decoded. */
    before_shared_strings?: (layout: WorkbookLayout) => void,
): OpenedWorkbook {
    malformed_warnings = 0;
    const warnings: string[] = [];

    // An .xls is an OLE Compound File. Only its Workbook (BIFF8) or Book
    // (BIFF5) stream is read, by a reader whose work is linear in the file
    // size; the general-purpose cfb package can loop forever or copy a chain
    // once per directory entry on a crafted container (see ole-compound-file).
    let workbook_stream: Buffer | undefined;
    try {
        workbook_stream = read_compound_file_stream(buffer, ['Workbook', 'Book']);
    } catch {
        throw new Error('Not a valid .xls file');
    }
    if (!workbook_stream) {
        throw new Error('No workbook data found in .xls file');
    }

    const wb_buf = workbook_stream;
    const { table: records, truncated } = scan_record_table(wb_buf, MAX_XLS_RECORDS, PARSED_RECORD_TYPES);

    if (truncated) {
        warnings.push('Some data in this file could not be read. The file may be damaged.');
    }

    if (records.length === 0) {
        throw new Error('No workbook data found in .xls file');
    }

    // Check BIFF version
    const first_bof = records.of_type(RT_BOF).next().value;
    if (first_bof) {
        if (first_bof.data.length < 2) {
            warn_malformed_record('Skipping BIFF version check for truncated BOF record');
        } else {
            const version = first_bof.data.readUInt16LE(0);
            if (version !== BIFF8_VERSION) {
                const ver_names: Record<number, string> = {
                    0x0200: 'BIFF2', 0x0300: 'BIFF3', 0x0400: 'BIFF4', 0x0500: 'BIFF5',
                };
                const name = ver_names[version] ?? `0x${version.toString(16)}`;
                throw new Error(`Unsupported Excel format: ${name}`);
            }
        }
    }

    // Check for password protection
    if (!records.of_type(RT_FILEPASS).next().done) {
        throw new Error('Password-protected .xls files are not supported');
    }

    // Read global tables; the shared strings last, after the layout check.
    const fonts = read_fonts(records.of_type(RT_FONT));
    const xfs = read_xfs(records.of_type(RT_XF));
    const format_map = read_formats(records.of_type(RT_FORMAT));
    const datemode = read_datemode(records.of_type(RT_DATEMODE));
    const sheet_entries = read_bound_sheets(records.of_type(RT_BOUNDSHEET8));
    assert_safe_sheet_count(sheet_entries.length);
    const budget = create_workbook_budget();

    // Each sheet's BOF: the one at its BOUNDSHEET offset, else (a damaged
    // offset) the first unclaimed BOF after it. Exact matches are claimed
    // first, so a damaged entry cannot take a sheet that is correctly named,
    // and a BOF claimed by one entry gives a second entry no rows: every
    // record then belongs to at most one sheet.
    // Records are in stream order, so the BOF at an offset is a binary search.
    const bof_index_at = (offset: number): number | undefined => {
        let low = 0;
        let high = records.length - 1;
        while (low <= high) {
            const mid = (low + high) >>> 1;
            const at = records.offset_at(mid);
            if (at === offset) return records.type_at(mid) === RT_BOF ? mid : undefined;
            if (at < offset) low = mid + 1;
            else high = mid - 1;
        }
        return undefined;
    };
    const claimed = new Set<number>();
    const starts: number[] = sheet_entries.map((entry) => {
        const exact = bof_index_at(entry.offset);
        if (exact === undefined || claimed.has(exact)) return -1;
        claimed.add(exact);
        return exact;
    });
    sheet_entries.forEach((entry, i) => {
        if (starts[i] !== -1 || bof_index_at(entry.offset) !== undefined) return;
        for (let index = 0; index < records.length; index++) {
            if (records.offset_at(index) >= entry.offset && records.type_at(index) === RT_BOF
                && !claimed.has(index)) {
                claimed.add(index);
                starts[i] = index;
                return;
            }
        }
    });

    const sheets: SheetSlice[] = [];
    sheet_entries.forEach((entry, i) => {
        if (starts[i] === -1) {
            warnings.push('Some sheet data could not be found. The file may be damaged.');
            sheets.push({ name: entry.name, range: null });
            return;
        }
        const start_idx = starts[i] + 1; // skip BOF
        // A sheet ends at its EOF, or at the next BOF, which keeps sheets from
        // nesting. Cell records always come before an embedded chart's BOF;
        // what follows a chart (merges among it) was already cut off at the
        // chart's EOF before this.
        let end_idx = -1;
        for (let index = start_idx; index < records.length; index++) {
            const type = records.type_at(index);
            if (type === RT_EOF || type === RT_BOF) {
                end_idx = index;
                break;
            }
        }
        if (end_idx === -1) {
            end_idx = records.length;
            warnings.push('Some data in this file could not be read. The file may be damaged.');
        }

        sheets.push({ name: entry.name, range: { start: start_idx, end: end_idx } });
    });

    const layout: WorkbookLayout = {
        stream_length: wb_buf.length, records, fonts, xfs, format_map, datemode, budget, sheets, warnings,
    };
    before_shared_strings?.(layout);
    return { ...layout, sst: read_sst(records.of_type(RT_SST)) };
}

/**
 * What opening an .xls holds in memory at its peak, fitted to five dense
 * sheets (5-17 M cells, 20 thousand to 6 M distinct numbers): per column of
 * each row that holds a cell, the sheet store's slot; per numeric cell, its
 * packed record and passing text; per distinct (number, number format)
 * pair, its text kept in the store's pool, plus the text's length; per other
 * cell, its packed record and its text.
 */
const OPEN_BYTES_PER_SLOT = 12;
const OPEN_BYTES_PER_NUMBER = 17;
const OPEN_BYTES_PER_DISTINCT_NUMBER = 170;
const OPEN_BYTES_PER_OTHER_CELL = 20;
/** Per record the scan keeps: its type, offset, length and CONTINUE count. */
const OPEN_BYTES_PER_RECORD = 16;
/**
 * Per number the scan does not sample (a MULRK's cells in its CONTINUE
 * records), beyond OPEN_BYTES_PER_NUMBER: as a distinct one, with a short text.
 */
const OPEN_BYTES_PER_UNSAMPLED_NUMBER = OPEN_BYTES_PER_DISTINCT_NUMBER + 10;
/** Per byte of text, CONTINUE records included: its string, the copy it is decoded from, and its share of the peak. */
const OPEN_BYTES_PER_TEXT_BYTE = 3;
/** Per shared string, beyond its text: its string's header and its slot in the table. */
const OPEN_BYTES_PER_STRING = 32;
/**
 * Per text a sheet's cells show (a shared string, once per sheet; a LABEL's
 * or formula STRING's, each): its entry in the sheet store's text pool, the
 * pool's slot and its map entry, whose growth and rehashing peak at about
 * 100 bytes a text while the store is built (Sol: 1.6 M short shared strings
 * and 2.5 M short LABELs, ~105-117 bytes a text in a fresh process).
 */
const OPEN_BYTES_PER_POOLED_STRING = 100;

/** Hashes a sketch keeps before it halves its sampling rate. */
const DISTINCT_SKETCH_SIZE = 4096;

function mix32(value: number): number {
    let h = value;
    h ^= h >>> 16;
    h = Math.imul(h, 0x85EBCA6B);
    h ^= h >>> 13;
    h = Math.imul(h, 0xC2B2AE35);
    h ^= h >>> 16;
    return h >>> 0;
}

/**
 * Mixed into every sketch hash, and different in every process: unkeyed, the
 * hash is public, so a file could choose numbers that all hash alike and be
 * counted as one distinct number.
 */
const SKETCH_SALT = randomBytes(4).readUInt32LE(0);

const sketch_f64 = new Float64Array(1);
const sketch_u32 = new Uint32Array(sketch_f64.buffer);

/**
 * About how many distinct (number, number format) pairs a sheet holds, and
 * how long their formatted text is, in bounded memory: the hashes of a
 * sample of the pairs with each one's text length, the sample halved
 * whenever it passes {@link DISTINCT_SKETCH_SIZE} (adaptive sampling), so the
 * count is within a few percent at any size. A pair's text is formatted only
 * when the pair is sampled. The store pools a cell's formatted text, so one
 * number under 128 formats is 128 texts.
 */
class DistinctNumberSketch {
    private level = 0;
    /** Sampled pair hash -> its formatted text's length. */
    private readonly kept = new Map<number, number>();
    private kept_text = 0;

    constructor(private readonly text_length: (value: number, xf_index: number) => number) {}

    add(value: number, xf_index: number, format_key: number): void {
        sketch_f64[0] = value;
        const hash = mix32(sketch_u32[0] ^ mix32(sketch_u32[1] ^ mix32(format_key ^ SKETCH_SALT)));
        if (this.level > 0 && hash >>> (32 - this.level) !== 0) return;
        if (this.kept.has(hash)) return;
        const length = this.text_length(value, xf_index);
        this.kept.set(hash, length);
        this.kept_text += length;
        if (this.kept.size <= DISTINCT_SKETCH_SIZE) return;
        this.level++;
        for (const [kept, kept_length] of this.kept) {
            if (kept >>> (32 - this.level) === 0) continue;
            this.kept.delete(kept);
            this.kept_text -= kept_length;
        }
    }

    /** The estimated pairs, at most `numbers`, each at its share of the pool and its text. */
    bytes(numbers: number): number {
        if (this.kept.size === 0) return 0;
        const pairs = Math.min(numbers, this.kept.size * 2 ** this.level);
        return pairs * (OPEN_BYTES_PER_DISTINCT_NUMBER + this.kept_text / this.kept.size);
    }
}

/**
 * About how many bytes opening the workbook takes, from its records alone,
 * before any cell is read: the Workbook stream, plus each sheet's cells, its
 * distinct numbers and the store slots of its populated rows. The file's size
 * is the wrong measure for an .xls: a 101.7 MB sheet of numbers holds 16.7 M
 * cells.
 */
function estimated_open_bytes(wb: WorkbookLayout): number {
    const { records, xfs, format_map, datemode } = wb;
    // The stream, and the table of its records the scan kept.
    let bytes = wb.stream_length + records.length * OPEN_BYTES_PER_RECORD;
    // The shared strings: each decoded, with the record and its CONTINUE
    // records copied whole while they are, and a string's own overhead.
    let shared_strings = 0;
    for (let index = 0; index < records.length; index++) {
        if (records.type_at(index) !== RT_SST) continue;
        const payload = records.total_length_at(index);
        shared_strings = payload >= 8 ? Math.min(records.uint32_at(index, 4), Math.floor(payload / 3)) : 0;
        bytes += OPEN_BYTES_PER_TEXT_BYTE * payload + shared_strings * OPEN_BYTES_PER_STRING;
        break; // only the first SST is read
    }
    // Which sheet last showed each shared string (its number from 1; at
    // most 64 sheets), so each is pooled once per sheet that shows it.
    const shown_on_sheet = new Uint8Array(shared_strings);
    let sheet_number = 0;
    const populated = new Uint8Array(MAX_XLS_ROWS);
    // The sheet shapes the parse will refuse, checked first so a file that
    // cannot open is refused rather than asked about.
    const shape_budget = create_workbook_budget();
    for (const slice of wb.sheets) {
        if (slice.range === null) continue;
        populated.fill(0);
        sheet_number++;
        let row_count = 0;
        let col_count = 0;
        let merges = 0;
        let numbers = 0;
        // The cells' own extent, for a missing or zeroed DIMENSION.
        let highest_row = -1;
        let highest_col = -1;
        // Unsampled MULRK cells: (first column, count) pairs.
        const unsampled: number[] = [];
        // A store's text pool is per sheet, so distinct numbers are too.
        const distinct = new DistinctNumberSketch((value, xf_index) =>
            format_value(value, xf_index, xfs, format_map, datemode).length);
        // A cell's text depends on its value and its XF's number format.
        const add = (value: number, xf_index: number) =>
            distinct.add(value, xf_index, xfs[xf_index]?.format_index ?? -1);
        for (let index = slice.range.start; index < slice.range.end; index++) {
            const type = records.type_at(index);
            const length = records.length_at(index);
            if (type === RT_DIMENSION) {
                if (length < 12) continue;
                row_count = records.uint32_at(index, 4);
                col_count = records.uint16_at(index, 10);
                continue;
            }
            if (type === RT_STRING) {
                bytes += OPEN_BYTES_PER_TEXT_BYTE * records.total_length_at(index) + OPEN_BYTES_PER_POOLED_STRING;
                continue;
            }
            if (type === RT_MERGECELLS) {
                const merge_bytes = records.total_length_at(index);
                if (merge_bytes >= 2) {
                    merges += Math.min(records.uint16_at(index, 0), Math.floor((merge_bytes - 2) / 8));
                }
                continue;
            }
            if (!CELL_RECORD_TYPES.has(type) || length < 6) continue;
            const row = records.uint16_at(index, 0);
            populated[row] = 1;
            highest_row = Math.max(highest_row, row);
            highest_col = Math.max(highest_col, records.uint16_at(index, 2));
            if (type === RT_MULRK) {
                let own = 0;
                for (let at = 4; at + 6 <= length - 2; at += 6) {
                    add(decode_rk(records.int32_at(index, at + 2)), records.uint16_at(index, at));
                    own++;
                }
                // The parse appends its CONTINUE records, up to a column for
                // each of 65,536. Their cells are not sampled; those inside
                // the sheet's columns are priced as distinct numbers (below,
                // once the last DIMENSION is known), the rest are dropped
                // when the sheet is filled.
                const first_col = records.uint16_at(index, 2);
                const cells = Math.min(MAX_XLS_COLUMNS, Math.max(own,
                    Math.floor((records.total_length_at(index) - 6) / 6)));
                numbers += cells;
                if (cells > own) unsampled.push(first_col + own, cells - own);
                highest_col = Math.max(highest_col, first_col + cells - 1);
            } else if (type === RT_RK && length >= 10) {
                add(decode_rk(records.int32_at(index, 6)), records.uint16_at(index, 4));
                numbers++;
            } else if ((type === RT_NUMBER || type === RT_FORMULA) && length >= 14
                && !(type === RT_FORMULA && records.uint16_at(index, 12) === 0xFFFF)) {
                add(records.double_at(index, 6), records.uint16_at(index, 4));
                numbers++;
            } else {
                bytes += OPEN_BYTES_PER_OTHER_CELL + (type === RT_LABEL
                    ? OPEN_BYTES_PER_TEXT_BYTE * records.total_length_at(index) + OPEN_BYTES_PER_POOLED_STRING
                    : 0);
                if (type === RT_LABELSST && length >= 10) {
                    const shared = records.uint32_at(index, 6);
                    if (shared < shared_strings && shown_on_sheet[shared] !== sheet_number) {
                        shown_on_sheet[shared] = sheet_number;
                        bytes += OPEN_BYTES_PER_POOLED_STRING;
                    }
                }
            }
        }
        assert_safe_sheet_shape(shape_budget, row_count, col_count, merges);
        bytes += numbers * OPEN_BYTES_PER_NUMBER + distinct.bytes(numbers);
        // A missing or zeroed DIMENSION is priced over the cells' own extent.
        const rows_priced = Math.min(row_count > 0 ? row_count : highest_row + 1, MAX_XLS_ROWS);
        const cols_priced = col_count > 0 ? col_count : highest_col + 1;
        for (let at = 0; at < unsampled.length; at += 2) {
            const inside = Math.min(unsampled[at + 1], Math.max(0, cols_priced - unsampled[at]));
            bytes += inside * OPEN_BYTES_PER_UNSAMPLED_NUMBER;
        }
        let rows = 0;
        for (let row = 0; row < rows_priced; row++) rows += populated[row];
        bytes += rows * cols_priced * OPEN_BYTES_PER_SLOT;
    }
    return bytes;
}

/** {@link estimated_open_bytes} for an .xls file's bytes. */
export function estimate_xls_open_bytes(buffer: Buffer): number {
    let estimated = 0;
    try {
        open_workbook(buffer, (layout) => {
            estimated = estimated_open_bytes(layout);
            throw ESTIMATED;
        });
    } catch (error) {
        if (error !== ESTIMATED) throw error;
    }
    return estimated;
}

/** Stops {@link estimate_xls_open_bytes}'s open once the estimate is taken. */
const ESTIMATED = Symbol('estimated');

/** The records that hold a cell. */
const CELL_RECORD_TYPES: ReadonlySet<number> = new Set([
    RT_NUMBER, RT_RK, RT_MULRK, RT_LABELSST, RT_BOOLERR, RT_BLANK, RT_LABEL, RT_FORMULA,
]);

/** The workbook tables a sheet's cells are read through, and nothing else. */
function cell_context({ sst, xfs, fonts, format_map, datemode }: OpenedWorkbook): XlsCellContext {
    return { sst, xfs, fonts, format_map, datemode };
}

export function parse_xls(buffer: Buffer): ParseResult {
    const wb = open_workbook(buffer);
    const context = cell_context(wb);

    const sheets: SheetData[] = [];
    const workings: SheetWorking[] = [];
    for (const slice of wb.sheets) {
        if (slice.range === null) {
            sheets.push({ name: slice.name, rows: [], merges: [], columnCount: 0, rowCount: 0 });
            continue;
        }
        const working = packed_to_working(parse_sheet_working(
            wb.records.range(slice.range.start, slice.range.end), context, wb.budget,
            wb.records.cell_capacity(slice.range.start, slice.range.end),
        ));
        workings.push(working);
        sheets.push({
            name: slice.name,
            rows: densify(working),
            merges: working.merges,
            columnCount: working.col_count,
            rowCount: working.row_count,
        });
    }

    return { data: { sheets, hasFormatting: working_has_formatting(workings) }, warnings: wb.warnings };
}

// --- Streaming API (direct-to-builder; no densified intermediate) ---

/**
 * Parse an .xls into per-sheet meta + a fill function, never materializing the
 * intermediate (CellData|null)[][]. Lets a consumer build its own columnar store
 * directly, eliminating the transient 2x representation peak (Task A7) — the same
 * seam the .xlsx parser exposes.
 */
export function parse_xls_streaming(
    buffer: Buffer,
    options: { maxOpenBytes?: number; onOpenEstimate?: (bytes: number) => void } = {},
): StreamingWorkbook {
    const wants_estimate = options.maxOpenBytes !== undefined || options.onOpenEstimate !== undefined;
    // Before any text or cell is decoded: asked about, the user may not open it.
    const wb = open_workbook(buffer, wants_estimate ? (layout) => {
        const estimated = estimated_open_bytes(layout);
        options.onOpenEstimate?.(estimated);
        if (options.maxOpenBytes !== undefined && estimated > options.maxOpenBytes) {
            throw new FileSizeLimitExceededError(buffer.length, options.maxOpenBytes, estimated);
        }
    } : undefined);
    // The cells' context only: holding `wb` would keep its record table and
    // its copy of the Workbook stream alive while the sheets are filled.
    const context = cell_context(wb);

    const sheets: StreamingSheet[] = [];
    const workings: PackedSheetWorking[] = [];

    for (const slice of wb.sheets) {
        if (slice.range === null) {
            sheets.push({ name: slice.name, rowCount: 0, columnCount: 0, merges: [], fill: () => {} });
            continue;
        }
        const working = parse_sheet_working(
            wb.records.range(slice.range.start, slice.range.end), context, wb.budget,
            wb.records.cell_capacity(slice.range.start, slice.range.end),
        );
        workings.push(working);
        sheets.push(make_packed_streaming_sheet(slice.name, working));
    }

    return { sheets, hasFormatting: packed_has_formatting(workings), warnings: wb.warnings };
}
