// Hashes and compares the rows of two sheets as their sources store them (see
// `StoredRows`). Pure and synchronous: each function is a generator that
// yields wherever its caller may give the event loop a turn.
import { Buffer } from 'node:buffer';
import type {
    DataSource,
    StoredColumn,
    StoredColumnPart,
    StoredTableRows,
    StoredTextRows,
} from '../data-source/interface';
import type { SheetPairing } from './compare-source';
import { RowRecords, type RecordColumn } from './row-records';
import { TextBytes, cell_value, same_value, type CellValue } from './stored-cells';

/**
 * Two 32-bit hashes for each row: equal rows have equal ones. Two different
 * rows of a pair of million-row sheets share both about once in ten million
 * comparisons, so whoever pairs rows by hash compares them afterwards.
 */
export interface RowHashes {
    readonly a: Int32Array;
    readonly b: Int32Array;
}

export type Side = 'original' | 'modified';

/** The rows of two sheets whose values are stored alike. */
export interface StoredRowPair {
    /** Rows `count_differences` takes at a time, at most: fewer after it found too much text. */
    readonly rows_per_comparison: number;
    /** Hash rows [start, start + count) of a side into `hashes`, row `r` at `offset + r`. */
    hash_rows(side: Side, start: number, count: number, hashes: RowHashes, offset: number): Generator<void, void>;
    /**
     * Count into `counts[i]` the cells in which row `original[i]` and row
     * `modified[i]` differ, comparing the cells themselves. False when the
     * rows hold too much text to compare at once: the caller asks again, for
     * as many as `rows_per_comparison` now says. One row is never too many.
     */
    count_differences(
        original: Uint32Array,
        modified: Uint32Array,
        counts: Uint32Array,
    ): Generator<void, boolean>;
    /**
     * Whether every row `original[i]` and row `modified[i]` hold the same
     * cells, whatever the order of the rows: no order makes either file be
     * read more often as it grows.
     */
    same_rows(original: Uint32Array, modified: Uint32Array): Generator<void, boolean>;
}

/** Undefined when either sheet must be read as raw cells, or the two are stored differently. */
export function stored_row_pair(
    original: DataSource,
    modified: DataSource,
    pairing: Extract<SheetPairing, { status: 'matched' }>,
): StoredRowPair | undefined {
    const left = original.stored_rows?.(pairing.originalIndex);
    const right = left && modified.stored_rows?.(pairing.modifiedIndex);
    if (left?.kind === 'text' && right?.kind === 'text' && left.delimiter === right.delimiter) {
        return new TextRowPair(left, right);
    }
    if (left?.kind === 'table' && right?.kind === 'table') return new TableRowPair(left, right);
    return undefined;
}

const SEED_A = 0x811c9dc5 | 0;
const SEED_B = 0x9e3779b9 | 0;

function mix_a(hash: number, value: number): number {
    const mixed = Math.imul(hash ^ value, 0x9e3779b1);
    return mixed ^ (mixed >>> 15);
}

function mix_b(hash: number, value: number): number {
    const mixed = Math.imul(hash ^ value, 0x85ebca77);
    return mixed ^ (mixed >>> 13);
}

/** Bytes hashed or compared between yields. */
const BYTES_PER_YIELD = 1024 * 1024;
/** Counted for each row besides its bytes. */
const ROW_BYTES = 64;

// ---------------------------------------------------------------- text rows

const QUOTE = 0x22;
const LF = 0x0a;
const CR = 0x0d;
/** Bytes a marked field starts with (see `SpelledRow`): a quote and its length. */
const MARK_BYTES = 5;

/**
 * One row's fields spelled one way, however the file quotes them: joined by
 * the delimiter without quotes, which is a row's own bytes when it has no
 * quote. A field that holds a quote, the delimiter or a line end is marked by
 * a leading quote and its length instead. Trailing empty fields are left out:
 * a cell past a row's end is an empty one.
 */
