import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeParquet } from 'dta-parser-1.1';
import { ParquetReader } from 'pqparser';
import {
    PARQUET_HELD_BYTES,
    PARQUET_READ_BYTES,
    ParquetFileReads,
} from '../data-source/parquet-file-reads';
import { ParquetPageMap, type RowRange } from '../data-source/parquet-page-map';
import { FileParquetDataSource } from '../data-source/file-parquet-source';
import type { DataSource } from '../data-source/interface';
import { ParquetDataSource, parquet_reader_options } from '../data-source/parquet-source';
import { SourceFileChangedError } from '../data-source/source-file';

/** What was read of the file since the last `watch_reads`, and what to do before a read. */
const io = vi.hoisted(() => ({
    reads: [] as { offset: number; length: number }[],
    fstats: 0,
    before_read: undefined as ((offset: number, length: number) => void) | undefined,
}));
vi.mock('node:fs', async (import_original) => {
    const real = await import_original<typeof import('node:fs')>();
    const readSync = ((fd: number, into: Uint8Array, at: number, length: number, offset: number) => {
        io.before_read?.(offset, length);
        io.reads.push({ offset, length });
        return real.readSync(fd, into, at, length, offset);
    }) as typeof real.readSync;
    const fstatSync = ((...args: Parameters<typeof real.fstatSync>) => {
        io.fstats += 1;
        return real.fstatSync(...args);
    }) as typeof real.fstatSync;
    return { ...real, readSync, fstatSync, default: { ...real, readSync, fstatSync } };
});

const FIXTURES = path.join(__dirname, 'fixtures', 'parquet');
const ROWS = 60_000;
const COLUMNS = 12;

/** Numbers and repeated text side by side, 20,000 rows a row group: about 100 KB a column chunk. */
function table(base = 0): Uint8Array {
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    return writeParquet({
        variables: Array.from({ length: COLUMNS }, (_, c) => c % 2 === 0
            ? { name: `x${c}`, type: 'double' as const, values: Array.from({ length: ROWS }, (_, r) => base + r + random()) }
            : { name: `t${c}`, type: 'string' as const, values: Array.from({ length: ROWS }, () => `category ${Math.floor(random() * 400)}`) }),
    }, { rowGroupSize: 20_000 });
}

let bytes: Uint8Array | undefined;
let directory: string | undefined;
afterEach(() => {
    io.before_read = undefined;
    vi.restoreAllMocks();
    if (directory !== undefined) fs.rmSync(directory, { recursive: true, force: true });
    directory = undefined;
});

function write_file(content: Uint8Array): string {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-parquet-reads-'));
    const file = path.join(directory, 'rows.parquet');
    fs.writeFileSync(file, content);
    return file;
}

function watch_reads(): typeof io.reads {
    io.fstats = 0;
    return io.reads = [];
}

const total = (reads: readonly { length: number }[]) => reads.reduce((sum, { length }) => sum + length, 0);

/** The ranges the reader itself asks for, for the same rows and columns, one call for all, in the order it first does. */
function asked_for(content: Uint8Array, columns: readonly number[], rows: readonly RowRange[]) {
    const asked: { start: number; end: number }[] = [];
    let opened = false;
    const reader = new ParquetReader((into, offset) => {
        if (opened) asked.push({ start: offset, end: offset + into.length });
        into.set(content.subarray(offset, offset + into.length));
    }, content.length, parquet_reader_options());
    opened = true;
    try {
        reader.readRowsAt(rows.flatMap(([start, count]) => Array.from({ length: count }, (_, i) => start + i)), columns);
    } finally {
        reader.close();
    }
    const unique = new Map(asked.map((range) => [`${range.start}-${range.end}`, range]));
    return [...unique.values()];
}

function page_map(content: Uint8Array): ParquetPageMap | undefined {
    const footer = Buffer.from(content.subarray(content.length - 8)).readUInt32LE(0);
    return ParquetPageMap.read(
        content.subarray(content.length - 8 - footer, content.length - 8),
        ({ start, end }) => content.subarray(start, end),
    );
}

