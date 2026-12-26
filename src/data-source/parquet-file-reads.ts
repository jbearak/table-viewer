import * as fs from 'node:fs';
import { ParquetPageMap, type ByteRange, type RowRange } from './parquet-page-map';

/** One read of the file asks for at most this, so what one brings in and does not use is bounded. */
export const PARQUET_READ_BYTES = 8 * 1024 * 1024;
/** Bytes of the file each source keeps, first read first dropped: a few screens' pages. */
export const PARQUET_HELD_BYTES = 16 * 1024 * 1024;
/** Reads kept at most: a page can be so tiny that what is noted of it takes more than its bytes. */
const MAX_HELD_READS = 16_384;
/** The reads kept are found by the stretches of the file they touch, of this many bytes each. */
const STRETCH_BYTES = 8 * 1024;
/**
 * Bytes nobody asked for that one read may bring in to save another trip to
 * the drive, as a share of those asked for.
 */
const MAX_WASTE = 1 / 8;
/** How far one read goes past what was asked for in a file that does not say where its pages are. */
const MAX_AHEAD_BYTES = 256 * 1024;
/** Read first when a file opens: most footers and page indexes fit, as Arrow's readers assume. */
const TAIL_BYTES = 64 * 1024;

/** Columns (as the reader counts them) and rows about to be read. */
export interface ExpectedRead {
    readonly columns: readonly number[];
    readonly rows: readonly RowRange[];
}

/** Bytes of the file one read returned, kept from `at` of the buffer. */
interface HeldRead extends ByteRange {
    readonly at: number;
}

/** Bytes to read from the file at once. */
interface PlannedRead extends ByteRange {
    made?: true;
}

/**
 * The reads of one Parquet file. The reader asks for a page or a header at a
 * time, tens of them for one screen, which on a network drive is a round trip
 * each while the app waits. Here a read brings in the needed pages that lie
 * next to it as well, and the last ones are kept for the screens that follow.
 *
 * Says nothing about the file changing: the source checks that before it
 * gives out anything decoded from these bytes, kept ones included.
 */
export class ParquetFileReads {
    /**
     * What the reads kept are in, written round and round: a new buffer for
     * each read would cost more than the read of a file on a local disk.
     */
    private buffer?: Buffer;
    private buffer_at = 0;
    /** The reads kept, first read first, after `dropped` that no longer are. */
    private kept: HeldRead[] = [];
    private dropped = 0;
    /** The reads kept that touch each stretch of the file. */
    private readonly by_stretch = new Map<number, HeldRead[]>();
    private map?: ParquetPageMap;
    /** Reads planned for what is expected, in file order and apart. */
    private planned: PlannedRead[] = [];
    /** Bytes the reader asked for, less those read from the file, since the last `expect`. */
    private spare = 0;

    constructor(private readonly fd: number, readonly size: number) {
        this.planned = [{ start: Math.max(0, size - TAIL_BYTES), end: size }];
    }

    /** The file's last 8 bytes, or all of a shorter file. */
    tail(): Uint8Array {
        const tail = new Uint8Array(Math.min(8, this.size));
        this.read(tail, this.size - tail.length);
        return tail;
    }

    /** Find out where the file's pages are, right after a reader read `footer_bytes` of footer. */
    map_pages(footer_bytes: number): void {
        const read = ({ start, end }: ByteRange): Uint8Array | undefined => {
            // Larger ones are not kept, so would be read from the file twice.
            if (start < 0 || end > this.size || end - start > PARQUET_READ_BYTES) return undefined;
            const bytes = new Uint8Array(end - start);
            this.read(bytes, start);
            return bytes;
        };
        const end = this.size - 8;
        const footer = read({ start: end - footer_bytes, end });
        this.map = footer && ParquetPageMap.read(footer, read);
    }

    /** Drop the bytes kept. */
    close(): void {
        this.kept = [];
        this.dropped = 0;
        this.by_stretch.clear();
        this.buffer = undefined;
        this.planned = [];
        this.map = undefined;
    }