class SpelledRow {
    bytes = new Uint8Array(1024);
    view = new DataView(this.bytes.buffer);
    /** Where each field ends in `bytes`; the next one begins a byte later. */
    ends = new Int32Array(64);
    /** Fields up to the last that is not empty. */
    fields = 0;

    get length(): number {
        return this.fields === 0 ? 0 : this.ends[this.fields - 1];
    }

    /** The bytes of `source` from `from` to `to`, its line end left out. */
    spell(source: Uint8Array, from: number, to: number, delimiter: number): void {
        // The shortest field that is marked, `a"` and its delimiter, grows to
        // under three times its size.
        const room = 3 * (to - from) + MARK_BYTES;
        if (this.bytes.length < room) {
            this.bytes = new Uint8Array(Math.max(room, 2 * this.bytes.length));
            this.view = new DataView(this.bytes.buffer);
        }
        const bytes = this.bytes;
        this.fields = 0;
        let field = 0;
        let out = 0;
        for (let i = from; ; i++) {
            const begin = out;
            let marked = false;
            out += MARK_BYTES;
            if (i < to && source[i] === QUOTE) {
                for (i++; i < to; i++) {
                    const byte = source[i];
                    if (byte === QUOTE) {
                        if (i + 1 >= to || source[i + 1] !== QUOTE) { i++; break; }
                        i++;
                    }
                    if (byte === QUOTE || byte === delimiter || byte === LF || byte === CR) marked = true;
                    bytes[out++] = byte;
                }
            }
            for (; i < to && source[i] !== delimiter; i++) {
                if (source[i] === QUOTE) marked = true;
                bytes[out++] = source[i];
            }
            const size = out - begin - MARK_BYTES;
            if (marked) {
                bytes[begin] = QUOTE;
                this.view.setInt32(begin + 1, size, true);
            } else {
                bytes.copyWithin(begin, begin + MARK_BYTES, out);
                out = begin + size;
            }
            if (field === this.ends.length) {
                const ends = new Int32Array(field * 2);
                ends.set(this.ends);
                this.ends = ends;
            }
            this.ends[field++] = out;
            if (out > begin) this.fields = field;
            if (i >= to) return;
            bytes[out++] = delimiter;
        }
    }

    count_differences(other: SpelledRow): number {
        let differences = 0;
        const fields = Math.max(this.fields, other.fields);
        for (let field = 0; field < fields; field++) {
            const [from, to] = this.field(field);
            const [other_from, other_to] = other.field(field);
            if (!same_bytes(this.bytes, from, to, other.bytes, other_from, other_to)) differences++;
        }
        return differences;
    }

    private field(field: number): [number, number] {
        if (field >= this.fields) return [0, 0];
        return [field === 0 ? 0 : this.ends[field - 1] + 1, this.ends[field]];
    }
}

function same_bytes(
    left: Uint8Array, left_from: number, left_to: number,
    right: Uint8Array, right_from: number, right_to: number,
): boolean {
    const length = left_to - left_from;
    if (length !== right_to - right_from) return false;
    for (let i = 0; i < length; i++) {
        if (left[left_from + i] !== right[right_from + i]) return false;
    }
    return true;
}

class TextRowPair implements StoredRowPair {
    readonly rows_per_comparison = 16_384;
    private readonly delimiter: number;
    private readonly spelled = { original: new SpelledRow(), modified: new SpelledRow() };

    constructor(
        private readonly original: StoredTextRows,
        private readonly modified: StoredTextRows,
    ) {
        this.delimiter = original.delimiter.charCodeAt(0);
    }

    /** Where a row's bytes end without its line end and trailing empty fields. */
    private trimmed_end(rows: StoredTextRows, row: number, from: number): number {
        const bytes = rows.bytes;
        let to = rows.row_end(row);
        while (to > from && (bytes[to - 1] === LF || bytes[to - 1] === CR)) to--;
        while (to > from && bytes[to - 1] === this.delimiter) to--;
        return to;
    }