const cells = (source: DataSource, start: number, count = 256) =>
    source.read_rows(0, start, count).rows.map((row) => row.map((cell) => cell && [cell.raw, cell.formatted, cell.rawType]));

describe('reading a window of a Parquet file', () => {
    it('reads neighbouring pages together, no more than an eighth past them, and gives the same rows', async () => {
        const content = bytes ??= table();
        const all = Array.from({ length: COLUMNS }, (_, c) => c);
        const from_memory = await ParquetDataSource.create(content);
        const source = await FileParquetDataSource.open(write_file(content));
        try {
            for (const start of [0, 30_720, 59_000]) {
                const reads = watch_reads();
                const rows = cells(source, start);
                expect(reads.length).toBeLessThanOrEqual(2);
                // Pages asked for: every column's, and the text's dictionaries.
                const needed = asked_for(content, all, [[start, 256]]);
                expect(needed.length).toBeGreaterThanOrEqual(COLUMNS + COLUMNS / 2);
                expect(total(reads)).toBeLessThanOrEqual(
                    needed.reduce((sum, range) => sum + range.end - range.start, 0) * 9 / 8,
                );
                expect(rows).toEqual(cells(from_memory, start));
            }
        } finally {
            source.close();
            from_memory.close();
        }
    });

    it('reads nothing again for later rows of the same pages', async () => {
        const source = await FileParquetDataSource.open(write_file(bytes ??= table()));
        try {
            cells(source, 20_480);
            const reads = watch_reads();
            // Other windows of the decoded block, then other blocks of the row group.
            for (const start of [20_736, 22_528, 30_000]) cells(source, start);
            expect(reads).toEqual([]);
        } finally {
            source.close();
        }
    });

    it('works out what columns need only until it has them', async () => {
        const source = await FileParquetDataSource.open(write_file(table()));
        const asked = vi.spyOn(ParquetFileReads.prototype, 'needed_bytes');
        source.read_rows(0, 0, 256);
        expect(asked).toHaveBeenCalledTimes(COLUMNS);
        // Some are read for every window, and not held.
        const { alone } = (source as unknown as { block: { alone: Set<number> } }).block;
        expect(alone.size).toBeLessThan(COLUMNS);
        source.read_rows(0, 256, 256);
        expect(asked).toHaveBeenCalledTimes(COLUMNS + alone.size);
        source.close();
    });

    it('reads what scattered rows need once, when that is more than it keeps', async () => {
        let seed = 7;
        const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
        const rows = 400_000;
        const all = Array.from({ length: 8 }, (_, c) => c);
        const content = writeParquet({
            variables: all.map((c) => ({
                name: `x${c}`, type: 'double' as const, values: Array.from({ length: rows }, (_, r) => r + random()),
            })),
        }, { rowGroupSize: rows });
        const scattered = [...new Set(Array.from({ length: 100 }, () => Math.floor(random() * rows)))].sort((a, b) => a - b);
        const needed = asked_for(content, all, scattered.map((row) => [row, 1]));
        const needed_bytes = needed.reduce((sum, range) => sum + range.end - range.start, 0);
        expect(needed_bytes).toBeGreaterThan(PARQUET_HELD_BYTES);
        const from_memory = await ParquetDataSource.create(content);
        const source = await FileParquetDataSource.open(write_file(content));
        try {
            const reads = watch_reads();
            const read = source.read_rows_indexed(0, scattered);
            expect(total(reads)).toBeLessThanOrEqual(needed_bytes * 9 / 8);
            expect(reads.length).toBeLessThan(needed.length);
            expect(read.rows).toEqual(from_memory.read_rows_indexed(0, scattered).rows);
        } finally {
            source.close();
            from_memory.close();
        }
    });

    it('reads no more than the window where a block of all the columns would be too large to keep', async () => {
        const [rows, columns, length] = [5_000, 5, 1_024];
        // Text that does not compress, so that a block's pages are read in parts.
        const text = randomBytes(rows * columns * length * 3 / 4).toString('base64');
        const content = writeParquet({
            variables: Array.from({ length: columns }, (_, c) => ({
                name: `t${c}`, type: 'string' as const,
                values: Array.from({ length: rows }, (_, r) => text.slice((r * columns + c) * length, (r * columns + c + 1) * length)),
            })),
        });
        const source = await FileParquetDataSource.open(write_file(content));
        try {
            const reads = watch_reads();
            expect(cells(source, 0)[255]![4]![0]).toBe(text.slice((255 * columns + 4) * length, (255 * columns + 5) * length));
            const needed = asked_for(content, [0, 1, 2, 3, 4], [[0, 256]])
                .reduce((sum, range) => sum + range.end - range.start, 0);
            expect(total(reads)).toBeLessThanOrEqual(needed * 9 / 8);
        } finally {
            source.close();
        }
    });

    it('finds its reads again however many small ones a window takes', async () => {
        const rows = 2_048;
        let seed = 5;
        const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
        const content = writeParquet({
            variables: [
                ...['a', 'b', 'c'].map((name) => ({
                    name, type: 'double' as const, values: Array.from({ length: rows }, (_, r) => r + random()),
                })),
                { name: 'd', type: 'string' as const, values: Array.from({ length: rows }, (_, r) => `category ${r % 2}`) },
            ],
        }, { rowGroupSize: 4 });
        const source = await FileParquetDataSource.open(write_file(content));
        try {
            const reads = watch_reads();
            expect(cells(source, 0)[255]![3]![0]).toBe('category 1');
            expect(reads.length).toBeGreaterThan(256);
            const needed = asked_for(content, [0, 1, 2, 3], [[0, rows]]).reduce((sum, range) => sum + range.end - range.start, 0);
            expect(total(reads)).toBeLessThanOrEqual(needed * 9 / 8);
        } finally {
            source.close();
        }
    });

    it('looks at the file once before a window and once after it, not around every read', async () => {
        const source = await FileParquetDataSource.open(write_file(bytes ??= table()));
        try {
            watch_reads();
            cells(source, 0);
            expect(io.fstats).toBe(2);
        } finally {
            source.close();
        }
    });

    it('opens in one read when the footer and page index are in its last 64 KiB', async () => {
        const reads = watch_reads();
        const source = await FileParquetDataSource.open(write_file(bytes ??= table()));
        source.close();
        expect(reads.length).toBe(1);
        expect(total(reads)).toBeLessThanOrEqual(64 * 1024);
    });

    it('gives the rows of every kind of file, in order or scattered, as when read from memory', async () => {
        for (const name of fs.readdirSync(FIXTURES).filter((entry) => entry.endsWith('.parquet'))) {
            const file = path.join(FIXTURES, name);
            const source = await FileParquetDataSource.open(file);
            const from_memory = await ParquetDataSource.create(fs.readFileSync(file));
            const count = source.meta().sheets[0].rowCount;
            const scattered = Array.from({ length: Math.ceil(count / 37) }, (_, i) => (i * 101) % count);
            try {
                expect(cells(source, 0, count), name).toEqual(cells(from_memory, 0, count));
                expect(source.read_rows_indexed(0, scattered), name)
                    .toEqual(from_memory.read_rows_indexed(0, scattered));
            } finally {
                source.close();
                from_memory.close();
            }
        }
    });
});

