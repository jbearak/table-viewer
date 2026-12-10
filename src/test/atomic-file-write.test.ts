import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { write_file_atomic } from '../atomic-file-write';
import { NodeFileRefreshWatcherFactory } from '../node-file-refresh-watcher';
import type { FileRefreshWatcherEventKind } from '../file-refresh-watcher';
import { create_resource_identity } from '../resource-identity';

const posix_only = it.skipIf(process.platform === 'win32');

let dir: string;

beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-atomic-')));
});

afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
});

function leftovers(): string[] {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

function errno(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(code), { code });
}

// On macOS every save spawns /bin/cp to carry extended attributes, which a
// loaded runner can slow past the default 5 s; a test that times out leaves
// its rejection to surface later as an unhandled error in a neighbour.
describe('write_file_atomic', { timeout: 20_000 }, () => {
    it.runIf(process.platform === 'darwin')('keeps Finder tags and other extended attributes on macOS', async () => {
        const { execFileSync } = await import('child_process');
        const file = path.join(dir, 'tagged.xlsx');
        fs.writeFileSync(file, 'old contents that are longer');
        execFileSync('/usr/bin/xattr', ['-w', 'com.apple.metadata:_kMDItemUserTags', 'Red', file]);
        execFileSync('/usr/bin/xattr', ['-w', 'user.tv-test', 'kept', file]);
        const before = fs.statSync(file);

        expect(await write_file_atomic(file, Buffer.from('new'))).toEqual({ mode: 'atomic' });

        expect(fs.readFileSync(file, 'utf8')).toBe('new');
        expect(fs.statSync(file).ino).not.toBe(before.ino);
        expect(execFileSync('/usr/bin/xattr', ['-p', 'user.tv-test', file], { encoding: 'utf8' }).trim()).toBe('kept');
        expect(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.metadata:_kMDItemUserTags', file], { encoding: 'utf8' }).trim())
            .toBe('Red');
        expect(leftovers()).toEqual([]);
    });

    posix_only('replaces the content through a new inode and keeps the mode', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'old contents');
        fs.chmodSync(file, 0o640);
        const before = fs.statSync(file);

        const outcome = await write_file_atomic(file, Buffer.from('new'));

        expect(outcome).toEqual({ mode: 'atomic' });
        expect(fs.readFileSync(file, 'utf8')).toBe('new');
        const after = fs.statSync(file);
        expect(after.mode & 0o7777).toBe(0o640);
        expect(after.ino).not.toBe(before.ino);
        expect(leftovers()).toEqual([]);
    });

    posix_only('creates a missing file with mode 0600', async () => {
        const file = path.join(dir, 'new.csv');
        await write_file_atomic(file, Buffer.from('a,b\n'));
        expect(fs.readFileSync(file, 'utf8')).toBe('a,b\n');
        expect(fs.statSync(file).mode & 0o7777).toBe(0o600);
    });

    posix_only('replaces a symlink target and keeps the link', async () => {
        const real = path.join(dir, 'real.csv');
        const link = path.join(dir, 'link.csv');
        fs.writeFileSync(real, 'old');
        fs.symlinkSync(real, link);

        await write_file_atomic(link, Buffer.from('new'));

        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(fs.readlinkSync(link)).toBe(real);
        expect(fs.readFileSync(real, 'utf8')).toBe('new');
        expect(leftovers()).toEqual([]);
    });

    posix_only('writes a hard-linked file in place so both names keep the new bytes', async () => {
        const file = path.join(dir, 'a.csv');
        const other = path.join(dir, 'b.csv');
        fs.writeFileSync(file, 'old');
        fs.linkSync(file, other);
        const inode = fs.statSync(file).ino;

        const outcome = await write_file_atomic(file, Buffer.from('new'));

        expect(outcome).toEqual({ mode: 'in-place', reason: 'the file has other hard links' });
        expect(fs.statSync(file).ino).toBe(inode);
        expect(fs.readFileSync(other, 'utf8')).toBe('new');
    });

    posix_only('refuses a read-only file instead of replacing it', async () => {
        const file = path.join(dir, 'locked.csv');
        fs.writeFileSync(file, 'old');
        fs.chmodSync(file, 0o444);
        await expect(write_file_atomic(file, Buffer.from('new'))).rejects.toMatchObject({ code: 'EACCES' });
        expect(fs.readFileSync(file, 'utf8')).toBe('old');
    });

    // Windows writes an existing file in place; no temporary file or rename.
    posix_only('leaves the original intact and removes the temporary file when the write fails', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        const open = fs.promises.open;
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
            const handle = await open(...args);
            if (String(args[0]).endsWith('.tmp')) {
                vi.spyOn(handle, 'writeFile').mockRejectedValue(errno('ENOSPC'));
            }
            return handle;
        });

        await expect(write_file_atomic(file, Buffer.from('new'))).rejects.toMatchObject({ code: 'ENOSPC' });

        expect(fs.readFileSync(file, 'utf8')).toBe('original');
        expect(leftovers()).toEqual([]);
    });

    posix_only('removes the temporary file when the rename fails', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        vi.spyOn(fs.promises, 'rename').mockRejectedValue(errno('EXDEV'));

        await expect(write_file_atomic(file, Buffer.from('new'))).rejects.toMatchObject({ code: 'EXDEV' });

        expect(fs.readFileSync(file, 'utf8')).toBe('original');
        expect(leftovers()).toEqual([]);
    });

    posix_only('retries a rename refused while another process holds the file', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        const rename = fs.promises.rename;
        const spy = vi.spyOn(fs.promises, 'rename')
            .mockRejectedValueOnce(errno('EBUSY'))
            .mockRejectedValueOnce(errno('EPERM'))
            .mockImplementation(rename);

        const outcome = await write_file_atomic(file, Buffer.from('new'), { rename_retry_delays_ms: [0, 0, 0] });

        expect(outcome).toEqual({ mode: 'atomic' });
        expect(spy).toHaveBeenCalledTimes(3);
        expect(fs.readFileSync(file, 'utf8')).toBe('new');
        expect(leftovers()).toEqual([]);
    });

    posix_only('falls back to an in-place write, with the reason, when the rename keeps failing', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        vi.spyOn(fs.promises, 'rename').mockRejectedValue(errno('EPERM'));

        const outcome = await write_file_atomic(file, Buffer.from('new'), { rename_retry_delays_ms: [0, 0] });

        expect(outcome).toEqual({ mode: 'in-place', reason: 'the file could not be replaced while in use (EPERM)' });
        expect(fs.readFileSync(file, 'utf8')).toBe('new');
        expect(leftovers()).toEqual([]);
    });

    posix_only('refuses to replace a file another program changed during the write', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        const open = fs.promises.open;
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
            const handle = await open(...args);
            if (String(args[0]).endsWith('.tmp')) fs.writeFileSync(file, 'someone else, longer');
            return handle;
        });

        await expect(write_file_atomic(file, Buffer.from('new'))).rejects.toThrow('changed on disk');

        expect(fs.readFileSync(file, 'utf8')).toBe('someone else, longer');
        expect(leftovers()).toEqual([]);
    });

    it('refuses to replace a file another program rewrote at the same size with its mtime restored', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        // Whole seconds, so restoring the mtime is exact.
        fs.utimesSync(file, 1_000_000, 1_000_000);
        const access = fs.promises.access;
        vi.spyOn(fs.promises, 'access').mockImplementation(async (...args: Parameters<typeof access>) => {
            await access(...args);
            fs.writeFileSync(file, 'ORIGINAL');
            fs.utimesSync(file, 1_000_000, 1_000_000);
        });

        await expect(write_file_atomic(file, Buffer.from('new'))).rejects.toThrow('changed on disk');

        expect(fs.readFileSync(file, 'utf8')).toBe('ORIGINAL');
        expect(leftovers()).toEqual([]);
    });

    posix_only('refuses to save when the link is pointed at another file during the write', async () => {
        const first = path.join(dir, 'first.xlsx');
        const second = path.join(dir, 'second.xlsx');
        const link = path.join(dir, 'link.xlsx');
        fs.writeFileSync(first, 'first');
        fs.writeFileSync(second, 'second');
        fs.symlinkSync(first, link);
        const open = fs.promises.open;
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
            const handle = await open(...args);
            if (String(args[0]).endsWith('.tmp')) {
                fs.unlinkSync(link);
                fs.symlinkSync(second, link);
            }
            return handle;
        });

        await expect(write_file_atomic(link, Buffer.from('new'))).rejects.toThrow('changed on disk');

        expect(fs.readFileSync(first, 'utf8')).toBe('first');
        expect(fs.readFileSync(second, 'utf8')).toBe('second');
        expect(leftovers()).toEqual([]);
    });

    posix_only('refuses the hard-link in-place write when the link is pointed at another file first', async () => {
        const first = path.join(dir, 'first.xlsx');
        const second = path.join(dir, 'second.xlsx');
        const link = path.join(dir, 'link.xlsx');
        fs.writeFileSync(first, 'first');
        fs.linkSync(first, path.join(dir, 'first-alias.xlsx'));
        fs.writeFileSync(second, 'second');
        fs.symlinkSync(first, link);
        const access = fs.promises.access;
        vi.spyOn(fs.promises, 'access').mockImplementation(async (...args: Parameters<typeof access>) => {
            await access(...args);
            fs.unlinkSync(link);
            fs.symlinkSync(second, link);
        });

        await expect(write_file_atomic(link, Buffer.from('new'))).rejects.toThrow('changed on disk');

        expect(fs.readFileSync(first, 'utf8')).toBe('first');
        expect(fs.readFileSync(second, 'utf8')).toBe('second');
    });

    posix_only('refuses the foreign-owner in-place write when the link is pointed at another file first', async () => {
        const first = path.join(dir, 'first.xlsx');
        const second = path.join(dir, 'second.xlsx');
        const link = path.join(dir, 'link.xlsx');
        fs.writeFileSync(first, 'first');
        fs.writeFileSync(second, 'second');
        fs.symlinkSync(first, link);
        const owner = fs.statSync(first).uid;
        vi.spyOn(process, 'getuid').mockReturnValue(owner + 1 === 0 ? owner + 2 : owner + 1);
        const access = fs.promises.access;
        vi.spyOn(fs.promises, 'access').mockImplementation(async (...args: Parameters<typeof access>) => {
            await access(...args);
            fs.unlinkSync(link);
            fs.symlinkSync(second, link);
        });

        await expect(write_file_atomic(link, Buffer.from('new'))).rejects.toThrow('changed on disk');

        expect(fs.readFileSync(first, 'utf8')).toBe('first');
        expect(fs.readFileSync(second, 'utf8')).toBe('second');
    });

    posix_only('refuses the in-place write after a denied temporary file when the link was pointed elsewhere', async () => {
        const first = path.join(dir, 'first.xlsx');
        const second = path.join(dir, 'second.xlsx');
        const link = path.join(dir, 'link.xlsx');
        fs.writeFileSync(first, 'first');
        fs.writeFileSync(second, 'second');
        fs.symlinkSync(first, link);
        const open = fs.promises.open;
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
            if (!String(args[0]).endsWith('.tmp')) return open(...args);
            if (fs.readlinkSync(link) === first) {
                fs.unlinkSync(link);
                fs.symlinkSync(second, link);
            }
            throw errno('EACCES');
        });

        await expect(write_file_atomic(link, Buffer.from('new'))).rejects.toThrow('changed on disk');

        expect(fs.readFileSync(first, 'utf8')).toBe('first');
        expect(fs.readFileSync(second, 'utf8')).toBe('second');
    });

    posix_only('refuses to save through a link to a missing file', async () => {
        const missing = path.join(dir, 'missing.xlsx');
        const link = path.join(dir, 'link.xlsx');
        fs.symlinkSync(missing, link);

        await expect(write_file_atomic(link, Buffer.from('new'))).rejects.toThrow('symlink to a missing file');

        expect(fs.existsSync(missing)).toBe(false);
        expect(fs.readlinkSync(link)).toBe(missing);
    });

    posix_only('refuses a link retargeted from one missing file to another', async () => {
        const missing = path.join(dir, 'missing.xlsx');
        const other = path.join(dir, 'other.xlsx');
        const link = path.join(dir, 'link.xlsx');
        fs.symlinkSync(missing, link);
        const lstat = fs.promises.lstat;
        vi.spyOn(fs.promises, 'lstat').mockImplementationOnce(async (...args: Parameters<typeof lstat>) => {
            const result = await lstat(...args);
            fs.unlinkSync(link);
            fs.symlinkSync(other, link);
            return result;
        });

        await expect(write_file_atomic(link, Buffer.from('new'))).rejects.toThrow();

        expect(fs.existsSync(missing)).toBe(false);
        expect(fs.existsSync(other)).toBe(false);
    });

    posix_only('refuses to write through a dangling link pointed at an existing file meanwhile', async () => {
        const missing = path.join(dir, 'missing.xlsx');
        const second = path.join(dir, 'second.xlsx');
        const link = path.join(dir, 'link.xlsx');
        fs.writeFileSync(second, 'second');
        fs.symlinkSync(missing, link);
        const lstat = fs.promises.lstat;
        vi.spyOn(fs.promises, 'lstat').mockImplementationOnce(async (...args: Parameters<typeof lstat>) => {
            const result = await lstat(...args);
            fs.unlinkSync(link);
            fs.symlinkSync(second, link);
            return result;
        });

        await expect(write_file_atomic(link, Buffer.from('new'))).rejects.toThrow();

        expect(fs.readFileSync(second, 'utf8')).toBe('second');
        expect(fs.existsSync(missing)).toBe(false);
    });

    posix_only('checks for an outside change again before each rename retry', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        const rename = fs.promises.rename;
        vi.spyOn(fs.promises, 'rename')
            .mockImplementationOnce(async () => {
                fs.writeFileSync(file, 'someone else, longer');
                throw errno('EBUSY');
            })
            .mockImplementation(rename);

        await expect(write_file_atomic(file, Buffer.from('new'), { rename_retry_delays_ms: [0, 0] }))
            .rejects.toThrow('changed on disk');

        expect(fs.readFileSync(file, 'utf8')).toBe('someone else, longer');
        expect(leftovers()).toEqual([]);
    });

    posix_only('checks for an outside change again before falling back to an in-place write', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        let calls = 0;
        vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
            if (++calls === 2) fs.writeFileSync(file, 'someone else, longer');
            throw errno('EPERM');
        });

        await expect(write_file_atomic(file, Buffer.from('new'), { rename_retry_delays_ms: [0] }))
            .rejects.toThrow('changed on disk');

        expect(fs.readFileSync(file, 'utf8')).toBe('someone else, longer');
        expect(leftovers()).toEqual([]);
    });
});