    *hash_rows(
        side: Side, start: number, count: number, hashes: RowHashes, offset: number,
    ): Generator<void, void> {
        const rows = this[side];
        const spelled = this.spelled[side];
        const view = new DataView(rows.bytes.buffer, rows.bytes.byteOffset, rows.bytes.byteLength);
        let work = 0;
        for (let row = start; row < start + count; row++) {
            const from = rows.row_start(row);
            const to = this.trimmed_end(rows, row, from);
            if (hash_bytes(view, from, to, hashes, offset + row)) {
                spelled.spell(rows.bytes, from, to, this.delimiter);
                hash_bytes(spelled.view, 0, spelled.length, hashes, offset + row);
            }
            work += to - from + ROW_BYTES;
            if (work >= BYTES_PER_YIELD) {
                work = 0;
                yield;
            }
        }
    }

    *count_differences(
        original: Uint32Array, modified: Uint32Array, counts: Uint32Array,
    ): Generator<void, boolean> {
        const [left, right] = [this.original, this.modified];
        let work = 0;
        for (let i = 0; i < original.length;) {
            // A stretch of rows with the same bytes on both sides, all at once.
            let end = i + 1;
            while (
                end < original.length && end - i < 1024
                && original[end] === original[end - 1] + 1 && modified[end] === modified[end - 1] + 1
            ) end++;
            const left_from = left.row_start(original[i]);
            const right_from = right.row_start(modified[i]);
            let left_to: number;
            let right_to: number;
            let bytes: number;
            for (;; end = i + ((end - i) >>> 1)) {
                left_to = left.row_end(original[end - 1]);
                right_to = right.row_end(modified[end - 1]);
                bytes = left_to - left_from + right_to - right_from;
                // Of long rows fewer, for a turn to come as soon.
                if (bytes <= BYTES_PER_YIELD || end === i + 1) break;
            }
            work += bytes + (end - i) * ROW_BYTES;
            if (
                left_to - left_from === right_to - right_from
                && Buffer.compare(
                    left.bytes.subarray(left_from, left_to),
                    right.bytes.subarray(right_from, right_to),
                ) === 0
            ) counts.fill(0, i, end);
            else for (let k = i; k < end; k++) counts[k] = this.differences(original[k], modified[k]);
            i = end;
            if (work >= BYTES_PER_YIELD) {
                work = 0;
                yield;
            }
        }
        return true;
    }

    *same_rows(original: Uint32Array, modified: Uint32Array): Generator<void, boolean> {
        const counts = new Uint32Array(original.length);
        yield* this.count_differences(original, modified, counts);
        return counts.every((count) => count === 0);
    }

    private differences(original: number, modified: number): number {
        const [left, right] = [this.original, this.modified];
        const left_from = left.row_start(original);
        const right_from = right.row_start(modified);
        const left_to = this.trimmed_end(left, original, left_from);
        const right_to = this.trimmed_end(right, modified, right_from);
        if (same_bytes(left.bytes, left_from, left_to, right.bytes, right_from, right_to)) return 0;
        this.spelled.original.spell(left.bytes, left_from, left_to, this.delimiter);
        this.spelled.modified.spell(right.bytes, right_from, right_to, this.delimiter);
        return this.spelled.original.count_differences(this.spelled.modified);
    }
}

/** Hash bytes [from, to) of `view` as row `row`; whether one of them is a quote. */
function hash_bytes(
    view: DataView, from: number, to: number, hashes: RowHashes, row: number,
): boolean {
    let a = mix_a(SEED_A, to - from);
    let b = mix_b(SEED_B, to - from);
    let quotes = 0;
    let i = from;
    for (; i + 4 <= to; i += 4) {
        const word = view.getInt32(i, true);
        // Not 0 when a byte of the word is a quote.
        const unquoted = word ^ 0x22222222;
        quotes |= (unquoted - 0x01010101) & ~unquoted & 0x80808080;
        a = mix_a(a, word);
        b = mix_b(b, word);
    }
    let rest = 0;
    for (; i < to; i++) {
        const byte = view.getUint8(i);
        if (byte === QUOTE) quotes = 1;
        rest = (rest << 8) | byte;
    }
    hashes.a[row] = mix_a(a, rest);
    hashes.b[row] = mix_b(b, rest);
    return quotes !== 0;
}