describe('a Parquet file that changes or fails while a window is read', () => {
    /** Write `content` over `file` in place, as another program saving it. */
    function overwrite(file: string, content: Uint8Array): void {
        const fd = fs.openSync(file, 'r+');
        try {
            fs.writeSync(fd, content, 0, content.length, 0);
            fs.ftruncateSync(fd, content.length);
        } finally {
            fs.closeSync(fd);
        }
        const later = new Date(Date.now() + 5_000);
        fs.utimesSync(file, later, later);
    }

    it('gives out nothing of a window whose file changed between its reads', async () => {
        const content = bytes ??= table();
        const file = write_file(content);
        const source = await FileParquetDataSource.open(file);
        try {
            const changed = table(1_000_000);
            // Rows of two row groups, which take a read each at least.
            let reads = 0;
            io.before_read = () => {
                if (++reads === 2) overwrite(file, changed);
            };
            expect(() => source.read_rows(0, 19_900, 256)).toThrow(SourceFileChangedError);
            expect(reads).toBeGreaterThanOrEqual(2);
            expect(() => source.read_rows(0, 19_900, 256)).toThrow(SourceFileChangedError);
        } finally {
            source.close();
        }
    });

    it('gives out nothing kept of the file once it changed', async () => {
        const file = write_file(bytes ??= table());
        const source = await FileParquetDataSource.open(file);
        try {
            cells(source, 0);
            overwrite(file, table(1_000_000));
            const reads = watch_reads();
            // Rows whose pages are kept, but were not decoded before.
            expect(() => source.read_rows(0, 10_240, 256)).toThrow(SourceFileChangedError);
            expect(reads).toEqual([]);
        } finally {
            source.close();
        }
    });

    it('keeps reading the file it opened when another takes its name', async () => {
        const content = bytes ??= table();
        const file = write_file(content);
        const from_memory = await ParquetDataSource.create(content);
        const source = await FileParquetDataSource.open(file);
        try {
            const other = `${file}.new`;
            fs.writeFileSync(other, table(1_000_000));
            // Renamed over while the window is read. Unlinking the open file
            // moves its change time, so it is loaded again rather than read on.
            io.before_read = () => {
                io.before_read = undefined;
                fs.renameSync(other, file);
            };
            let rows: unknown;
            try {
                rows = cells(source, 0);
            } catch (error) {
                expect(error).toBeInstanceOf(SourceFileChangedError);
                return;
            }
            expect(rows).toEqual(cells(from_memory, 0));
        } finally {
            source.close();
            from_memory.close();
        }
    });

    it('fails the window, and not the next one, when the drive fails for a moment', async () => {
        const content = bytes ??= table();
        const from_memory = await ParquetDataSource.create(content);
        const source = await FileParquetDataSource.open(write_file(content));
        try {
            io.before_read = () => {
                throw Object.assign(new Error('ETIMEDOUT: connection timed out, read'), { code: 'ETIMEDOUT' });
            };
            expect(() => source.read_rows(0, 0, 256)).toThrow('Could not read Parquet file');
            io.before_read = undefined;
            expect(cells(source, 0)).toEqual(cells(from_memory, 0));
        } finally {
            source.close();
            from_memory.close();
        }
    });

    it('still shows rows next to bytes the drive cannot read', async () => {
        const content = bytes ??= table();
        const file = write_file(content);
        const from_memory = await ParquetDataSource.create(content);
        const all = Array.from({ length: COLUMNS }, (_, c) => c);
        const needed = asked_for(content, all, [[0, 2048]]);
        const source = await FileParquetDataSource.open(file);
        try {
            // Every read of more than one needed range fails.
            io.before_read = (offset, length) => {
                if (needed.some(({ start, end }) => start === offset && end === offset + length)) return;
                throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
            };
            expect(cells(source, 0)).toEqual(cells(from_memory, 0));
        } finally {
            source.close();
            from_memory.close();
        }
    });
});