    /** Bytes of the file a read of `rows` of `column` needs, as far as its page index says. */
    needed_bytes(column: number, rows: readonly RowRange[]): number {
        const ranges = this.map?.ranges(column, rows) ?? [];
        return ranges.reduce((bytes, { start, end }) => bytes + end - start, 0);
    }

    /** Plan the file reads for what the reader is about to be asked for, instead of what was expected before. */
    expect(reads: readonly ExpectedRead[]): void {
        this.planned = [];
        this.spare = 0;
        if (this.map === undefined) return;
        const needed: (ByteRange & { readonly column: number })[] = [];
        let column_count = 0;
        for (const { columns, rows } of reads) {
            column_count += columns.length;
            for (const column of columns) {
                for (const range of this.map.ranges(column, rows)) {
                    // A larger page is read for the reader alone (see `read`).
                    if (range.end - range.start > PARQUET_READ_BYTES || range.end > this.size) continue;
                    if (!this.holds(range)) needed.push({ ...range, column });
                }
            }
        }
        needed.sort((a, b) => a.start - b.start);
        const bytes = needed.reduce((sum, { start, end }) => sum + end - start, 0);
        if (bytes <= PARQUET_READ_BYTES) {
            this.planned = joined(needed, PARQUET_READ_BYTES);
            return;
        }
        // The reader goes from column to column for each run of rows. When not
        // all of it can be kept until used, what each column has read ahead must.
        const most = Math.min(PARQUET_READ_BYTES, PARQUET_HELD_BYTES / (2 * column_count));
        // Nor may a column's first pages, used with the first rows, come with
        // the last ones of the column before it, used with the last.
        const by_column = new Map<number, ByteRange[]>();
        for (const range of needed) {
            const ranges = by_column.get(range.column);
            if (ranges === undefined) by_column.set(range.column, [range]);
            else ranges.push(range);
        }
        const split = new Set<number>();
        for (const [column, ranges] of by_column) if (joined(ranges, most).length > 1) split.add(column);
        const together: ByteRange[][] = [];
        let before: number | undefined;
        for (const range of needed) {
            if (range.column === before || (before !== undefined && !split.has(before) && !split.has(range.column))) {
                together.at(-1)!.push(range);
            } else together.push([range]);
            before = range.column;
        }
        this.planned = together.flatMap((ranges) => joined(ranges, most));
    }

    /** Fill `into` from `offset` of the file: what the reader calls for every byte it uses. */
    readonly read = (into: Uint8Array, offset: number): void => {
        if (offset < 0 || offset + into.length > this.size) throw new RangeError('unexpected end of file');
        if (into.length > PARQUET_READ_BYTES) {
            this.read_file(into, offset);
            return;
        }
        this.spare += into.length;
        const end = offset + into.length;
        for (let at = offset; at < end;) {
            const read = this.held_at(at) ?? this.fetch(at, end);
            const to = Math.min(end, read.end);
            const from = read.at + at - read.start;
            into.set(this.buffer!.subarray(from, from + to - at), at - offset);
            at = to;
        }
    };

    /** Read and keep the bytes from `at` on: the read planned there, else those up to `end` or a little more. */
    private fetch(at: number, end: number): HeldRead {
        const planned = this.planned[last_before(this.planned, at)];
        const is_planned = planned !== undefined && at < planned.end && !planned.made;
        if (is_planned) planned.made = true;
        const read = is_planned ? planned : { start: at, end: end + this.ahead(end - at) };
        try {
            return this.keep(read.start, Math.min(this.size, read.end));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EIO' || (read.start === at && read.end <= end)) throw error;
            // The drive may only be unable to read bytes nobody asked for.
            this.planned = [];
            return this.keep(at, end);
        }
    }

    /**
     * How far to read past `length` bytes asked for. Without a page index the
     * reader walks from page to page, asking for 64 KiB at each header, so it
     * asks for most bytes twice. Reading on by as many as that has spared
     * saves trips, and never reads more than was asked for.
     */
    private ahead(length: number): number {
        if (this.map !== undefined) return 0;
        return Math.max(0, Math.min(MAX_AHEAD_BYTES, PARQUET_READ_BYTES - length, this.spare - length));
    }