// --------------------------------------------------------------- table rows

/** What the cells of one side that `count_differences` keeps at a time may take. */
const HELD_BYTES = 16 * 1024 * 1024;
/** Bytes a kept number takes, with its missing code, and any other cell besides its text. */
const NUMBER_BYTES = 9;
const CELL_BYTES = 48;
/** The same for a column stored differently on each side: numbers there are spelled to be compared. */
const SPELLED_CELL_BYTES = 128;
/** Text of one side it keeps at a time, in characters. */
const HELD_TEXT = 4 * 1024 * 1024;
/** Rows of a table one read spans, at most. */
const ROWS_PER_READ = 16_384;
/** Bytes kept of a row's SHA-256 digest: two rows that differ share them once in 2^128. */
const DIGEST_BYTES = 16;
/** Text longer than this is looked up before it is hashed again, and hashed as bytes. */
const LONG_TEXT = 64;
const CHARACTERS_PER_YIELD = 1024 * 1024;

/** Mixed into a cell's hash ahead of what it holds, so that no two kinds of cell agree. */
const MISSING_MARK = 0x4d495353;
const NULL_MARK = 0x4e554c4c;
const BYTES_MARK = 0x42494e41;
const UNSIGNED_MARK = 0x55494e54;

type NumberColumn = Extract<StoredColumn, { kind: 'number' }>;

/** One side's values of one column, in the order of the pairs. */
type HeldColumn =
    | { readonly kind: 'number'; readonly values: Float64Array; readonly missing: Uint8Array }
    | { readonly kind: 'cells'; readonly values: CellValue[] };

/** The first position in sorted `rows` from `low` to `high` whose row is not below `row`. */
function first_at_least(rows: Uint32Array, row: number, low: number, high: number): number {
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (rows[middle] < row) low = middle + 1;
        else high = middle;
    }
    return low;
}

/** Where some of the rows asked for are in a part. */
export interface RowsInPart {
    readonly part: StoredColumnPart;
    /** The rows, ascending, are `sorted[from]` to `sorted[to - 1]`. */
    readonly sorted: Uint32Array;
    readonly from: number;
    readonly to: number;
    /** What to add to a row for its index in the part's values. */
    readonly shift: number;
    /** `order[i]` is the position asked for of `sorted[i]`; `i` itself when absent. */
    readonly order?: Uint32Array;
}

class TableRowPair implements StoredRowPair {
    rows_per_comparison: number;
    private readonly most_rows_per_comparison: number;
    /** Whether both sides keep a column as numbers; else its cells are compared as text. */
    private readonly numbers: readonly boolean[];
    /** The original's columns, kept from one comparison to the next for their room. */
    private readonly held: (HeldColumn | undefined)[] = [];

    constructor(
        private readonly original: StoredTableRows,
        private readonly modified: StoredTableRows,
    ) {
        const [left, right] = [original.column_kinds, modified.column_kinds];
        const width = Math.max(left.length, right.length);
        // A column only one side has is of its own kind there.
        this.numbers = Array.from({ length: width }, (_, column) =>
            (left[column] ?? 'number') === 'number' && (right[column] ?? 'number') === 'number');
        const row_bytes = this.numbers.reduce((sum, numbers, column) => sum + (
            numbers ? NUMBER_BYTES : this.stored_alike(column) ? CELL_BYTES : SPELLED_CELL_BYTES
        ), 1);
        this.most_rows_per_comparison = Math.floor(HELD_BYTES / row_bytes);
        this.rows_per_comparison = this.most_rows_per_comparison;
    }

