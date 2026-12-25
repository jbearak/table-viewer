import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';

const FILE_DIGEST_CHUNK_BYTES = 4 * 1024 * 1024;
/** Read at a time while a window shows the file, so a page it asks for waits for one at most. */
const BACKGROUND_CHUNK_BYTES = 1024 * 1024;
/** How long a drive's tables have read nothing before a digest reads on. */
const QUIET_MS = 250;
/** How long a digest waits for the first rows to be read, which a hidden window may never ask for. */
const FIRST_ROWS_MS = 5_000;

const fstat = promisify(fs.fstat);

/** What the open sources of one drive share, so that digests give way to rows. */
interface Drive {
    /** When one of them last read, or looked at, its file. */
    last_read: number;
    /** The digest being read, and those waiting for it: one at a time. */
    digests: Promise<void>;
}
const drives = new Map<number, Drive>();

function drive_of(device: number): Drive {
    let drive = drives.get(device);
    if (drive === undefined) drives.set(device, drive = { last_read: 0, digests: Promise.resolve() });
    return drive;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A file-backed source, with what was observed of its file when it opened. */
export interface ObservedFileSource<S> {
    readonly source: S;
    /** sha256 of the bytes read through the source's descriptor; empty when not asked for. */
    readonly digest: string;
    readonly size: number;
    readonly mtime: number;
}

function abort_error(format: string): Error {
    const error = new Error(`${format} source open was cancelled.`);
    error.name = 'AbortError';
    return error;
}

/**
 * The bytes behind a source's descriptor changed after it opened: written in
 * place. What the source decoded at open (a footer, a header) no longer
 * describes them, so nothing more is read; the file is loaded again instead.
 */
export class SourceFileChangedError extends Error {
    constructor(format: string) {
        super(`The ${format} file changed on disk after it was opened.`);
        this.name = 'SourceFileChangedError';
    }
}

/**
 * Possibly not the same bytes, as far as the file system can say: anything
 * but the same file, size, modification time and change time. The change
 * time moves on every write, even one that keeps the size and sets the
 * modification time back (setting it moves the change time); it also moves
 * when only metadata does (permissions, or the path replaced by another file,
 * which unlinks this one). Those cost a silent reload of the same bytes, where
 * reading on could mix two versions of the file. A write within one tick of a
 * coarse file-system clock (whole seconds on some volumes) is not seen.
 */
function same_revision(left: fs.Stats, right: fs.Stats): boolean {
    return same_descriptor(left, right) && left.ctimeMs === right.ctimeMs;
}

/** Whether `error`, or an error it was raised for, is a {@link SourceFileChangedError}. */
export function is_source_file_changed(error: unknown): boolean {
    for (let e = error; e instanceof Error; e = e.cause) {
        if (e instanceof SourceFileChangedError) return true;
    }
    return false;
}

/** The same file, size and modification time: what the open-time observation compares. */
function same_descriptor(left: fs.Stats, right: fs.Stats): boolean {
    return left.dev === right.dev
        && left.ino === right.ino
        && left.size === right.size
        && left.mtimeMs === right.mtimeMs;
}

/**
 * The descriptor a file-backed source reads through. The source hashes the
 * bytes behind this descriptor, not the path, so what the view shows is what
 * was hashed; `physical_content_matches` checks the descriptor against the
 * path again.
 */
export class SourceFile {
    private fd: number | null;
    private _changed = false;
    private readonly drive: Drive;
    /** When the file was last looked at, which every read of it does. */
    private last_read = performance.now();
    /** Calls of `read_digest` still using the descriptor, which `close` leaves open for them. */
    private digest_reads = 0;

    /**
     * @param opened The descriptor's file before anything was read through
     *   it: every later read is checked against it.
     */
    constructor(
        fd: number,
        private readonly file_path: string,
        private readonly format: string,
        private readonly opened: fs.Stats,
    ) {
        this.fd = fd;
        this.drive = drive_of(opened.dev);
        this.drive.last_read = this.last_read;
    }

    /**
     * Whether a check already found the file changed: from then on nothing
     * is read through it. Does not look at the file; see `check_changed`.
     */
    get changed(): boolean {
        return this._changed;
    }

    /**
     * Whether the file changed, looking at it now (one fstat), latched as
     * `assert_unchanged` latches. For an answer that reads nothing (a kept
     * window, histogram or analysis), which no read's own check would catch.
     * A closed descriptor reports only the latch. A file that cannot be
     * looked at (its volume gone) counts as changed: it is loaded again.
     */
    check_changed(): boolean {
        this.drive.last_read = this.last_read = performance.now();
        if (this._changed || this.fd === null) return this._changed;
        let current: fs.Stats | undefined;
        try {
            current = fs.fstatSync(this.fd);
        } catch {
            current = undefined;
        }
        if (current === undefined || !same_revision(this.opened, current)) this._changed = true;
        return this._changed;
    }

    /**
     * Throw a {@link SourceFileChangedError} if the descriptor's bytes may no
     * longer be the ones it opened over, and from then on. A read checks
     * after it returns: a write before or during it has (see `same_revision`)
     * moved the file's change time by then, and one after it did not touch
     * what it read. A file that cannot be looked at counts as changed, as
     * in `check_changed`.
     */
    assert_unchanged(): void {
        if (!this._changed && this.fd === null) throw new Error(`${this.format} source is closed`);
        if (this.check_changed()) throw new SourceFileChangedError(this.format);
    }

    get descriptor(): number {
        if (this.fd === null) throw new Error(`${this.format} source is closed`);
        return this.fd;
    }

    close(): void {
        if (this.fd === null) return;
        const fd = this.fd;
        this.fd = null;
        if (this.digest_reads === 0) fs.closeSync(fd);
    }

    async physical_content_matches(
        expected_digest: string,
        is_cancelled: () => boolean,
    ): Promise<boolean> {
        const fd = this.descriptor;
        const before = fs.fstatSync(fd);
        const digest = await this.digest(fd, before.size, is_cancelled);
        const after = fs.fstatSync(fd);
        const path_stat = fs.statSync(this.file_path);
        return digest === expected_digest
            && same_descriptor(before, after)
            && same_descriptor(after, path_stat);
    }

    /** The descriptor's size, mtime and (when asked) digest, checked against the path. */
    async observe(
        include_digest: boolean,
        is_cancelled: () => boolean,
    ): Promise<{ digest: string; size: number; mtime: number }> {
        const fd = this.descriptor;
        const before = fs.fstatSync(fd);
        const digest = include_digest ? await this.digest(fd, before.size, is_cancelled) : '';
        const after = include_digest ? fs.fstatSync(fd) : before;
        const path_stat = fs.statSync(this.file_path);
        if (!same_descriptor(before, after) || !same_descriptor(after, path_stat)) {
            throw new Error('The file changed while it was being opened.');
        }
        return { digest, size: after.size, mtime: after.mtime.getTime() };
    }

    /**
     * The file's digest, read while a window already shows the file: once the
     * first rows were read, a chunk at a time whenever nothing else reads
     * from the drive, and after any other file's on it. Never blocks the
     * thread, on a drive that stops answering either. Throws a
     * {@link SourceFileChangedError} when the file is not the one opened any
     * more, or its path names another.
     */
    async read_digest(is_cancelled: () => boolean): Promise<string> {
        const fd = this.descriptor;
        const asked_at = performance.now();
        const stopped = () => is_cancelled() || this.fd === null;
        const turn = this.drive.digests;
        let end_turn!: () => void;
        this.drive.digests = new Promise((resolve) => { end_turn = resolve; });
        this.digest_reads += 1;
        try {
            await turn;
            const digest = await this.digest(fd, this.opened.size, stopped, BACKGROUND_CHUNK_BYTES, async () => {
                await this.quiet(asked_at, stopped);
                // A read of a row found it changed: this digest says nothing.
                if (this._changed) throw new SourceFileChangedError(this.format);
            });
            const [current, at_path] = await Promise.all([fstat(fd), fs.promises.stat(this.file_path)]);
            if (stopped()) throw abort_error(this.format);
            if (!same_revision(this.opened, current) || !same_descriptor(current, at_path)) {
                this._changed = true;
                throw new SourceFileChangedError(this.format);
            }
            return digest;
        } finally {
            this.digest_reads -= 1;
            if (this.fd === null && this.digest_reads === 0) fs.closeSync(fd);
            end_turn();
        }
    }

    /** Resolves once rows were read since `asked_at`, and the drive's tables have read nothing for `QUIET_MS`. */
    private async quiet(asked_at: number, stopped: () => boolean): Promise<void> {
        while (!stopped()) {
            const rows_by = this.last_read > asked_at ? 0 : asked_at + FIRST_ROWS_MS;
            const wait = Math.max(rows_by, this.drive.last_read + QUIET_MS) - performance.now();
            if (wait <= 0) return;
            // No longer than `QUIET_MS`, to see the first rows when they are read.
            await delay(Math.min(wait, QUIET_MS));
        }
    }

    private async digest(
        fd: number,
        size: number,
        is_cancelled: () => boolean,
        chunk_bytes = FILE_DIGEST_CHUNK_BYTES,
        before_chunk?: () => Promise<void>,
    ): Promise<string> {
        const digest = createHash('sha256');
        const chunk = Buffer.allocUnsafe(Math.min(chunk_bytes, Math.max(1, size)));
        let position = 0;
        while (position < size) {
            await before_chunk?.();
            if (is_cancelled()) throw abort_error(this.format);
            const length = Math.min(chunk.byteLength, size - position);
            const bytes_read = await new Promise<number>((resolve, reject) => {
                fs.read(fd, chunk, 0, length, position, (error, read) => {
                    if (error) reject(error);
                    else resolve(read);
                });
            });
            if (bytes_read === 0) {
                throw new Error(`Unexpected EOF while hashing ${this.format} file`);
            }
            digest.update(chunk.subarray(0, bytes_read));
            position += bytes_read;
        }
        if (is_cancelled()) throw abort_error(this.format);
        return digest.digest('hex');
    }
}

/**
 * Open `file_path`, build a source over its descriptor with `build` (which
 * takes ownership of the `SourceFile` once it returns), and observe the file.
 * Any failure closes what was opened and is reported as "Could not open
 * <format> file", except cancellation, which stays an AbortError.
 */
export async function open_file_source<S extends { close(): void }>(
    file_path: string,
    format: string,
    include_digest: boolean,
    is_cancelled: () => boolean,
    build: (file: SourceFile) => S,
): Promise<ObservedFileSource<S>> {
    let file: SourceFile | undefined;
    let source: S | undefined;
    try {
        if (is_cancelled()) throw abort_error(format);
        // Non-blocking, so a FIFO with no writer cannot hang the host thread
        // in open(2); anything but a regular file is then refused. The flag
        // does nothing to reads of a regular file.
        const fd = fs.openSync(file_path, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
        let opened: fs.Stats;
        try {
            opened = fs.fstatSync(fd);
        } catch (error) {
            fs.closeSync(fd);
            throw error;
        }
        file = new SourceFile(fd, file_path, format, opened);
        if (!opened.isFile()) throw new Error('not a regular file');
        source = build(file);
        // What the build parsed (a footer, a header) and what the digest
        // covers must be the bytes the descriptor opened over.
        file.assert_unchanged();
        if (is_cancelled()) throw abort_error(format);
        const observed = await file.observe(include_digest, is_cancelled);
        file.assert_unchanged();
        return { source, ...observed };
    } catch (error) {
        if (source !== undefined) source.close();
        else file?.close();
        if (error instanceof Error && error.name === 'AbortError') throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not open ${format} file: ${detail}`, { cause: error });
    }
}
