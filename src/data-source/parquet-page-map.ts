/**
 * Where a Parquet file keeps the pages a read of some rows needs, from its
 * footer and page index (each column chunk's "offset index").
 *
 * Only a guide to what to read together (see `ParquetFileReads`): the reader
 * still asks for every byte it uses. A chunk without a page index, or whose
 * index makes no sense, gives no ranges.
 */

/** Bytes [start, end) of the file. */
export interface ByteRange {
    readonly start: number;
    readonly end: number;
}

/** A page, or a chunk's dictionary. */
export interface PageRange extends ByteRange {
    /**
     * When the reader first uses it. In one call it takes one range of rows
     * after another. For each it first goes to the page the range starts in, in
     * every column, unless it starts with the page. Then it reads the rest,
     * one column after another.
     */
    readonly step: number;
}

/** Rows [start, start + count) of the file. */
export type RowRange = readonly [start: number, count: number];

// Types of Thrift's compact protocol, which the footer and page index are in.
const TRUE = 1;
const FALSE = 2;
const BYTE = 3;
const I64 = 6;
const DOUBLE = 7;
const BINARY = 8;
const LIST = 9;
const SET = 10;
const STRUCT = 12;
const MAX_DEPTH = 16;
/** Bytes of the longest varint: 64 bits, 7 in each. */
const MAX_VARINT_BYTES = 10;

/** Reads the few fields wanted from Thrift's compact protocol, skipping the rest. */
class CompactReader {
    private at = 0;

    constructor(private readonly bytes: Uint8Array) {}

    private byte(): number {
        if (this.at >= this.bytes.length) throw new RangeError('unexpected end of Parquet metadata');
        return this.bytes[this.at++];
    }

    private varint(): number {
        let value = 0;
        for (let n = 0, scale = 1; n < MAX_VARINT_BYTES; n++, scale *= 128) {
            const byte = this.byte();
            value += (byte & 0x7f) * scale;
            if (byte < 0x80) return value;
        }
        // Read on, a damaged one would pass the largest number and give NaN,
        // and a skip by that never comes to the end of the bytes.
        throw new RangeError('a number in Parquet metadata is too long');
    }

    /** An i16, i32 or i64, exact within the safe integers. */
    int(): number {
        const value = this.varint();
        return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    }

    /** Each field of a struct to `read`, which reads its value and returns true, or returns false to skip it. */
    struct(read: (id: number) => boolean, depth = 0): void {
        let id = 0;
        for (;;) {
            const header = this.byte();
            if (header === 0) return;
            const delta = header >> 4;
            id = delta === 0 ? this.int() : id + delta;
            if (!read(id)) this.skip(header & 0x0f, depth);
        }
    }

    /** `item` once for each item of a list, to read it. */
    list(item: () => void): void {
        for (let n = this.list_size(this.byte()); n > 0; n--) item();
    }

    private list_size(header: number): number {
        const size = header >> 4 === 15 ? this.varint() : header >> 4;
        // Each item takes at least a byte, so a damaged size cannot run on.
        if (size > this.bytes.length - this.at) throw new RangeError('Parquet metadata lists too much');
        return size;
    }

    private skip(type: number, depth: number): void {
        if (depth > MAX_DEPTH) throw new RangeError('Parquet metadata is nested too deeply');
        if (type === TRUE || type === FALSE) return;
        if (type === BYTE) this.at += 1;
        else if (type > BYTE && type <= I64) this.varint();
        else if (type === DOUBLE) this.at += 8;
        else if (type === BINARY) {
            const length = this.varint();
            this.at += length;
        } else if (type === LIST || type === SET) {
            const header = this.byte();
            const item = header & 0x0f;
            for (let n = this.list_size(header); n > 0; n--) {
                // A bool is in its field's header, but takes a byte in a list.
                this.skip(item === TRUE || item === FALSE ? BYTE : item, depth + 1);
            }
        } else if (type === STRUCT) this.struct(() => false, depth + 1);
        else throw new RangeError(`unknown type ${type} in Parquet metadata`);
    }
}

/**
 * Pages kept in memory once read from the index, counting each chunk as
 * `CHUNK_COST` more: about 25 MB. Past this only the last chunk's are, and the
 * others are read again when asked for. That takes tens of thousands of chunks
 * of a few pages each, quick to read again: an index of more large ones would
 * be over the size of one read, and is not used.
 */
const MAX_KEPT_PAGES = 1 << 20;
const CHUNK_COST = 16;

/** One column chunk's data pages: page `p` is bytes `starts[p]` to `ends[p]`, from row `rows[p]` of its row group. */
interface ChunkPages {
    readonly starts: readonly number[];
    readonly ends: readonly number[];
    readonly rows: readonly number[];
}

