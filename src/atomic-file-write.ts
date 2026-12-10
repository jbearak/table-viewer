import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** How a save reached the disk. `in-place` carries the reason it could not be atomic. */
export type AtomicWriteOutcome =
    | { readonly mode: 'atomic' }
    | { readonly mode: 'in-place'; readonly reason: string };

export interface AtomicWriteOptions {
    /** Pauses between rename attempts while another process holds the file
     *  (Windows reports EPERM/EBUSY/EACCES then). */
    readonly rename_retry_delays_ms?: readonly number[];
}

const DEFAULT_RENAME_RETRY_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 200];

/** Errors a rename over an open file gives on Windows; worth a retry, then an in-place write. */
const RENAME_BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** Errors creating the temporary file that mean the directory is not ours to write. */
const TEMP_CREATE_DENIED_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

function error_code(error: unknown): string | undefined {
    return typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code: unknown }).code)
        : undefined;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

type Destination = { target: string; stat: fs.Stats | null } | { dangling_link: true };

/**
 * Throw unless `file_path` still names what `resolve_destination` found, unchanged.
 * The caller checked the file just before saving; the write, fsync and retry
 * pauses widen that window, so this runs before every replacement, in-place
 * fallbacks included, rather than overwrite a change another program made.
 * That includes the path itself: a symlink pointed elsewhere meanwhile names
 * a different file now, and the save must not land on the old one (or, through
 * the link, on the new one).
 */
async function assert_destination_unchanged(file_path: string, destination: Destination): Promise<void> {
    const missing = (error: unknown): null => {
        if (error_code(error) === 'ENOENT') return null;
        throw error;
    };
    let unchanged: boolean;
    if ('dangling_link' in destination) {
        // Still a link, and still to nothing.
        const link = await fs.promises.lstat(file_path).catch(missing);
        const resolved = await fs.promises.realpath(file_path).catch(missing);
        unchanged = link?.isSymbolicLink() === true && resolved === null;
    } else if (destination.stat === null) {
        // A new file: nothing has taken its name since.
        unchanged = await fs.promises.lstat(file_path).catch(missing) === null;
    } else {
        const { target, stat } = destination;
        const resolved = await fs.promises.realpath(file_path).catch(() => null);
        const now = await fs.promises.stat(target).catch(() => null);
        unchanged = resolved === target && now !== null && now.dev === stat.dev && now.ino === stat.ino
            && now.size === stat.size && now.mtimeMs === stat.mtimeMs;
    }
    if (!unchanged) throw new Error('The file changed on disk while it was being saved.');
}

/** The file a save should replace: a symlink's target, so the link survives. */
async function resolve_destination(file_path: string): Promise<Destination> {
    try {
        const target = await fs.promises.realpath(file_path);
        return { target, stat: await fs.promises.stat(target) };
    } catch (error) {
        if (error_code(error) !== 'ENOENT') throw error;
    }
    // Missing: a new file, unless the name is a link whose target is missing.
    const link = await fs.promises.lstat(file_path).catch(() => null);
    if (link?.isSymbolicLink()) return { dangling_link: true };
    return { target: path.resolve(file_path), stat: null };
}

function run_cp(args: readonly string[]): Promise<boolean> {
    return new Promise((resolve) => {
        execFile('/bin/cp', [...args], { timeout: 60_000 }, (error) => resolve(error === null));
    });
}

/**
 * On macOS, start the temporary file as a copy of the original, so the
 * rename keeps what a fresh file would lose: Finder tags and other extended
 * attributes, and ACLs. Node has no API for these, but `cp -p` copies them.
 * `-c` clones on APFS, so the copy costs no data I/O; without it the copy is
 * plain. Returns an open handle on the copy, or null to create a fresh file.
 */