describe('write_file_atomic metadata on each platform', { timeout: 20_000 }, () => {
    type Call = [string, readonly string[]];
    /** A `cp` stand-in that records its calls; `copy` makes the copy succeed. */
    function fake_cp(copy: boolean): { calls: Call[]; run: (file: string, args: readonly string[]) => Promise<boolean> } {
        const calls: Call[] = [];
        return {
            calls,
            run: async (file, args) => {
                calls.push([file, args]);
                if (!copy) return false;
                const [source, destination] = args.slice(-2);
                fs.copyFileSync(source, destination);
                fs.chmodSync(destination, fs.statSync(source).mode & 0o7777);
                return true;
            },
        };
    }

    it('writes an existing file in place on Windows, where a rename would reset its ACL', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        const inode = fs.statSync(file).ino;
        const cp = fake_cp(true);

        const outcome = await write_file_atomic(file, Buffer.from('new'), { platform: 'win32', run_command: cp.run });

        expect(outcome).toEqual({
            mode: 'in-place',
            reason: 'replacing it would reset its permissions to the folder\'s on Windows',
        });
        expect(fs.readFileSync(file, 'utf8')).toBe('new');
        expect(fs.statSync(file).ino).toBe(inode);
        expect(cp.calls).toEqual([]);
        expect(leftovers()).toEqual([]);
    });

    posix_only('starts the temporary file from GNU cp --attributes-only on Linux, so ACLs and xattrs survive', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original contents');
        fs.chmodSync(file, 0o640);
        const inode = fs.statSync(file).ino;
        const cp = fake_cp(true);

        const outcome = await write_file_atomic(file, Buffer.from('new'), { platform: 'linux', run_command: cp.run });

        expect(outcome).toEqual({ mode: 'atomic' });
        expect(cp.calls).toHaveLength(1);
        const [program, args] = cp.calls[0];
        expect(program).toBe('/bin/cp');
        expect(args.slice(0, 3)).toEqual(['--attributes-only', '--preserve=all', file]);
        expect(path.dirname(args[3])).toBe(dir);
        expect(fs.readFileSync(file, 'utf8')).toBe('new');
        expect(fs.statSync(file).ino).not.toBe(inode);
        expect(fs.statSync(file).mode & 0o7777).toBe(0o640);
        expect(leftovers()).toEqual([]);
    });

    posix_only('writes in place, with the reason, when no cp on Linux can copy the metadata', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        const inode = fs.statSync(file).ino;
        const cp = fake_cp(false);

        const outcome = await write_file_atomic(file, Buffer.from('new'), { platform: 'linux', run_command: cp.run });

        expect(outcome).toEqual({
            mode: 'in-place',
            reason: 'its extended attributes and permissions could not be copied to a temporary file',
        });
        expect(cp.calls.map(([program]) => program)).toEqual(['/bin/cp', '/usr/bin/cp']);
        expect(fs.readFileSync(file, 'utf8')).toBe('new');
        expect(fs.statSync(file).ino).toBe(inode);
        expect(leftovers()).toEqual([]);
    });

    posix_only('writes in place, with the reason, when cp cannot copy the metadata on macOS', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        const inode = fs.statSync(file).ino;
        const cp = fake_cp(false);

        const outcome = await write_file_atomic(file, Buffer.from('new'), { platform: 'darwin', run_command: cp.run });

        expect(outcome).toMatchObject({ mode: 'in-place' });
        expect(cp.calls.map(([, args]) => args.slice(0, -2))).toEqual([['-c', '-p'], ['-p']]);
        expect(fs.readFileSync(file, 'utf8')).toBe('new');
        expect(fs.statSync(file).ino).toBe(inode);
        expect(leftovers()).toEqual([]);
    });

    posix_only('writes in place, not through a fresh file, when the metadata copy cannot be truncated', async () => {
        const file = path.join(dir, 'book.xlsx');
        fs.writeFileSync(file, 'original');
        const inode = fs.statSync(file).ino;
        const open = fs.promises.open;
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
            const handle = await open(...args);
            if (String(args[0]).endsWith('.tmp')) vi.spyOn(handle, 'truncate').mockRejectedValue(errno('EIO'));
            return handle;
        });

        const outcome = await write_file_atomic(file, Buffer.from('new'), { platform: 'darwin', run_command: fake_cp(true).run });

        expect(outcome).toMatchObject({ mode: 'in-place' });
        expect(fs.readFileSync(file, 'utf8')).toBe('new');
        expect(fs.statSync(file).ino).toBe(inode);
        expect(leftovers()).toEqual([]);
    });

    posix_only('creates a new file from a fresh 0600 temporary file without running cp', async () => {
        const file = path.join(dir, 'new.csv');
        const cp = fake_cp(true);

        expect(await write_file_atomic(file, Buffer.from('a\n'), { platform: 'linux', run_command: cp.run }))
            .toEqual({ mode: 'atomic' });

        expect(cp.calls).toEqual([]);
        expect(fs.readFileSync(file, 'utf8')).toBe('a\n');
        expect(fs.statSync(file).mode & 0o7777).toBe(0o600);
    });
});