/** What the footer says of one column chunk. */
interface Chunk {
    /** Where its dictionary page starts, or else its first data page. */
    readonly start: number;
    /** Whether every data page needs the dictionary page, as far as the footer says. */
    readonly all_dictionary: boolean;
    readonly index: ByteRange;
    /** Its page index, while kept; null when it has none. */
    pages?: ChunkPages | null;
}

interface RowGroup {
    readonly first_row: number;
    readonly end_row: number;
    /** By leaf column. */
    readonly chunks: readonly Chunk[];
}

// Parquet's PageType and Encoding numbers.
const DATA_PAGE = 0;
const DATA_PAGE_V2 = 3;
const PLAIN_DICTIONARY = 2;
const RLE_DICTIONARY = 8;

/** The integers of a struct's fields 1 to `count`, by field; 0 for one left out. */
function read_integers(reader: CompactReader, count: number): number[] {
    const values = new Array<number>(count + 1).fill(0);
    reader.struct((id) => {
        if (id < 1 || id > count) return false;
        values[id] = reader.int();
        return true;
    });
    return values;
}

/** The child count of a footer's `SchemaElement`; 0 for a leaf. */
function read_child_count(reader: CompactReader): number {
    let count = 0;
    reader.struct((id) => {
        if (id !== 5) return false;
        count = reader.int();
        return true;
    });
    return count;
}

/** A footer's `ColumnChunk`. */
function read_chunk(reader: CompactReader): Chunk {
    let data_start = 0;
    let dictionary_start = 0;
    let index_start = 0;
    let index_bytes = 0;
    let dictionary_pages = 0;
    let other_pages = 0;
    reader.struct((id) => {
        if (id === 4) index_start = reader.int();
        else if (id === 5) index_bytes = reader.int();
        else if (id !== 3) return false;
        else reader.struct((field) => {
            if (field === 9) data_start = reader.int();
            else if (field === 11) dictionary_start = reader.int();
            else if (field !== 13) return false;
            else reader.list(() => {
                const [, type, encoding, pages] = read_integers(reader, 3);
                if (type !== DATA_PAGE && type !== DATA_PAGE_V2) return;
                if (encoding === PLAIN_DICTIONARY || encoding === RLE_DICTIONARY) dictionary_pages += pages;
                else other_pages += pages;
            });
            return true;
        });
        return true;
    });
    return {
        start: dictionary_start > 0 && dictionary_start < data_start ? dictionary_start : data_start,
        all_dictionary: dictionary_pages > 0 && other_pages === 0,
        index: { start: index_start, end: index_start + index_bytes },
    };
}

/** An `OffsetIndex`; null unless its pages follow each other in the file and by row, from row 0. */
function read_offset_index(bytes: Uint8Array): ChunkPages | null {
    const reader = new CompactReader(bytes);
    const pages: { starts: number[]; ends: number[]; rows: number[] } = { starts: [], ends: [], rows: [] };
    let end = 0;
    let row = 0;
    let in_order = true;
    reader.struct((id) => {
        if (id !== 1) return false;
        reader.list(() => {
            const [, page_start, page_bytes, first_row] = read_integers(reader, 3);
            in_order &&= page_start >= end && page_bytes > 0
                && (pages.rows.length === 0 ? first_row === 0 : first_row >= row);
            end = page_start + page_bytes;
            row = first_row;
            pages.starts.push(page_start);
            pages.ends.push(end);
            pages.rows.push(first_row);
        });
        return true;
    });
    if (!in_order || pages.starts.length === 0) return null;
    // Copied to their own length: a pushed array keeps room to grow.
    return { starts: pages.starts.slice(), ends: pages.ends.slice(), rows: pages.rows.slice() };
}

/** Index of the page with `row`, from the first row of each page: the last one that starts there or before. */
function page_holding(first_rows: readonly number[], row: number): number {
    let low = 0;
    let high = first_rows.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (first_rows[middle] <= row) low = middle + 1;
        else high = middle;
    }
    return low - 1;
}

/** Each top-level column's first leaf column, from the child counts of the schema's depth-first list. */
function first_leaves(children: readonly number[]): number[] {
    const leaves: number[] = [];
    let leaf = 0;
    // Elements left to list before the current top-level column is complete.
    let left = 0;
    for (const count of children.slice(1)) {
        if (left === 0) {
            leaves.push(leaf);
            left = 1;
        }
        left += count - 1;
        if (count === 0) leaf += 1;
    }
    return leaves;
}

export class ParquetPageMap {
    /** The chunks with pages kept, and what they count (see `MAX_KEPT_PAGES`). */
    private kept: Chunk[] = [];
    private kept_pages = 0;

