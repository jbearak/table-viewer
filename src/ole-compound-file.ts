/**
 * A bounded reader for one stream of an OLE Compound File ([MS-CFB]).
 *
 * An .xls workbook needs only its root-level `Workbook` (or `Book`) stream.
 * The general-purpose `cfb` package reads every stream and builds every path
 * up front, and several of its loops trust the file: a FAT cycle that starts
 * mid-chain never ends, a chain read once per entry that starts inside it is
 * copied once per such entry, and the directory path builder is quadratic in
 * tree depth. A few kilobytes are enough to exhaust the heap. This reader
 * walks each chain at most once, with a visited set, and stops a stream's
 * chain as soon as it holds the stream's declared size, so its work is linear
 * in the file size.
 *
 * The result matches `CFB.find(CFB.read(buf), '/Workbook').content` for
 * well-formed files; malformed structure that `cfb` would loop on is refused.
 */

const SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENDOFCHAIN = -2;
const FREESECT = -1;
const MINI_SECTOR_BYTES = 64;
const MINI_STREAM_CUTOFF = 4096;
const DIRECTORY_ENTRY_BYTES = 128;
const HEADER_DIFAT_ENTRIES = 109;
const ENTRY_STREAM = 2;
const ENTRY_ROOT = 5;
const NO_STREAM = -1;

export class InvalidCompoundFileError extends Error {
    constructor(detail: string) {
        super(`Not a valid .xls file (${detail})`);
        this.name = 'InvalidCompoundFileError';
    }
}

interface DirectoryEntry {
    name: string;
    type: number;
    left: number;
    right: number;
    child: number;
    start: number;
    size: number;
}

class CompoundFile {
    private readonly sector_bytes: number;
    private readonly sector_count: number;
    private readonly fat_sectors: number[] = [];

    constructor(private readonly buf: Buffer) {
        if (buf.length < 512 || !buf.subarray(0, SIGNATURE.length).equals(SIGNATURE)) {
            throw new InvalidCompoundFileError('signature');
        }
        const major = buf.readUInt16LE(26);
        const sector_shift = buf.readUInt16LE(30);
        if (!((major === 3 && sector_shift === 9) || (major === 4 && sector_shift === 12))) {
            throw new InvalidCompoundFileError('version');
        }
        if (buf.readUInt16LE(32) !== 6 || buf.readUInt32LE(56) !== MINI_STREAM_CUTOFF) {
            throw new InvalidCompoundFileError('header');
        }
        this.sector_bytes = 1 << sector_shift;
        this.sector_count = Math.max(0, Math.ceil(buf.length / this.sector_bytes) - 1);
        this.read_fat_locations();
    }

    private header_int(offset: number): number {
        return this.buf.readInt32LE(offset);
    }

    private sector_exists(sector: number): boolean {
        return Number.isInteger(sector) && sector >= 0 && sector < this.sector_count;
    }

    private sector(sector: number): Buffer {
        const start = (sector + 1) * this.sector_bytes;
        return this.buf.subarray(start, Math.min(start + this.sector_bytes, this.buf.length));
    }

    /** A little-endian int32 that reads missing tail bytes as zero, like cfb. */
    private sector_int(sector: number, offset: number): number {
        const bytes = this.sector(sector);
        if (offset + 4 <= bytes.length) return bytes.readInt32LE(offset);
        let value = 0;
        for (let i = 0; i < 4; i++) value |= (bytes[offset + i] ?? 0) << (8 * i);
        return value;
    }

    /** The header's 109 DIFAT slots, then the DIFAT sector chain. */
    private read_fat_locations(): void {
        // Only the FAT sectors that cover the file's sectors are ever looked
        // up, so no more are kept, however many the DIFAT lists.
        const needed = Math.ceil(this.sector_count / (this.sector_bytes / 4));
        for (let i = 0; i < HEADER_DIFAT_ENTRIES && this.fat_sectors.length < needed; i++) {
            const location = this.header_int(76 + i * 4);
            if (location < 0) break;
            this.fat_sectors.push(location);
        }
        let next = this.header_int(68);
        let remaining = this.header_int(72);
        const entries_per_sector = this.sector_bytes / 4 - 1;
        const visited = new Set<number>();
        while (next !== FREESECT && this.fat_sectors.length < needed) {
            if (next === ENDOFCHAIN) {
                if (remaining !== 0) throw new InvalidCompoundFileError('DIFAT chain shorter than declared');
                return;
            }
            if (!this.sector_exists(next)) return;
            if (visited.has(next)) throw new InvalidCompoundFileError('DIFAT cycle');
            visited.add(next);
            for (let i = 0; i < entries_per_sector && this.fat_sectors.length < needed; i++) {
                const location = this.sector_int(next, i * 4);
                if (location === ENDOFCHAIN) break;
                this.fat_sectors.push(location);
            }
            if (remaining < 1) return;
            remaining--;
            next = this.sector_int(next, this.sector_bytes - 4);
        }
    }

