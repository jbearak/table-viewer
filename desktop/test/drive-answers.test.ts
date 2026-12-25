import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drive_calls_out } from '../../src/drive-queue';
import { ask_drive, gone_files } from '../main/drive-answers';
import { open_dialog_directory } from '../main/open-dialog-directory';
import { reopen_windows } from '../main/window-restoration';

/** Files under `/Volumes/Dead` are on a drive that answers only when told to. */
const DEAD = '/Volumes/Dead';
const dead = vi.hoisted(() => ({
    held: [] as Array<{ file: string; fail: (code: string) => void }>,
    sync: [] as string[],
}));

vi.mock('fs', async (import_original) => {
    const actual = await import_original<typeof import('fs')>();
    const stat = (file: string, ...rest: never[]) => String(file).startsWith('/Volumes/Dead')
        ? new Promise((_resolve, reject) => dead.held.push({
            file,
            fail: (code) => reject(Object.assign(new Error(code), { code })),
        }))
        : (actual.promises.stat as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    const statSync = (file: string, ...rest: never[]) => {
        if (String(file).startsWith('/Volumes/Dead')) dead.sync.push(file);
        return (actual.statSync as (...args: unknown[]) => unknown)(file, ...rest);
    };
    const mocked = { statSync, promises: { ...actual.promises, stat } };
    return { ...actual, default: { ...actual, ...mocked }, ...mocked };
});

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-drive-answers-')); });
afterEach(async () => {
    vi.useRealTimers();
    // Answering one lets the next be asked.
    await vi.waitFor(() => {
        for (const { fail } of dead.held.splice(0)) fail('ETIMEDOUT');
        expect(drive_calls_out()).toBe(0);
    });
    expect(dead.sync).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
});

function local_file(name: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'a\n1\n');
    return file;
}

describe('asking a drive about a file', () => {
    it('tells a missing file from a drive that does not answer', async () => {
        const here = local_file('here.csv');
        const missing = path.join(dir, 'missing.csv');
        const gone = await gone_files([
            here, missing, path.join(missing, 'below.csv'), dir, `${DEAD}/a.csv`, `${DEAD}/b.csv`,
        ]);
        expect([...gone].sort()).toEqual([dir, missing, path.join(missing, 'below.csv')].sort());
    });

    it('takes an error of the drive for silence, not for a missing file', async () => {
        const answer = ask_drive(`${DEAD}/book.csv`);
        await vi.waitFor(() => expect(dead.held).toHaveLength(1));
        dead.held.splice(0)[0].fail('EHOSTDOWN');
        await expect(answer).resolves.toBe('silent');
    });

    it('has one question out however often a silent drive is asked', async () => {
        const files = Array.from({ length: 8 }, (_, i) => `${DEAD}/book-${i}.csv`);
        for (let refresh = 0; refresh < 3; refresh += 1) await gone_files(files);
        expect(dead.held.map(({ file }) => file)).toEqual([files[0]]);
        // Asking again queued nothing: one question per file is left to ask.
        const asked: string[] = [];
        await vi.waitFor(() => {
            for (const { file, fail } of dead.held.splice(0)) {
                asked.push(file);
                fail('ETIMEDOUT');
            }
            expect(drive_calls_out()).toBe(0);
        });
        expect(asked).toEqual(files);
    });

    it('starts the file dialog elsewhere when the remembered folder does not answer', async () => {
        await expect(open_dialog_directory(DEAD)).resolves.toBeUndefined();
        await expect(open_dialog_directory(dir, `${DEAD}/near.csv`)).resolves.toBe(dir);
    });
});

describe('reopening the previous session', () => {
    it('keeps the order, leaves out what is gone, and keeps a file whose drive is silent', async () => {
        const [first, last] = [local_file('first.csv'), local_file('last.csv')];
        const silent = `${DEAD}/silent.csv`;
        const waiting = [first, path.join(dir, 'gone.csv'), silent, last];
        const opened: string[] = [];
        await reopen_windows(waiting, (file) => opened.push(file));
        expect(opened).toEqual([first, silent, last]);
        expect(waiting).toEqual([]);
    });

    it('opens a file that answers without waiting for a later silent one', async () => {
        const first = local_file('first.csv');
        const rest = [`${DEAD}/silent.csv`, local_file('last.csv')];
        const waiting = [first, ...rest];
        // What a quit in the middle still has to save.
        const left_at_open: string[][] = [];
        await reopen_windows(waiting, () => left_at_open.push([...waiting]));
        expect(left_at_open).toEqual([rest, rest.slice(1), []]);
    });
});