describe('ParquetFileReads', () => {
    /** Reads of a file of `size` bytes that says nothing of where its pages are. */
    function without_index(size: number): { reads: ParquetFileReads; close: () => void } {
        const file = write_file(new Uint8Array(0));
        fs.truncateSync(file, size);
        const fd = fs.openSync(file, 'r');
        const reads = new ParquetFileReads(fd, size);
        reads.expect([]);
        return { reads, close: () => fs.closeSync(fd) };
    }

    it('keeps a bounded part of the file, and none once closed', () => {
        const { reads, close } = without_index(64 * 1024 * 1024);
        const held = () => (reads as unknown as { buffer?: Buffer }).buffer?.length ?? 0;
        try {
            const page = new Uint8Array(1024 * 1024);
            for (let at = 0; at < reads.size; at += page.length) reads.read(page, at);
            expect(held()).toBe(PARQUET_HELD_BYTES);
            const watched = watch_reads();
            reads.read(page, reads.size - page.length);
            expect(watched).toEqual([]);
            // One larger than a read may be goes straight to the reader.
            reads.read(new Uint8Array(PARQUET_READ_BYTES + 1), 0);
            reads.read(page, reads.size - page.length);
            expect(watched).toEqual([{ offset: 0, length: PARQUET_READ_BYTES + 1 }]);
            reads.close();
            expect(held()).toBe(0);
        } finally {
            close();
        }
    });

    describe('planning reads of pages used at different times', () => {
        const [kb, mb] = [1024, 1024 * 1024];
        interface Column {
            readonly page: number;
            readonly pages: number;
        }
        /** One row group of these columns, of whose rows `runs` even ones are read: what is read of the file for it. */
        function read_runs(columns: readonly Column[], runs: number) {
            let at = 4;
            const ranges = columns.map(({ page, pages }) => {
                const start = at;
                at += page * pages;
                return Array.from({ length: Math.min(runs, pages) }, (_, i) => {
                    const step = Math.ceil((i * runs) / Math.min(runs, pages));
                    const first = start + page * Math.floor((step * pages) / runs);
                    return { start: first, end: first + page, step };
                });
            });
            const reads = new ParquetFileReads(-1, at + 64);
            const read_file = vi.fn((_into: Uint8Array, _offset: number) => {});
            Object.assign(reads, { read_file, map: { ranges: (column: number) => ranges[column] } });
            reads.expect([{ columns: columns.map((_, column) => column), rows: [[0, 1]] }]);
            for (let step = 0; step < runs; step++) {
                for (const pages of ranges) {
                    for (const page of pages) {
                        // Only its length is read: the bytes are not looked at.
                        if (page.step === step) reads.read(new Uint8Array(page.end - page.start), page.start);
                    }
                }
            }
            const sum = (lengths: number[]) => lengths.reduce((a, b) => a + b, 0);
            return {
                bytes: sum(read_file.mock.calls.map(([into]) => into.length)) / sum(ranges.flat().map(({ start, end }) => end - start)),
                trips: read_file.mock.calls.length / ranges.flat().length,
            };
        }
        const of = (count: number, column: Column) => Array.from({ length: count }, () => column);

        it('does not read a page so early that it is gone when it is used', () => {
            // The second pages of the first four are used after 24 MB of the others.
            expect(read_runs([...of(4, { page: 450 * kb, pages: 2 }), ...of(4, { page: 770 * kb, pages: 16 })], 16).bytes).toBe(1);
            // A small page beside a large one, which leaves no room for the page after them.
            const uneven = [[1500, 2], [300, 3], [6400, 2]].map(([page, pages]) => ({ page: page * kb, pages }));
            expect(read_runs(uneven, 1).bytes).toBe(1);
            // A column's last page lies next to the first of the column after it.
            expect(read_runs(of(8, { page: mb, pages: 4 }), 4).bytes).toBe(1);
        });

        it('expects the pages of one call of the reader after those of the call before it', () => {
            // Pages of 1 MB, one column after another in the file, each read to its end before the next.
            const columns = [0, 4, 8].map((first) => [0, 1, 2, 3].map((page) => (
                { start: (first + page) * mb, end: (first + page + 1) * mb, step: page })));
            const reads = new ParquetFileReads(-1, 12 * mb + 64);
            const read_file = vi.fn((_into: Uint8Array, _offset: number) => {});
            Object.assign(reads, { read_file, map: { ranges: (column: number) => columns[column] } });
            reads.expect(columns.map((_, column) => ({ columns: [column], rows: [[0, 1]] })));
            for (const { start, end } of columns.flat()) reads.read(new Uint8Array(end - start), start);
            expect(read_file.mock.calls.map(([into, offset]) => [offset / mb, into.length / mb])).toEqual([[0, 3], [3, 3], [6, 3], [9, 3]]);
        });

        it('counts the pages it has, which can be gone before they are used', () => {
            const [first, second, third, fourth] = [500, 7200, 5250, 5250].map((length, index, all) => {
                const start = kb * all.slice(0, index).reduce((sum, before) => sum + before, 0);
                return { start, end: start + kb * length };
            });
            const reads = new ParquetFileReads(-1, fourth.end + 64);
            const read_file = vi.fn((_into: Uint8Array, _offset: number) => {});
            const use = (pages: readonly { start: number; end: number }[]) => {
                Object.assign(reads, { read_file, map: { ranges: () => pages.map((page, step) => ({ ...page, step })) } });
                reads.expect([{ columns: [0], rows: [[0, 1]] }]);
                for (const { start, end } of pages) reads.read(new Uint8Array(end - start), start);
            };
            use([third, fourth]);
            read_file.mockClear();
            // The first two are neighbours, but reading both at once drops the two between them.
            use([first, third, fourth, second]);
            expect(read_file.mock.calls.map(([into, offset]) => [offset, offset + into.length])).toEqual(
                [first, second].map(({ start, end }) => [start, end]),
            );
        });

        it('reads pages that lie together and are used one after another in one trip', () => {
            // Small columns between large ones.
            const mixed = [...of(8, { page: 20 * kb, pages: 1 }), { page: 2 * mb, pages: 12 }];
            expect(read_runs([...mixed, ...mixed], 12)).toEqual({ bytes: 1, trips: 24 / 40 });
            // Everything a screen needs.
            expect(read_runs(of(8, { page: 700 * kb, pages: 1 }), 1)).toEqual({ bytes: 1, trips: 1 / 8 });
        });
    });

    it('gives the bytes of the file for any mix of reads, planned or not', () => {
        const content = new Uint8Array(5_000_000).map((_, i) => (i * 2_654_435_761) >>> 24);
        const file = write_file(content);
        const fd = fs.openSync(file, 'r');
        try {
            const reads = new ParquetFileReads(fd, content.length);
            let seed = 3;
            const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
            for (let i = 0; i < 2_000; i++) {
                const offset = random(content.length);
                const into = new Uint8Array(Math.min(random(i % 50 === 0 ? 3_000_000 : 90_000), content.length - offset));
                reads.read(into, offset);
                if (Buffer.compare(into, content.subarray(offset, offset + into.length)) !== 0) {
                    throw new Error(`other bytes at ${offset}, ${into.length} long`);
                }
            }
        } finally {
            fs.closeSync(fd);
        }
    });

    it('never reads more than was asked for in a file without a page index, in fewer reads', () => {
        const { reads, close } = without_index(8 * 1024 * 1024);
        try {
            const watched = watch_reads();
            let asked = 0;
            let asks = 0;
            // As the reader walks a column chunk: 64 KiB at each page's
            // header, on to the next, then the last page's body.
            for (const page_bytes of [20_000, 35_000, 80_000, 140_000]) {
                for (let page = 0; page < 12; page++) {
                    for (const [offset, length] of [[page * page_bytes, 65_536], [page * page_bytes + 20, page_bytes - 20]]) {
                        reads.read(new Uint8Array(length), offset);
                        asked += length;
                        asks += 1;
                        expect(total(watched)).toBeLessThanOrEqual(asked);
                    }
                }
            }
            expect(watched.length).toBeLessThan(asks / 4);
        } finally {
            close();
        }
    });

    it('refuses bytes past the end of the file', () => {
        const { reads, close } = without_index(100);
        try {
            expect(() => reads.read(new Uint8Array(10), 95)).toThrow('unexpected end of file');
            expect(() => reads.read(new Uint8Array(10), -1)).toThrow('unexpected end of file');
        } finally {
            close();
        }
    });
});