    /** Whether both sides keep a column the same way, so that equal values are stored alike. */
    private stored_alike(column: number): boolean {
        const [left, right] = [this.original.column_kinds, this.modified.column_kinds];
        return column >= left.length || column >= right.length || left[column] === right[column];
    }

    *hash_rows(
        side: Side, start: number, count: number, hashes: RowHashes, offset: number,
    ): Generator<void, void> {
        hashes.a.fill(0, offset + start, offset + start + count);
        hashes.b.fill(0, offset + start, offset + start + count);
        // A sum over the columns, whose parts come in no set order. An empty
        // cell adds nothing, as one that is not there.
        for (let at = 0; at < count; at += ROWS_PER_READ) {
            const rows = Math.min(ROWS_PER_READ, count - at);
            for (const part of this[side].parts(start + at, rows)) {
                const into = offset + start + at + part.at;
                const { kind } = part.values;
                if (kind !== 'text' && this.stored_alike(part.column)) {
                    if (kind === 'number') hash_numbers(part, part.values, hashes, into);
                    else hash_bigints(part, part.values, hashes, into);
                } else yield* hash_cells(part, hashes, into);
                yield;
            }
        }
    }

    *count_differences(
        original: Uint32Array, modified: Uint32Array, counts: Uint32Array,
    ): Generator<void, boolean> {
        counts.fill(0, 0, original.length);
        let text = 0;
        for (const found of rows_in_parts(this.original, original)) {
            text += hold(found, this.room_for(found.part.column, original.length), HELD_TEXT - text);
            if (text > HELD_TEXT && original.length > 1) {
                this.rows_per_comparison = original.length >>> 1;
                // A smaller batch writes over only some of it.
                for (const held of this.held) if (held?.kind === 'cells') held.values.fill('');
                return false;
            }
            yield;
        }
        if (text * 2 <= HELD_TEXT) {
            this.rows_per_comparison = Math.min(
                this.most_rows_per_comparison, 2 * this.rows_per_comparison,
            );
        }
        for (const found of rows_in_parts(this.modified, modified)) {
            compare(found, this.held[found.part.column], counts);
            yield;
        }
        // Columns the modified side does not have: a cell that is not empty differs.
        for (let column = this.modified.column_kinds.length; column < this.held.length; column++) {
            const only = this.held[column]!;
            for (let i = 0; i < original.length; i++) {
                if (only.kind === 'number' || only.values[i] !== '') counts[i]++;
            }
            yield;
        }
        return true;
    }

    /**
     * Compares the cells themselves while that reads the original about twice
     * at most: rows that moved as blocks, or few of them. Rows scattered over
     * a large table would have it read again for every batch, so those are
     * compared by a SHA-256 digest of each row's cells, in one read.
     */
    *same_rows(original: Uint32Array, modified: Uint32Array): Generator<void, boolean> {
        let at = 0;
        if (reads_over(original, this.rows_per_comparison) <= 2) {
            const counts = new Uint32Array(Math.min(original.length, this.rows_per_comparison));
            while (at < original.length) {
                const end = Math.min(original.length, at + counts.length);
                // Too much text to keep: the digests do for the rest.
                if (!(yield* this.count_differences(
                    original.subarray(at, end), modified.subarray(at, end), counts,
                ))) break;
                for (let i = 0; i < end - at; i++) if (counts[i] !== 0) return false;
                at = end;
            }
        }
        return at === original.length
            || (yield* this.same_digests(original.subarray(at), modified.subarray(at)));
    }

