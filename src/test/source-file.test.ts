import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { is_source_file_changed, open_file_source, type SourceFile } from '../data-source/source-file';

/** Every asynchronous read of a file (a digest's), which `hold` can keep from ending. */
const io = vi.hoisted(() => ({
    reads: [] as { fd: number; length: number; position: number }[],
    closed: [] as number[],
    hold: undefined as Promise<void> | undefined,
}));
vi.mock('node:fs', async (import_original) => {
    const real = await import_original<typeof import('node:fs')>();
    const read = ((fd: number, into: Uint8Array, at: number, length: number, position: number, done: (error: Error | null, n: number) => void) => {
        io.reads.push({ fd, length, position });
        const { hold } = io;
        if (hold === undefined) real.read(fd, into, at, length, position, done);
        else void hold.then(() => real.read(fd, into, at, length, position, done));
    }) as unknown as typeof real.read;
    const closeSync = (fd: number) => {
        io.closed.push(fd);
        real.closeSync(fd);
    };
    return { ...real, read, closeSync, default: { ...real, read, closeSync } };
});

describe('open_file_source', () => {
    let directory: string | undefined;
    afterEach(() => {
        if (directory !== undefined) fs.rmSync(directory, { recursive: true, force: true });
        directory = undefined;
    });

    function file_with(bytes: string): string {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-source-file-'));
        const file = path.join(directory, 'data.bin');
        fs.writeFileSync(file, bytes);
        return file;
    }

    function rewrite(file: string): void {
        fs.writeFileSync(file, 'other bytes');
        const later = new Date(Date.now() + 5_000);
        fs.utimesSync(file, later, later);
    }

    it('refuses a source built over a file rewritten while it was built', async () => {
        const file = file_with('first bytes');
        let closed = false;
        const opened = open_file_source(file, 'Test', true, () => false, () => {
            rewrite(file);
            return { close: () => { closed = true; } };
        });
        const error = await opened.then(() => undefined, (e: unknown) => e);
        expect(is_source_file_changed(error)).toBe(true);
        expect(closed).toBe(true);
    });

    it('opens a file left alone', async () => {
        const file = file_with('first bytes');
        const opened = await open_file_source(file, 'Test', true, () => false, () => ({ close: () => {} }));
        expect(opened.size).toBe('first bytes'.length);
        opened.source.close();
    });
});

describe('a digest read behind the rows', () => {
    const MIB = 1024 * 1024;
    const never = () => false;
    let directory: string;
    let opened: { close(): void }[];
    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-digest-read-'));
        opened = [];
        io.reads = [];
        io.closed = [];
        io.hold = undefined;
    });
    afterEach(() => {
        io.hold = undefined;
        for (const source of opened) source.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    const content = (seed: number) => Buffer.alloc(3 * MIB + 5, `bytes of file ${seed} `);
    const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

    async function open(name: string, bytes: Uint8Array) {
        const path_ = path.join(directory, name);
        fs.writeFileSync(path_, bytes);
        let file!: SourceFile;
        const { source } = await open_file_source(path_, 'Test', false, never, (built) => {
            file = built;
            return { close: () => built.close() };
        });
        opened.push(source);
        return { file, path: path_, fd: file.descriptor };
    }
    /** What a source does after each read of rows. */
    const read_rows = (file: SourceFile) => file.assert_unchanged();

    it('is the digest of the whole file, read a part at a time', async () => {
        const { file } = await open('a', content(1));
        const digest = file.read_digest(never);
        read_rows(file);
        expect(await digest).toBe(sha256(content(1)));
        expect(io.reads.map(({ length }) => length)).toEqual([MIB, MIB, MIB, 5]);
    });

    it('starts no read until the first rows were read, nor while rows are', async () => {
        const { file } = await open('a', content(1));
        const digest = file.read_digest(never);
        // Keeps the drive busy for longer than the digest waits after a read.
        const until = Date.now() + 400;
        while (Date.now() < until) {
            read_rows(file);
            expect(io.reads).toEqual([]);
            await new Promise((resolve) => setImmediate(resolve));
        }
        expect(await digest).toBe(sha256(content(1)));
    });

    it('takes turns with the other files on its drive, and gives way to their rows', async () => {
        const [a, b] = [await open('a', content(1)), await open('b', content(2))];
        const digests = [a.file.read_digest(never), b.file.read_digest(never)];
        read_rows(a.file);
        read_rows(b.file);
        expect(await Promise.all(digests)).toEqual([sha256(content(1)), sha256(content(2))]);
        expect(io.reads.map(({ fd }) => fd)).toEqual([a.fd, a.fd, a.fd, a.fd, b.fd, b.fd, b.fd, b.fd]);
    });

    it.each([
        ['written in place', (file: string) => fs.writeFileSync(file, content(9))],
        ['cut short', (file: string) => fs.truncateSync(file, MIB)],
        ['replaced', (file: string) => {
            fs.writeFileSync(`${file}.new`, content(1));
            fs.renameSync(`${file}.new`, file);
        }],
    ])('rejects when the file is %s before it ends', async (_how, change) => {
        const { file, path: name } = await open('a', content(1));
        let release!: () => void;
        io.hold = new Promise((resolve) => { release = resolve; });
        const digest = file.read_digest(never).then(() => undefined, (error: unknown) => error);
        read_rows(file);
        await vi.waitFor(() => expect(io.reads).toHaveLength(1), { timeout: 5_000 });
        change(name);
        release();
        expect(await digest).toBeInstanceOf(Error);
        // Whatever the read said, nothing is read through this file any more.
        expect(file.check_changed()).toBe(true);
    });

    it('leaves its descriptor open for a read under way when the source closes', async () => {
        const { file, fd } = await open('a', content(1));
        let release!: () => void;
        io.hold = new Promise((resolve) => { release = resolve; });
        const digest = file.read_digest(never).then(() => undefined, (error: unknown) => error);
        read_rows(file);
        await vi.waitFor(() => expect(io.reads).toHaveLength(1), { timeout: 5_000 });
        file.close();
        expect(io.closed).not.toContain(fd);
        release();
        expect(await digest).toMatchObject({ name: 'AbortError' });
        expect(io.closed).toContain(fd);
        expect(io.reads).toHaveLength(1);
    });

    it('stops when cancelled, and lets the next file on the drive have its turn', async () => {
        const [a, b] = [await open('a', content(1)), await open('b', content(2))];
        let cancelled = false;
        const first = a.file.read_digest(() => cancelled).then(() => undefined, (error: unknown) => error);
        const second = b.file.read_digest(never);
        cancelled = true;
        expect(await first).toMatchObject({ name: 'AbortError' });
        read_rows(b.file);
        expect(await second).toBe(sha256(content(2)));
        expect(io.reads.every(({ fd }) => fd === b.fd)).toBe(true);
    });
});