describe('file refresh watching across an atomic save', () => {
    async function watch_then_save_then_change(force_polling: boolean): Promise<void> {
        const file = path.join(dir, 'watched.csv');
        fs.writeFileSync(file, 'a\n');
        const watcher = new NodeFileRefreshWatcherFactory({ force_polling, poll_interval_ms: 10 })
            .create(create_resource_identity(file));
        const events: FileRefreshWatcherEventKind[] = [];
        let wake: (() => void) | undefined;
        watcher.on_event((kind) => {
            events.push(kind);
            wake?.();
        });
        const until = async (done: () => boolean): Promise<void> => {
            while (!done()) await new Promise<void>((resolve) => { wake = resolve; });
        };
        try {
            await write_file_atomic(file, Buffer.from('b\n'));
            await until(() => events.length > 0);

            // After the inode changed under it, an external write is still seen.
            const seen = events.length;
            fs.writeFileSync(file, 'external change\n');
            await until(() => events.length > seen);

            expect(events.slice(seen)).not.toContain('delete');
            expect(fs.readFileSync(file, 'utf8')).toBe('external change\n');
        } finally {
            watcher.dispose();
        }
    }

    it('keeps reporting changes with the native watcher', () => watch_then_save_then_change(false));
    it('keeps reporting changes with polling alone', () => watch_then_save_then_change(true));
});