    /** Read bytes [start, end), at most `PARQUET_READ_BYTES`, over the ones kept longest. */
    private keep(start: number, end: number): HeldRead {
        const length = end - start;
        // Twice a small file, so what does not fit at the end drops nothing.
        this.buffer ??= Buffer.allocUnsafeSlow(Math.min(PARQUET_HELD_BYTES, 2 * this.size));
        const kept = () => this.kept.length - this.dropped;
        let at = this.buffer_at;
        if (at + length > this.buffer.length) {
            // What is left from the last time round was read before what is at the start.
            while (kept() > 0 && this.kept[this.dropped].at >= at) this.drop_first();
            at = 0;
        }
        while (kept() > 0) {
            const first = this.kept[this.dropped];
            if (kept() < MAX_HELD_READS && (first.at < at || first.at >= at + length)) break;
            this.drop_first();
        }
        this.read_file(this.buffer.subarray(at, at + length), start);
        this.spare -= length;
        this.buffer_at = at + length;
        const read = { start, end, at };
        this.kept.push(read);
        for (let stretch = stretch_of(start); stretch <= stretch_of(end - 1); stretch++) {
            const reads = this.by_stretch.get(stretch);
            if (reads === undefined) this.by_stretch.set(stretch, [read]);
            else reads.push(read);
        }
        return read;
    }

    /** Drop the read kept longest. */
    private drop_first(): void {
        const read = this.kept[this.dropped++];
        for (let stretch = stretch_of(read.start); stretch <= stretch_of(read.end - 1); stretch++) {
            const reads = this.by_stretch.get(stretch)!;
            if (reads.length === 1) this.by_stretch.delete(stretch);
            else reads.splice(reads.indexOf(read), 1);
        }
        if (this.dropped === MAX_HELD_READS) {
            this.kept.splice(0, this.dropped);
            this.dropped = 0;
        }
    }

    private read_file(into: Uint8Array, offset: number): void {
        for (let done = 0; done < into.length;) {
            // Node refuses reads of 2 GiB or more.
            const length = Math.min(into.length - done, 1 << 30);
            const bytes_read = fs.readSync(this.fd, into, done, length, offset + done);
            if (bytes_read === 0) throw new RangeError('unexpected end of file');
            done += bytes_read;
        }
    }

    private holds({ start, end }: ByteRange): boolean {
        return (this.held_at(start)?.end ?? 0) >= end;
    }

    /** The kept read with the byte at `offset`: of several, the one that reaches furthest. */
    private held_at(offset: number): HeldRead | undefined {
        let furthest: HeldRead | undefined;
        for (const read of this.by_stretch.get(stretch_of(offset)) ?? []) {
            if (read.start <= offset && offset < read.end && read.end > (furthest?.end ?? 0)) furthest = read;
        }
        return furthest;
    }
}

const stretch_of = (offset: number) => Math.floor(offset / STRETCH_BYTES);

/** Index of the last of `ranges` (by start) that starts at `offset` or before, or -1. */
function last_before(ranges: readonly ByteRange[], offset: number): number {
    let low = 0;
    let high = ranges.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (ranges[middle].start <= offset) low = middle + 1;
        else high = middle;
    }
    return low - 1;
}

/**
 * `ranges` (by start) joined into reads: the next one is joined while the
 * read stays within `most` bytes and wastes at most `MAX_WASTE` of what it
 * needs.
 */
function joined(ranges: readonly ByteRange[], most: number): ByteRange[] {
    const reads: { start: number; end: number }[] = [];
    let needed = 0;
    for (const { start, end } of ranges) {
        const last = reads.at(-1);
        // One already in the read (a page two expected reads share).
        if (last !== undefined && end <= last.end) continue;
        const more = end - Math.max(start, last?.end ?? start);
        if (
            last !== undefined && end - last.start <= most
            && end - last.start <= (needed + more) * (1 + MAX_WASTE)
        ) {
            last.end = end;
            needed += more;
        } else {
            reads.push({ start: Math.max(start, last?.end ?? start), end });
            needed = more;
        }
    }
    return reads;
}