    private *same_digests(original: Uint32Array, modified: Uint32Array): Generator<void, boolean> {
        const [left, right] = [this.original.column_kinds, this.modified.column_kinds];
        const records = new RowRecords(
            this.numbers.map((_, column): RecordColumn =>
                left[column] === 'number' && right[column] === 'number' ? 'number' : 'cell'),
            HELD_BYTES, ROWS_PER_READ,
        );
        const digests = new Uint8Array(original.length * DIGEST_BYTES);
        yield* this.digest_rows(this.original, original, records, (position, digest) => {
            for (let i = 0; i < DIGEST_BYTES; i++) {
                digests[position * DIGEST_BYTES + i] = digest.charCodeAt(i);
            }
        });
        let same = true;
        yield* this.digest_rows(this.modified, modified, records, (position, digest) => {
            for (let i = 0; i < DIGEST_BYTES; i++) {
                if (digests[position * DIGEST_BYTES + i] !== digest.charCodeAt(i)) same = false;
            }
        });
        return same;
    }

    /** Give `use` each row's digest, a character a byte, with the row's position in `rows`. */
    private *digest_rows(
        side: StoredTableRows,
        rows: Uint32Array,
        records: RowRecords,
        use: (position: number, digest: string) => void,
    ): Generator<void, void> {
        const { sorted, order } = in_file_order(rows);
        for (const [from, to] of spans(sorted, records.rows)) {
            records.clear(to - from);
            for (const found of parts_of_span(side, sorted, from, to)) {
                yield* records.add(found, from);
                yield;
            }
            for (let i = from; i < to; i++) {
                use(order === undefined ? i : order[i], records.digest(i - from));
                if (i % 1024 === 1023) yield;
            }
        }
    }

    private room_for(column: number, rows: number): HeldColumn {
        const held = this.held[column];
        if (held !== undefined && held.values.length >= rows) return held;
        return this.held[column] = this.numbers[column]
            ? { kind: 'number', values: new Float64Array(rows), missing: new Uint8Array(rows) }
            : { kind: 'cells', values: new Array<CellValue>(rows) };
    }
}

/** `rows`, none twice, ascending, and the position each had, or no `order` when they were. */
function in_file_order(rows: Uint32Array): { sorted: Uint32Array; order?: Uint32Array } {
    let ascending = true;
    let first = rows[0];
    let last = rows[0];
    for (let i = 1; i < rows.length; i++) {
        if (rows[i] < rows[i - 1]) ascending = false;
        if (rows[i] < first) first = rows[i];
        if (rows[i] > last) last = rows[i];
    }
    if (ascending) return { sorted: rows };
    // The position of each row of the file, plus 1.
    const positions = new Uint32Array(last - first + 1);
    for (let i = 0; i < rows.length; i++) positions[rows[i] - first] = i + 1;
    const sorted = new Uint32Array(rows.length);
    const order = new Uint32Array(rows.length);
    for (let row = 0, i = 0; row < positions.length; row++) {
        if (positions[row] === 0) continue;
        sorted[i] = first + row;
        order[i++] = positions[row] - 1;
    }
    return { sorted, order };
}

/** The positions in `sorted` where stretches of at most `most` rows of the file begin and end. */
function* spans(sorted: Uint32Array, most: number): Generator<[number, number], void> {
    for (let from = 0; from < sorted.length;) {
        const to = first_at_least(sorted, sorted[from] + most, from, sorted.length);
        yield [from, to];
        from = to;
    }
}

/** How often `rows` taken `batch` at a time have each part of the file they touch read, on average. */
function reads_over(rows: Uint32Array, batch: number): number {
    const last_batch = new Map<number, number>();
    let reads = 0;
    for (let i = 0; i < rows.length; i++) {
        const span = Math.floor(rows[i] / ROWS_PER_READ);
        const current = Math.floor(i / batch);
        if (last_batch.get(span) === current) continue;
        last_batch.set(span, current);
        reads++;
    }
    return reads / Math.max(1, last_batch.size);
}

