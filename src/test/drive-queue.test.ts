import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    drive_calls_out,
    may_block_on,
    note_device,
    on_drive,
    OVERDUE_MS,
} from '../drive-queue';

/** Node's file threads; see the module comment. */
const THREADS = 4;
const OTHER_DEVICE = 987_654;

/** Calls that answer only when a test says so, as on a drive that is silent. */
class SilentCalls {
    readonly made: string[] = [];
    private readonly answers = new Map<string, () => void>();

    ask(file: string, background = false, name = file): Promise<string> {
        return on_drive(file, () => {
            this.made.push(name);
            return new Promise<string>((resolve) => this.answers.set(name, () => resolve(name)));
        }, background);
    }

    answer(name: string): void {
        const answer = this.answers.get(name)!;
        this.answers.delete(name);
        answer();
    }

    /** Let every call still waiting be made and answered, for the next test. */
    async release(): Promise<void> {
        while (drive_calls_out() > 0) {
            for (const name of [...this.answers.keys()]) this.answer(name);
            await Promise.resolve();
        }
    }
}

let calls: SilentCalls;
beforeEach(() => { calls = new SilentCalls(); });
afterEach(async () => {
    await calls.release();
    vi.useRealTimers();
});

function on_volume(volume: string, count: number): string[] {
    return Array.from({ length: count }, (_, i) => `/Volumes/${volume}/folder-${i}/book-${i}.csv`);
}

