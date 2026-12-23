import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { content_digest } from '../../src/content-digest';
import { node_file_system_port } from '../main/desktop-host-ports';

const resource = (fsPath: string) => ({
    scheme: 'file', authority: '', path: fsPath, query: '', fragment: '', fsPath,
});

describe.skipIf(process.platform === 'win32')('node_file_system_port on special files', () => {
    let directory: string | undefined;

    afterEach(() => {
        if (directory) fs.rmSync(directory, { recursive: true, force: true });
        directory = undefined;
    });

    function scratch(): string {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-special-'));
        return directory;
    }

    it('refuses a table-named symlink to a device before anything reads it', async () => {
        const link = path.join(scratch(), 'data.csv');
        fs.symlinkSync('/dev/null', link);
        await expect(node_file_system_port.stat(resource(link))).rejects.toThrow('Not a regular file');
        await expect(node_file_system_port.read_file(resource(link))).rejects.toThrow('Not a regular file');
        await expect(node_file_system_port.read_digest!(resource(link))).rejects.toThrow('Not a regular file');
    });

    it('refuses a FIFO without blocking on it', async () => {
        const fifo = path.join(scratch(), 'data.csv');
        execFileSync('mkfifo', [fifo]);
        await expect(node_file_system_port.stat(resource(fifo))).rejects.toThrow('Not a regular file');
        // No writer ever opens the FIFO, so a blocking open or read would
        // never settle; the test timeout bounds the run without the fix.
        await expect(node_file_system_port.read_file(resource(fifo))).rejects.toThrow('Not a regular file');
        await expect(node_file_system_port.read_digest!(resource(fifo))).rejects.toThrow('Not a regular file');
    }, 5_000);

    it('still reads a regular file, including through a symlink', async () => {
        const dir = scratch();
        const file = path.join(dir, 'real.csv');
        fs.writeFileSync(file, 'a,b\n1,2\n');
        const link = path.join(dir, 'link.csv');
        fs.symlinkSync(file, link);
        expect((await node_file_system_port.stat(resource(link))).size).toBe(8);
        expect(Buffer.from(await node_file_system_port.read_file(resource(link))).toString()).toBe('a,b\n1,2\n');
    });

    it('digests a file as reading it whole does, without holding it', async () => {
        const file = path.join(scratch(), 'data.csv');
        // Empty, within one chunk, exactly one, and several.
        for (const size of [0, 10, 1024 * 1024, 3 * 1024 * 1024 + 7]) {
            fs.writeFileSync(file, Buffer.alloc(size, 'a,b,c\n'));
            const whole = await node_file_system_port.read_file(resource(file));
            expect(await node_file_system_port.read_digest!(resource(file)))
                .toEqual({ digest: content_digest(whole), byteLength: size });
        }
    });
});

describe.skipIf(process.platform === 'win32')('node_file_system_port saves', () => {
    it('replaces the file atomically and keeps a symlink pointing at it', async () => {
        const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-save-')));
        try {
            const file = path.join(dir, 'real.csv');
            const link = path.join(dir, 'link.csv');
            fs.writeFileSync(file, 'old');
            fs.symlinkSync(file, link);
            const inode = fs.statSync(file).ino;

            await node_file_system_port.write_file(resource(link), Buffer.from('new'));

            expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
            expect(fs.readFileSync(file, 'utf8')).toBe('new');
            expect(fs.statSync(file).ino).not.toBe(inode);
            expect(fs.readdirSync(dir).sort()).toEqual(['link.csv', 'real.csv']);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