describe('ParquetPageMap', () => {
    /** In Thrift's compact protocol, a number and a signed one. */
    const varint = (value: number): number[] => value < 128 ? [value] : [(value % 128) | 128, ...varint(Math.floor(value / 128))];
    const int = (value: number) => varint(value * 2);
    /** The footer of a file of one row group, with a column for each `index`. */
    const footer_of = (rows: number, indexes: readonly { start: number; bytes: number }[]) => Uint8Array.from([
        // The schema: a root with a child for each column.
        0x29, (indexes.length + 1) << 4 | 0x0c, 0x55, ...int(indexes.length), 0, ...indexes.map(() => 0),
        0x29, 0x1c, 0x19, indexes.length << 4 | 0x0c,
        ...indexes.flatMap(({ start, bytes }) => [0x46, ...int(start), 0x15, ...int(bytes), 0]),
        0x26, ...int(rows), 0, 0,
    ]);

    it('reads the index of a column once, though columns read together have many pages', () => {
        // Pages of 20 bytes and 32 rows, listed for each of two columns.
        const count = 50_000;
        const one = [0x19, 0xfc, ...varint(count), ...Array.from({ length: count }, (_, page) =>
            [0x16, ...int(100 + page * 20), 0x15, ...int(20), 0x16, ...int(page * 32), 0]).flat(), 0];
        const index = Uint8Array.from([...one, ...one]);
        const subarray = vi.spyOn(index, 'subarray');
        const map = ParquetPageMap.read(
            footer_of(count * 32, [{ start: 4, bytes: one.length }, { start: 4 + one.length, bytes: one.length }]),
            (range) => {
                expect(range).toEqual({ start: 4, end: 4 + index.length });
                return index;
            },
        )!;
        for (const row of [0, 700_000, 1_599_999]) {
            for (const column of [0, 1]) {
                const start = 100 + Math.floor(row / 32) * 20;
                expect(map.ranges(column, [[row, 1]])).toMatchObject([{ start, end: start + 20 }]);
            }
        }
        expect(subarray).toHaveBeenCalledTimes(2);
    });

    it('has none of a damaged file whose columns name the same bytes as their index', () => {
        const read = vi.fn((range: { start: number; end: number }) => new Uint8Array(range.end - range.start));
        expect(ParquetPageMap.read(footer_of(10, [{ start: 4, bytes: 50 }, { start: 54, bytes: 50 }]), read)).toBeDefined();
        expect(read).toHaveBeenCalledOnce();
        expect(ParquetPageMap.read(footer_of(10, [{ start: 4, bytes: 50 }, { start: 5, bytes: 50 }]), read)).toBeUndefined();
        expect(read).toHaveBeenCalledOnce();
    });

    it('names the bytes the reader asks for, in every file with a page index', () => {
        let columns = 0;
        let pages_in_order = 0;
        for (const name of fs.readdirSync(FIXTURES).filter((entry) => entry.endsWith('.parquet'))) {
            const content = fs.readFileSync(path.join(FIXTURES, name));
            const map = page_map(content);
            if (map === undefined) continue;
            const reader = new ParquetReader((into, offset) => {
                into.set(content.subarray(offset, offset + into.length));
            }, content.length, parquet_reader_options());
            const { nobs: count, rowGroups } = reader.info;
            // Some writers index only the column chunks of many pages.
            const indexed = reader.variables.flatMap((variable, i) => variable.columnKind !== null
                && rowGroups.every(({ firstRow }) => map.ranges(i, [[firstRow, 1]]).length > 0) ? [i] : []);
            const dictionaries = new Set(indexed.flatMap((column) => rowGroups.flatMap(({ firstRow, rows }, group) => (
                reader.variables[column].chunks[group]?.dictionaryPageBytes ? [map.ranges(column, [[firstRow, rows]])[0].start] : []))));
            reader.close();
            columns += indexed.length;
            for (const rows of [
                [[0, count]], [[0, 1]], [[count - 1, 1]], [[1, 1], [Math.floor(count / 2), 3]],
            ] satisfies RowRange[][]) {
                for (const column of indexed) {
                    const planned = map.ranges(column, rows);
                    const asked = asked_for(content, [column], rows);
                    // All of it asked for; what it may leave out of a row group is a
                    // dictionary not every page needs.
                    expect(asked, `${name} ${column}`).toEqual(expect.arrayContaining(planned.map(({ start, end }) => ({ start, end }))));
                    expect(asked.length - planned.length, `${name} ${column}`).toBeLessThanOrEqual(rowGroups.length);
                }
            }
            // And in the order of their steps, for ranges that end pages after they start too.
            const third = Math.floor(count / 3);
            for (const rows of [
                [[0, count]], [[1, count - 1]], [[1, third], [2 * third, third]], [[0, 2], [5, third], [2 * third, 1]],
            ] satisfies RowRange[][]) {
                const planned = indexed.flatMap((column, i) => map.ranges(column, rows).map((page) => ({ ...page, i })))
                    .sort((a, b) => a.step - b.step || a.i - b.i || a.start - b.start).map(({ start }) => start);
                // Dictionaries are read next to the first page that uses them, before or after it.
                const pages = new Set(indexed.flatMap((column) => map.ranges(column, [[0, count]])
                    .filter(({ start }) => !dictionaries.has(start)).map(({ start }) => start)));
                const asked = asked_for(content, indexed, rows).map(({ start }) => start).filter((start) => pages.has(start));
                expect(planned.filter((start) => pages.has(start)), `${name} ${JSON.stringify(rows)}`).toEqual(asked);
                pages_in_order += asked.length;
            }
        }
        expect(columns).toBeGreaterThan(100);
        expect(pages_in_order).toBeGreaterThan(1_000);
    });

    it('gives no ranges, and does not hang, for a damaged footer or page index', () => {
        const content = Buffer.from(fs.readFileSync(path.join(FIXTURES, 'polars_default.parquet')));
        const footer = content.readUInt32LE(content.length - 8);
        const start = content.length - 8 - footer;
        for (let i = 0; i < footer; i += 7) {
            for (const value of [0, 0x7f, 0xff]) {
                const damaged = Buffer.from(content);
                damaged[start + i] = value;
                const ranges = page_map(damaged)?.ranges(0, [[0, 100]]) ?? [];
                for (const range of ranges) {
                    expect(range.start).toBeGreaterThanOrEqual(0);
                    expect(range.end).toBeGreaterThan(range.start);
                }
            }
        }
        expect(ParquetPageMap.read(content.subarray(start, start + 40), () => undefined)).toBeUndefined();
    });

    it('gives up on a footer with a number too long to be one', () => {
        const content = fs.readFileSync(path.join(FIXTURES, 'polars_default.parquet'));
        const footer = content.subarray(content.length - 8 - content.readUInt32LE(content.length - 8), content.length - 8);
        // An unknown binary field, which is skipped, whose length never ends: pqparser reads such a file.
        const length = [...new Array<number>(160).fill(0x80), 0];
        const damaged = Buffer.concat([footer.subarray(0, -1), Buffer.from([0x08, 0xc8, 0x01, ...length, 0])]);
        expect(ParquetPageMap.read(damaged, () => new Uint8Array(1024))).toBeUndefined();
    });
});