describe('drive queue', () => {
    it('has at most two calls out on a silent drive, and one when nobody waits for them', () => {
        const files = on_volume('Share', 10);
        for (const file of files) void calls.ask(file, true);
        expect(calls.made).toEqual([files[0]]);
        for (const file of files) void calls.ask(`${file}.load`);
        // The checks are first in line, and none of them may take the second place.
        expect(calls.made).toEqual([files[0]]);
        expect(drive_calls_out()).toBe(1);

        const loads = on_volume('Other', 10);
        for (const file of loads) void calls.ask(file);
        expect(calls.made).toEqual([files[0], loads[0]]);
    });

    it('lets a second load past the first on a drive in use alone', () => {
        const files = on_volume('Share', 10);
        for (const file of files) void calls.ask(file);
        expect(calls.made).toEqual(files.slice(0, 2));
    });

    it('leaves a thread free with two drives silent', async () => {
        for (const file of on_volume('One', 10)) void calls.ask(file);
        for (const file of on_volume('Two', 10)) void calls.ask(file);
        expect(drive_calls_out()).toBeLessThan(THREADS);

        const local = path.join(os.homedir(), 'local.csv');
        const answered = calls.ask(local);
        calls.answer(local);
        await expect(answered).resolves.toBe(local);
    });

    it('makes the calls on one file in order, each after the last has answered', async () => {
        const file = '/Volumes/Share/book.csv';
        const stamp = calls.ask(file, true, 'stamp');
        const read = calls.ask(file, false, 'read');
        expect(calls.made).toEqual(['stamp']);
        calls.answer('stamp');
        await stamp;
        await vi.waitFor(() => expect(calls.made).toEqual(['stamp', 'read']));
        calls.answer('read');
        await read;
    });

    it('keeps a file behind its own calls when its drive is learned meanwhile', async () => {
        // The folder names no volume, so until something answers it is its own drive.
        const [first, second] = ['/odd-mount/first.csv', '/odd-mount/second.csv'];
        const checked = calls.ask(first, true, 'first');
        void calls.ask(second, true, 'stamp');
        note_device(first, { dev: OTHER_DEVICE });
        void calls.ask(second, false, 'read');
        expect(calls.made).toEqual(['first']);
        calls.answer('first');
        await checked;
        await vi.waitFor(() => expect(calls.made).toEqual(['first', 'stamp']));
    });

    it('goes on counting a named volume as one drive once its device is learned', () => {
        const files = on_volume('Share', 6);
        for (const file of files.slice(0, 3)) void calls.ask(file);
        for (const file of files) note_device(file, { dev: OTHER_DEVICE });
        for (const file of files.slice(3)) void calls.ask(file);
        expect(calls.made).toEqual(files.slice(0, 2));
    });

    it('tells one drive by its device number, whatever its folders are called', () => {
        const files = ['/srv/a/one.csv', '/data/b/two.csv', '/opt/c/three.csv'];
        for (const file of files) note_device(file, { dev: BigInt(OTHER_DEVICE) });
        for (const file of files) void calls.ask(file, true);
        expect(calls.made).toEqual([files[0]]);
        // A file not seen yet is taken to be where its folder is.
        void calls.ask('/opt/c/four.csv', true);
        expect(calls.made).toEqual([files[0]]);
    });

    it('does not ration the app\'s own disk, but lets no call past the file\'s earlier ones', async () => {
        const [stamped, ...others] = Array.from(
            { length: 6 }, (_, i) => path.join(os.homedir(), 'tables', `book-${i}.csv`),
        );
        // Nothing has answered yet, so these take turns.
        const asked = calls.ask(stamped, true, 'asked');
        void calls.ask(stamped, true, 'stamp');
        for (const file of [stamped, ...others]) note_device(file, fs.statSync(os.homedir()));
        void calls.ask(stamped, false, 'read');
        expect(calls.made).toEqual(['asked']);
        for (const file of others) void calls.ask(file, true);
        expect(calls.made).toEqual(['asked', ...others]);
        for (const name of others) calls.answer(name);
        calls.answer('asked');
        await asked;
        await vi.waitFor(() => expect(calls.made.at(-1)).toBe('stamp'));
        calls.answer('stamp');
        await vi.waitFor(() => expect(calls.made.at(-1)).toBe('read'));
    });

    it('allows a synchronous call only on the app\'s own disk or a drive with nothing out', () => {
        const file = '/Volumes/Unheard/book.csv';
        expect(may_block_on(file)).toBe(true);
        void calls.ask('/Volumes/Unheard/other/book.csv');
        expect(may_block_on(file)).toBe(false);
        note_device(file, fs.statSync(os.homedir()));
        expect(may_block_on(file)).toBe(true);
        note_device('/Volumes/Known/book.csv', { dev: OTHER_DEVICE });
        expect(may_block_on('/Volumes/Known/book.csv')).toBe(false);
    });

    it('goes past a call that never comes back, the same file\'s included', async () => {
        vi.useFakeTimers();
        const [lost, ...rest] = on_volume('Share', 4);
        void calls.ask(lost, true, 'lost');
        const again = calls.ask(lost, true, 'again');
        for (const file of rest) void calls.ask(file, true);
        await vi.advanceTimersByTimeAsync(OVERDUE_MS - 1);
        expect(calls.made).toEqual(['lost']);
        await vi.advanceTimersByTimeAsync(1000);
        expect(calls.made).toEqual(['lost', 'again']);
        // The drive works again: the second place serves the rest, one by one.
        calls.answer('again');
        await again;
        await vi.advanceTimersByTimeAsync(0);
        expect(calls.made).toEqual(['lost', 'again', rest[0]]);
        expect(drive_calls_out()).toBe(2);
    });

    describe('before the process exits', () => {
        // Stopping is for good, so each test stops a queue of its own.
        beforeEach(() => { vi.resetModules(); });

        it('makes no further call, and sees one that is on its way back', async () => {
            const queue = await import('../drive-queue');
            const made: string[] = [];
            let answer!: () => void;
            const first = queue.on_drive('/Volumes/Share/a.csv', () => {
                made.push('first');
                return new Promise<void>((resolve) => { answer = resolve; });
            });
            void queue.on_drive('/Volumes/Share/a.csv', async () => { made.push('second'); });
            const stopping = queue.stop_drive_calls(60_000);
            answer();
            await first;
            await expect(stopping).resolves.toBe(false);
            void queue.on_drive('/Volumes/Share/b.csv', async () => { made.push('third'); });
            expect(made).toEqual(['first']);
        });

        it('does not wait for a drive that is silent', async () => {
            const queue = await import('../drive-queue');
            void queue.on_drive('/Volumes/Dead/a.csv', () => new Promise(() => {}));
            await expect(queue.stop_drive_calls(20)).resolves.toBe(true);
        });
    });

    it('gives the place back when a call fails', async () => {
        const file = '/Volumes/Share/book.csv';
        await expect(on_drive(file, () => Promise.reject(new Error('gone')))).rejects.toThrow('gone');
        await expect(on_drive(file, () => { throw new Error('at once'); })).rejects.toThrow('at once');
        await vi.waitFor(() => expect(drive_calls_out()).toBe(0));
        void calls.ask(file);
        expect(calls.made).toEqual([file]);
    });
});