async function open_metadata_copy(target: string, temp: string): Promise<fs.promises.FileHandle | null> {
    if (process.platform !== 'darwin') return null;
    if (!await run_cp(['-c', '-p', target, temp]) && !await run_cp(['-p', target, temp])) {
        await fs.promises.unlink(temp).catch(() => {});
        return null;
    }
    try {
        // O_NOFOLLOW: the copy must be the regular file `cp` just made.
        const handle = await fs.promises.open(temp, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
        await handle.truncate(0);
        return handle;
    } catch {
        await fs.promises.unlink(temp).catch(() => {});
        return null;
    }
}

async function sync_directory(directory: string): Promise<void> {
    // Windows cannot open a directory for fsync; elsewhere it makes the rename
    // durable. Best-effort: the bytes are already in place.
    if (process.platform === 'win32') return;
    let handle: fs.promises.FileHandle | undefined;
    try {
        handle = await fs.promises.open(directory, 'r');
        await handle.sync();
    } catch {
        // Some filesystems refuse fsync on a directory (EINVAL, EISDIR).
    } finally {
        await handle?.close().catch(() => {});
    }
}

/**
 * Replace a file's contents so a crash, kill or full disk mid-save leaves
 * either the old file or the new one, never a truncated mix: the bytes go to
 * a temporary file beside the destination, are fsynced, and are renamed over it.
 *
 * The destination is resolved through symlinks first, so a linked path keeps
 * its link and the target is replaced. Cases where a rename would change what
 * the user has fall back to an ordinary in-place write and say why: a file
 * with other hard links (the rename would split them), one owned by another
 * user (it would become ours), a directory we cannot create files in, and a
 * rename that another process's open handle keeps refusing (Windows).
 */
export async function write_file_atomic(
    file_path: string,
    content: Uint8Array,
    options: AtomicWriteOptions = {},
): Promise<AtomicWriteOutcome> {
    const destination = await resolve_destination(file_path);
    const write_in_place = async (to: string, reason: string): Promise<AtomicWriteOutcome> => {
        await assert_destination_unchanged(file_path, destination);
        await fs.promises.writeFile(to, content);
        return { mode: 'in-place', reason };
    };
    if ('dangling_link' in destination) {
        return write_in_place(file_path, 'the path is a symlink to a missing file');
    }
    const { target, stat } = destination;
    if (stat !== null) {
        if (!stat.isFile()) throw new Error('Not a regular file');
        // A rename would replace a read-only file the in-place write refuses.
        await fs.promises.access(target, fs.constants.W_OK);
        if (stat.nlink > 1) {
            return write_in_place(target, 'the file has other hard links');
        }
        const uid = process.getuid?.();
        if (uid !== undefined && uid !== 0 && stat.uid !== uid) {
            return write_in_place(target, 'the file is owned by another user');
        }
    }
    const mode = stat === null ? 0o600 : stat.mode & 0o7777;
    const directory = path.dirname(target);
    // Fixed length, so a name near the filesystem's limit still has room.
    const temp = path.join(directory, `.tv-save-${randomBytes(8).toString('hex')}.tmp`);

    let handle: fs.promises.FileHandle;
    try {
        handle = (stat === null ? null : await open_metadata_copy(target, temp))
            ?? await fs.promises.open(temp, 'wx', mode);
    } catch (error) {
        if (TEMP_CREATE_DENIED_CODES.has(error_code(error) ?? '')) {
            return write_in_place(target, `a temporary file cannot be created beside it (${error_code(error)})`);
        }
        throw error;
    }
    let renamed = false;
    try {
        try {
            // The open mode is masked by the umask; the copy must match exactly.
            if (process.platform !== 'win32') {
                await handle.chmod(mode);
                // Keep the group (and, for root, the owner); best-effort.
                if (stat !== null) await handle.chown(stat.uid, stat.gid).catch(() => {});
            }
            await handle.writeFile(content);
            await handle.sync();
        } finally {
            await handle.close();
        }
        const delays = options.rename_retry_delays_ms ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
        for (let attempt = 0; ; attempt++) {
            try {
                await assert_destination_unchanged(file_path, destination);
                await fs.promises.rename(temp, target);
                renamed = true;
                break;
            } catch (error) {
                const code = error_code(error) ?? '';
                if (!RENAME_BUSY_CODES.has(code)) throw error;
                if (attempt >= delays.length) {
                    await fs.promises.unlink(temp).catch(() => {});
                    return write_in_place(target, `the file could not be replaced while in use (${code})`);
                }
                await delay(delays[attempt]);
            }
        }
    } finally {
        if (!renamed) await fs.promises.unlink(temp).catch(() => {});
    }
    await sync_directory(directory);
    return { mode: 'atomic' };
}