/** The parts of a stretch of rows of a side, each with those it holds of the rows asked for. */
function* parts_of_span(
    side: StoredTableRows, sorted: Uint32Array, from: number, to: number,
): Generator<Omit<RowsInPart, 'order'>, void> {
    const start = sorted[from];
    for (const part of side.parts(start, sorted[to - 1] - start + 1)) {
        const first = start + part.at;
        yield {
            part,
            sorted,
            from: first_at_least(sorted, first, from, to),
            to: first_at_least(sorted, first + part.count, from, to),
            shift: -first,
        };
    }
}

/** The parts of `rows` of a side, each with the rows it holds of those asked for. */
function* rows_in_parts(side: StoredTableRows, rows: Uint32Array): Generator<RowsInPart, void> {
    const { sorted, order } = in_file_order(rows);
    for (const [from, to] of spans(sorted, ROWS_PER_READ)) {
        for (const found of parts_of_span(side, sorted, from, to)) yield { ...found, order };
    }
}

/** The characters in `count` of a column's cells. */
function text_in(column: StoredColumn, count: number, index_of: (i: number) => number): number {
    let text = 0;
    for (let i = 0; i < count; i++) {
        const value = cell_value(column, index_of(i));
        if (typeof value === 'string') text += value.length;
    }
    return text;
}

/** Keep a part's values of the rows asked for, up to the first past `most` characters; the characters kept. */
function hold({ part, sorted, from, to, shift, order }: RowsInPart, held: HeldColumn, most: number): number {
    const column = part.values;
    if (held.kind === 'number') {
        const { values, missing } = column as NumberColumn;
        for (let i = from; i < to; i++) {
            const position = order === undefined ? i : order[i];
            held.values[position] = values[sorted[i] + shift];
            held.missing[position] = missing[sorted[i] + shift];
        }
        return 0;
    }
    // The reader slices each text from all it decoded at once, which a slice
    // kept would keep alive: too much of it for a few rows, or for the short
    // texts among long ones. V8 flattens the concatenation into a string of
    // its own.
    const rows = to - from;
    const copies = rows * 4 < part.count || (rows < part.count && column.kind === 'text'
        && 2 * text_in(column, rows, (i) => sorted[from + i] + shift) < text_in(column, part.count, (i) => i));
    let text = 0;
    for (let i = from; i < to; i++) {
        let value = cell_value(column, sorted[i] + shift);
        if (copies && typeof value === 'string') value = ` ${value}`.slice(1);
        held.values[order === undefined ? i : order[i]] = value;
        if (typeof value === 'string' || value instanceof Uint8Array) text += value.length;
        if (text > most) break;
    }
    return text;
}

/** Add 1 to the count of each row asked for whose value in a part is not the one held. */
function compare(
    { part, sorted, from, to, shift, order }: RowsInPart,
    held: HeldColumn | undefined,
    counts: Uint32Array,
): void {
    const column = part.values;
    if (held?.kind === 'number') {
        const { values, missing } = column as NumberColumn;
        for (let i = from; i < to; i++) {
            const position = order === undefined ? i : order[i];
            const index = sorted[i] + shift;
            const code = missing[index];
            if (code !== held.missing[position]) counts[position]++;
            else if (code === 0) {
                const left = held.values[position];
                const right = values[index];
                // 0 and -0 read the same, and so does every NaN.
                if (left !== right && (left === left || right === right)) counts[position]++;
            }
        }
        return;
    }
    for (let i = from; i < to; i++) {
        const position = order === undefined ? i : order[i];
        const left = held === undefined ? '' : held.values[position];
        if (!same_value(left, cell_value(column, sorted[i] + shift))) counts[position]++;
    }
}