    /** The FAT successor of `sector`, or undefined when the FAT does not cover it. */
    private next_sector(sector: number): number | undefined {
        const fat_sector = this.fat_sectors[Math.floor(sector * 4 / this.sector_bytes)];
        if (fat_sector === undefined || !this.sector_exists(fat_sector)) return undefined;
        return this.sector_int(fat_sector, (sector * 4) & (this.sector_bytes - 1));
    }

    /**
     * The bytes of the sector chain at `start`, each sector at most once.
     * Stops at the end of the chain, a sector outside the file, a revisited
     * sector, or once `limit` bytes are held.
     */
    chain(start: number, limit = Number.POSITIVE_INFINITY): Buffer {
        const parts: Buffer[] = [];
        const visited = new Set<number>();
        let held = 0;
        for (let sector: number | undefined = start;
            sector !== undefined && this.sector_exists(sector) && !visited.has(sector) && held < limit;
            sector = this.next_sector(sector)) {
            visited.add(sector);
            const bytes = this.sector(sector);
            parts.push(bytes);
            held += bytes.length;
        }
        return Buffer.concat(parts);
    }

    directory(): DirectoryEntry[] {
        const bytes = this.chain(this.header_int(48));
        const entries: DirectoryEntry[] = [];
        for (let offset = 0; offset + DIRECTORY_ENTRY_BYTES <= bytes.length; offset += DIRECTORY_ENTRY_BYTES) {
            const name_bytes = Math.min(Math.max(bytes.readUInt16LE(offset + 64), 0), 64);
            let start = bytes.readInt32LE(offset + 116);
            let size = bytes.readInt32LE(offset + 120);
            let type = bytes[offset + 66];
            if (size < 0 && start < 0) {
                size = 0;
                type = 0;
                start = ENDOFCHAIN;
            }
            entries.push({
                name: bytes.toString('utf16le', offset, offset + (name_bytes & ~1)).replace(/\u0000/g, ''),
                type,
                left: bytes.readInt32LE(offset + 68),
                right: bytes.readInt32LE(offset + 72),
                child: bytes.readInt32LE(offset + 76),
                start,
                size,
            });
        }
        return entries;
    }

    /** Stream content, from the FAT or, below the cutoff, from the mini stream. */
    stream(entry: DirectoryEntry, root: DirectoryEntry): Buffer {
        if (entry.size >= MINI_STREAM_CUTOFF) {
            return this.chain(entry.start, entry.size).subarray(0, entry.size);
        }
        const size = Math.max(entry.size, 0);
        if (root.start === ENDOFCHAIN || entry.start === ENDOFCHAIN || size === 0) return Buffer.alloc(0);
        const mini_stream = this.chain(root.start);
        const mini_fat = this.chain(this.header_int(60));
        if (mini_fat.length === 0) return Buffer.alloc(0);
        const parts: Buffer[] = [];
        const visited = new Set<number>();
        let held = 0;
        for (let mini = entry.start; mini >= 0 && held < size && !visited.has(mini);) {
            visited.add(mini);
            const bytes = mini_stream.subarray(mini * MINI_SECTOR_BYTES, (mini + 1) * MINI_SECTOR_BYTES);
            parts.push(bytes);
            held += MINI_SECTOR_BYTES;
            if (mini * 4 + 4 > mini_fat.length) break;
            mini = mini_fat.readInt32LE(mini * 4);
        }
        return Buffer.concat(parts).subarray(0, size);
    }
}

/**
 * Index of the root storage's child named `name` (ASCII case-insensitive),
 * walking the child's sibling tree once. The lowest directory index wins, as
 * in `CFB.find`.
 */
function find_root_child(entries: DirectoryEntry[], name: string): number | undefined {
    const wanted = name.toUpperCase();
    const visited = new Set<number>();
    const pending = [entries[0].child];
    let found: number | undefined;
    while (pending.length > 0) {
        const index = pending.pop()!;
        if (index === NO_STREAM || index < 0 || index >= entries.length || visited.has(index)) continue;
        visited.add(index);
        const entry = entries[index];
        if (entry.name.toUpperCase() === wanted && (found === undefined || index < found)) found = index;
        pending.push(entry.left, entry.right);
    }
    return found;
}

/**
 * Content of the root-level stream with the first of `names` present, or
 * undefined when none is. Throws InvalidCompoundFileError on a malformed header.
 */
export function read_compound_file_stream(buf: Buffer, names: readonly string[]): Buffer | undefined {
    const file = new CompoundFile(buf);
    const entries = file.directory();
    const root = entries[0];
    if (!root || root.type !== ENTRY_ROOT) throw new InvalidCompoundFileError('root entry');
    for (const name of names) {
        const index = find_root_child(entries, name);
        if (index === undefined) continue;
        const entry = entries[index];
        return entry.type === ENTRY_STREAM ? file.stream(entry, root) : undefined;
    }
    return undefined;
}