    private constructor(
        /** The first leaf column of each of the file's columns, as the reader counts them. */
        private readonly leaves: readonly number[],
        private readonly groups: readonly RowGroup[],
        private readonly index_start: number,
        private readonly index: Uint8Array,
    ) {}

    /**
     * The map of the file with `footer`, or undefined when the file has no
     * page index or its metadata makes no sense here. The page index is
     * asked of `read_index` at once, as the reader reads it when it opens.
     */
    static read(
        footer: Uint8Array,
        read_index: (range: ByteRange) => Uint8Array | undefined,
    ): ParquetPageMap | undefined {
        const children: number[] = [];
        const groups: RowGroup[] = [];
        let start = Number.POSITIVE_INFINITY;
        let end = 0;
        let listed = 0;
        try {
            const reader = new CompactReader(footer);
            reader.struct((id) => {
                if (id === 2) reader.list(() => children.push(read_child_count(reader)));
                else if (id !== 4) return false;
                else reader.list(() => {
                    const chunks: Chunk[] = [];
                    let rows = 0;
                    reader.struct((field) => {
                        if (field === 1) reader.list(() => chunks.push(read_chunk(reader)));
                        else if (field === 3) rows = reader.int();
                        else return false;
                        return true;
                    });
                    for (const { index } of chunks) {
                        if (index.end <= index.start) continue;
                        start = Math.min(start, index.start);
                        end = Math.max(end, index.end);
                        listed += index.end - index.start;
                    }
                    const first_row = groups.at(-1)?.end_row ?? 0;
                    groups.push({ first_row, end_row: first_row + rows, chunks });
                });
                return true;
            });
        } catch (error) {
            if (error instanceof RangeError) return undefined;
            throw error;
        }
        // Each chunk's is its own. In a damaged file any number could name the
        // same bytes, and take that many times as long to read.
        if (listed > end - start) return undefined;
        const index = end > start ? read_index({ start, end }) : undefined;
        return index && new ParquetPageMap(first_leaves(children), groups, start, index);
    }

    private pages_of(chunk: Chunk): ChunkPages | null {
        if (chunk.pages !== undefined) return chunk.pages;
        chunk.pages = null;
        if (chunk.index.end <= chunk.index.start) return null;
        try {
            chunk.pages = read_offset_index(this.index.subarray(
                chunk.index.start - this.index_start, chunk.index.end - this.index_start,
            ));
        } catch (error) {
            if (!(error instanceof RangeError)) throw error;
        }
        const { pages } = chunk;
        if (pages === null) return null;
        this.kept_pages += pages.starts.length + CHUNK_COST;
        if (this.kept_pages > MAX_KEPT_PAGES) {
            for (const other of this.kept) other.pages = undefined;
            this.kept = [];
            this.kept_pages = pages.starts.length + CHUNK_COST;
        }
        this.kept.push(chunk);
        return pages;
    }

    /**
     * What a read of `rows` (ascending and apart) of `column` needs, in file
     * order: the data pages that hold them, and the dictionary page when they
     * surely use it. A chunk whose writer gave up on its dictionary part way
     * does not say from which page, so there only its first page counts on it.
     */
    ranges(column: number, rows: readonly RowRange[]): PageRange[] {
        const ranges: PageRange[] = [];
        let r = 0;
        for (const group of this.groups) {
            while (r < rows.length && rows[r][0] + rows[r][1] <= group.first_row) r++;
            if (r === rows.length) break;
            if (rows[r][0] >= group.end_row) continue;
            const chunk = group.chunks[this.leaves[column]];
            const pages = chunk === undefined ? null : this.pages_of(chunk);
            if (pages === null) continue;
            const first = ranges.length;
            for (let p = 0, k = r; p < pages.starts.length; p++) {
                const page_start = group.first_row + pages.rows[p];
                while (k < rows.length && rows[k][0] + rows[k][1] <= page_start) k++;
                if (k === rows.length || rows[k][0] >= group.end_row) break;
                const page_end = p + 1 < pages.rows.length ? group.first_row + pages.rows[p + 1] : group.end_row;
                if (rows[k][0] >= page_end) {
                    p = page_holding(pages.rows, rows[k][0] - group.first_row) - 1;
                    continue;
                }
                const step = 2 * k + (rows[k][0] > page_start ? 0 : 1);
                if (
                    ranges.length === first && chunk.start > 0 && chunk.start < pages.starts[0]
                    && (p === 0 || chunk.all_dictionary)
                ) {
                    ranges.push({ start: chunk.start, end: pages.starts[0], step });
                }
                ranges.push({ start: pages.starts[p], end: pages.ends[p], step });
            }
        }
        return ranges;
    }
}
