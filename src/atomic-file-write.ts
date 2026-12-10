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
    /** Test seams: the platform to behave as, and how `cp` is run. */
    readonly platform?: NodeJS.Platform;
    readonly run_command?: CommandRunner;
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

/** Bigint stats: nanosecond times, so an edit that restores the mtime still
 *  shows in the ctime, which no program can set. */
interface Destination { readonly target: string; readonly stat: fs.BigIntStats | null }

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
    if (destination.stat === null) {
        // A new file: nothing has taken its name since.
        unchanged = await fs.promises.lstat(file_path).catch(missing) === null;
    } else {
        const { target, stat } = destination;
        const resolved = await fs.promises.realpath(file_path).catch(() => null);
        const now = await fs.promises.stat(target, { bigint: true }).catch(() => null);
        unchanged = resolved === target && now !== null && now.dev === stat.dev && now.ino === stat.ino
            && now.size === stat.size && now.mtimeNs === stat.mtimeNs && now.ctimeNs === stat.ctimeNs;
    }
    if (!unchanged) throw new Error('The file changed on disk while it was being saved.');
}

/** The file a save should replace: a symlink's target, so the link survives. */
async function resolve_destination(file_path: string): Promise<Destination> {
    try {
        const target = await fs.promises.realpath(file_path);
        return { target, stat: await fs.promises.stat(target, { bigint: true }) };
    } catch (error) {
        if (error_code(error) !== 'ENOENT') throw error;
    }
    // Missing: a new file, unless the name is a link whose target is missing.
    // Writing through such a link creates whatever file it names at write
    // time, which nothing checked; refuse it rather than follow it.
    const link = await fs.promises.lstat(file_path).catch(() => null);
    if (link?.isSymbolicLink()) {
        throw new Error('Cannot save: the path is a symlink to a missing file.');
    }
    return { target: path.resolve(file_path), stat: null };
}

/** Runs a program; resolves whether it exited 0. */
export type CommandRunner = (file: string, args: readonly string[]) => Promise<boolean>;

const run_command: CommandRunner = (file, args) => new Promise((resolve) => {
    execFile(file, [...args], { timeout: 60_000 }, (error) => resolve(error === null));
});

/**
 * Start the temporary file as a copy of the original's metadata, so the
 * rename keeps what a fresh file would lose: extended attributes (Finder tags
 * on macOS) and ACLs. Node has no API for these, but `cp` copies them.
 * macOS: `cp -p`, with `-c` to clone on APFS so the copy costs no data I/O.
 * Linux: GNU `cp --attributes-only --preserve=all`, which copies no data.
 * Returns an open, empty handle on the copy, or null when it cannot be made.
 */
async function open_metadata_copy(
    target: string,
    temp: string,
    platform: NodeJS.Platform,
    run: CommandRunner,
): Promise<fs.promises.FileHandle | null> {
    const attempts: [string, string[]][] = platform === 'darwin'
        ? [['/bin/cp', ['-c', '-p', target, temp]], ['/bin/cp', ['-p', target, temp]]]
        : ['/bin/cp', '/usr/bin/cp'].map((cp) => [cp, ['--attributes-only', '--preserve=all', target, temp]]);
    let copied = false;
    for (const [file, args] of attempts) {
        if (await run(file, args)) {
            copied = true;
            break;
        }
    }
    if (!copied) {
        await fs.promises.unlink(temp).catch(() => {});
        return null;
    }
    try {
        // O_NOFOLLOW: the copy must be the regular file `cp` just made.
        const handle = await fs.promises.open(temp, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
        try {
            await handle.truncate(0);
        } catch (error) {
            await handle.close().catch(() => {});
            throw error;
        }
        return handle;
    } catch {
        await fs.promises.unlink(temp).catch(() => {});
        return null;
    }
}

async function sync_directory(directory: string, platform: NodeJS.Platform): Promise<void> {
    // Windows cannot open a directory for fsync; elsewhere it makes the rename
    // durable. Best-effort: the bytes are already in place.
    if (platform === 'win32') return;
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
 * user (it would become ours), one whose extended attributes and ACLs `cp`
 * cannot carry to the temporary file (they would be lost), a directory we
 * cannot create files in, and a rename that another process's open handle
 * keeps refusing. On Windows an existing file is always written in place: a
 * rename would replace its own ACL with the one the folder passes down.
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
    const { target, stat } = destination;
    const platform = options.platform ?? process.platform;
    if (stat !== null) {
        if (!stat.isFile()) throw new Error('Not a regular file');
        // A rename would replace a read-only file the in-place write refuses.
        await fs.promises.access(target, fs.constants.W_OK);
        if (stat.nlink > 1n) {
            return write_in_place(target, 'the file has other hard links');
        }
        const uid = process.getuid?.();
        if (uid !== undefined && uid !== 0 && Number(stat.uid) !== uid) {
            return write_in_place(target, 'the file is owned by another user');
        }
        if (platform === 'win32') {
            return write_in_place(target, 'replacing it would reset its permissions to the folder\'s on Windows');
        }
    }
    const mode = stat === null ? 0o600 : Number(stat.mode) & 0o7777;
    const directory = path.dirname(target);
    // Fixed length, so a name near the filesystem's limit still has room.
    const temp = path.join(directory, `.tv-save-${randomBytes(8).toString('hex')}.tmp`);

    let handle: fs.promises.FileHandle;
    if (stat !== null) {
        const copy = await open_metadata_copy(target, temp, platform, options.run_command ?? run_command);
        if (copy === null) {
            return write_in_place(target, 'its extended attributes and permissions could not be copied to a temporary file');
        }
        handle = copy;
    } else {
        try {
            handle = await fs.promises.open(temp, 'wx', mode);
        } catch (error) {
            if (TEMP_CREATE_DENIED_CODES.has(error_code(error) ?? '')) {
                return write_in_place(target, `a temporary file cannot be created beside it (${error_code(error)})`);
            }
            throw error;
        }
    }
    let renamed = false;
    try {
        try {
            // The open mode is masked by the umask; the copy must match exactly.
            if (platform !== 'win32') {
                await handle.chmod(mode);
                // Keep the group (and, for root, the owner); best-effort.
                if (stat !== null) await handle.chown(Number(stat.uid), Number(stat.gid)).catch(() => {});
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
    await sync_directory(directory, platform);
    return { mode: 'atomic' };
}