function hash_numbers(
    { column, count }: StoredColumnPart,
    { values, missing }: NumberColumn,
    { a, b }: RowHashes,
    into: number,
): void {
    const key_a = mix_a(SEED_A, column);
    const key_b = mix_b(SEED_B, column);
    const words = new Int32Array(values.buffer, values.byteOffset, count * 2);
    for (let i = 0; i < count; i++) {
        let low = words[2 * i];
        let high = words[2 * i + 1];
        const value = values[i];
        if (missing[i] !== 0) {
            low = MISSING_MARK;
            high = missing[i];
        } else if (value === 0) low = high = 0;
        else if (value !== value) {
            low = 0;
            high = 0x7ff80000;
        }
        // Small whole numbers differ in a few bits of the last word only. Mixed
        // once, those of several columns add up alike far too often.
        a[into + i] += mix_a(mix_a(mix_a(key_a, low), high), 0);
        b[into + i] += mix_b(mix_b(mix_b(key_b, low), high), 0);
    }
}

function hash_bigints(
    { column, count }: StoredColumnPart,
    { values, missing }: Extract<StoredColumn, { kind: 'bigint' }>,
    { a, b }: RowHashes,
    into: number,
): void {
    const key_a = mix_a(SEED_A, column);
    const key_b = mix_b(SEED_B, column);
    const words = new Int32Array(values.buffer, values.byteOffset, count * 2);
    const unsigned = values instanceof BigUint64Array;
    for (let i = 0; i < count; i++) {
        let low = words[2 * i];
        let high = words[2 * i + 1];
        let mark = 0;
        if (missing[i] !== 0) {
            mark = low = MISSING_MARK;
            high = missing[i];
        // The bits of a negative number in a signed column.
        } else if (unsigned && high < 0) mark = UNSIGNED_MARK;
        a[into + i] += mix_a(mix_a(mix_a(key_a, mark), low), high);
        b[into + i] += mix_b(mix_b(mix_b(key_b, mark), low), high);
    }
}

function* hash_cells(
    { column, values, count }: StoredColumnPart,
    { a, b }: RowHashes,
    into: number,
): Generator<void, void> {
    const key_a = mix_a(SEED_A, column);
    const key_b = mix_b(SEED_B, column);
    // The reader gives a repeated long text as one string many times over.
    const long = new Map<string, readonly [number, number]>();
    const text_bytes = new TextBytes();
    const hashed = { a: new Int32Array(1), b: new Int32Array(1) };
    const hash_all = (bytes: Uint8Array) => {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        hash_bytes(view, 0, bytes.length, hashed, 0);
    };
    let work = 0;
    for (let i = 0; i < count; i++) {
        const cell = cell_value(values, i);
        if (cell === '') continue;
        const value = typeof cell === 'number' || typeof cell === 'bigint' ? String(cell) : cell;
        let hash_a: number;
        let hash_b: number;
        const is_long = typeof value === 'string' && value.length > LONG_TEXT;
        const known = is_long ? long.get(value) : undefined;
        if (known !== undefined) [hash_a, hash_b] = known;
        else if (is_long) {
            hash_all(text_bytes.of(value));
            hash_a = mix_a(SEED_A, hashed.a[0]);
            hash_b = mix_b(SEED_B, hashed.b[0]);
            long.set(value, [hash_a, hash_b]);
            work += value.length;
        } else if (typeof value === 'string') {
            hash_a = mix_a(SEED_A, value.length);
            hash_b = mix_b(SEED_B, value.length);
            for (let k = 0; k < value.length; k++) {
                const unit = value.charCodeAt(k);
                hash_a = mix_a(hash_a, unit);
                hash_b = mix_b(hash_b, unit);
            }
            work += value.length;
        } else if (value instanceof Uint8Array) {
            hash_all(value);
            hash_a = mix_a(BYTES_MARK, hashed.a[0]);
            hash_b = mix_b(BYTES_MARK, hashed.b[0]);
            work += value.length;
        } else {
            const mark = value === null ? NULL_MARK : MISSING_MARK + value.code;
            hash_a = mix_a(SEED_A, mark);
            hash_b = mix_b(SEED_B, mark);
        }
        a[into + i] += mix_a(key_a, hash_a);
        b[into + i] += mix_b(key_b, hash_b);
        if (work >= CHARACTERS_PER_YIELD) {
            work = 0;
            yield;
        }
    }
}
