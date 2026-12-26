import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drive_calls_out, OVERDUE_MS } from '../../src/drive-queue';
import { ration_drives } from '../../src/drives';
import { open_sqlite_file_state_store } from '../../src/sqlite-file-state-persistence';
import { SqliteTestDatabase } from '../../src/test/helpers/sqlite-test-database';
import { ask_drive, gone_files, wait_for_drive } from '../main/drive-answers';
import { open_dialog_directory } from '../main/open-dialog-directory';
import { check_compare_path, checks_for_submit, unique_completion } from '../main/compare-path-complete';
import { PreviousWindows } from '../main/window-restoration';

/** Files under `/Volumes/Dead` are on a drive that answers only when told to. */
const DEAD = '/Volumes/Dead';
const dead = vi.hoisted(() => ({
    held: [] as Array<{ file: string; answer: (stat: object) => void; fail: (code: string) => void }>,
    sync: [] as string[],
}));

vi.mock('../../src/mount-points', () => ({ read_mount_points: () => ['/', '/Volumes/Dead'] }));

vi.mock('fs', async (import_original) => {
    const actual = await import_original<typeof import('fs')>();
    const stat = (file: string, ...rest: never[]) => String(file).startsWith('/Volumes/Dead')
        ? new Promise((resolve, reject) => dead.held.push({
            file,
            answer: resolve,
            fail: (code) => reject(Object.assign(new Error(code), { code })),
        }))
        : (actual.promises.stat as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    const synchronous = Object.fromEntries((['statSync', 'readdirSync', 'readlinkSync'] as const).map(
        (name) => [name, (file: string, ...rest: never[]) => {
            if (String(file).startsWith('/Volumes/Dead')) dead.sync.push(`${name} ${file}`);
            return (actual[name] as (...args: unknown[]) => unknown)(file, ...rest);
        }],
    ));
    const mocked = { ...synchronous, promises: { ...actual.promises, stat } };
    return { ...actual, default: { ...actual, ...mocked }, ...mocked };
});

ration_drives();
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

describe('submitting a comparison', () => {
    const is_supported = (file: string) => file.endsWith('.csv');
    const check = (file: string) => check_compare_path(file, os.homedir(), dir, is_supported, false);

    it('goes on when a drive the dialog has heard from does not answer in time', async () => {
        const local = local_file('local.csv');
        expect(await checks_for_submit({ original: local, modified: `${DEAD}/slow.csv` }, check, is_supported))
            .toEqual({ usable: true, checks: { original: await check(local), modified: undefined } });
        expect((await checks_for_submit({ original: local, modified: `${DEAD}/slow.txt` }, check, is_supported)).usable)
            .toBe(false);
    });

    it('stops at a file that has gone away since, without listing its folder', async () => {
        const list = vi.spyOn(fs.promises, 'readdir').mockReturnValue(new Promise(() => {}));
        const checked = checks_for_submit({ original: local_file('local.csv'), modified: `${DEAD}/gone.csv` }, check, is_supported);
        await vi.waitFor(() => expect(dead.held).toHaveLength(1));
        dead.held.shift()!.fail('ENOENT');
        const { usable, checks } = await checked;
        expect(usable).toBe(false);
        expect(checks.modified).toMatchObject({ exists: false });
        expect(list).not.toHaveBeenCalled();
        list.mockRestore();
    });
});

it('completes a folder from names alone, so that no drive is asked about every entry', async () => {
    fs.mkdirSync(path.join(dir, 'reports'));
    const list = vi.spyOn(fs.promises, 'readdir');
    expect(await unique_completion(path.join(dir, 'rep'))).toBe(path.join(dir, 'reports') + path.sep);
    // Where a drive does not say what each entry is, asking for types makes Node stat them all.
    expect(list.mock.calls).toEqual([[dir]]);
    list.mockRestore();
});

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

    it('does not ask a silent drive the same thing twice', async () => {
        const files = Array.from({ length: 8 }, (_, i) => `${DEAD}/book-${i}.csv`);
        for (let refresh = 0; refresh < 3; refresh += 1) await gone_files(files);
        expect(dead.held.map(({ file }) => file)).toEqual(files.slice(0, 2));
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

    it('asks again about a file once the first question is lost', async () => {
        const clock = vi.spyOn(Date, 'now');
        try {
            const file = `${DEAD}/lost.csv`;
            await expect(ask_drive(file)).resolves.toBe('silent');
            await expect(ask_drive(file)).resolves.toBe('silent');
            expect(dead.held).toHaveLength(1);
            clock.mockReturnValue(Date.now() + OVERDUE_MS);
            // The new question waits behind the lost one, and only one ever does.
            const asked = [wait_for_drive(file), wait_for_drive(file)];
            expect(asked[0]).toBe(asked[1]);
            expect(dead.held).toHaveLength(1);
            dead.held.splice(0)[0].fail('ETIMEDOUT');
            await vi.waitFor(() => expect(dead.held).toHaveLength(1));
            dead.held.splice(0)[0].answer({ isFile: () => true });
            await expect(asked[0]).resolves.toMatchObject({ isFile: expect.any(Function) });
        } finally {
            clock.mockRestore();
        }
    });

    it('starts the file dialog elsewhere when the remembered folder does not answer', async () => {
        await expect(open_dialog_directory(DEAD)).resolves.toBeUndefined();
        await expect(open_dialog_directory(dir, `${DEAD}/near.csv`)).resolves.toBe(dir);
    });
});

describe('checking a path typed into the Compare dialog', () => {
    const check = (candidate: string) =>
        check_compare_path(candidate, dir, dir, (file) => file.endsWith('.csv'));

    it('says what the drive says of a file, a folder, a prefix and nothing', async () => {
        const here = local_file('here.csv');
        await expect(check(here)).resolves
            .toEqual({ exists: true, supported: true, extension: 'csv' });
        await expect(check('~/here.csv')).resolves.toMatchObject({ exists: true });
        await expect(check('here.csv')).resolves.toMatchObject({ exists: true });
        await expect(check(dir)).resolves.toMatchObject({ exists: false, isDirectory: true });
        await expect(check(path.join(dir, 'he'))).resolves
            .toMatchObject({ exists: false, completion: here });
        const none = await check(path.join(dir, 'nothing.csv'));
        expect(none).toEqual({ exists: false, supported: true, extension: 'csv' });
        await expect(check('')).resolves.not.toHaveProperty('isDirectory');
    });

    it.each([
        ['a file', (is: 'file' | 'folder') => is === 'file', { exists: true }],
        ['a folder', (is: 'file' | 'folder') => is === 'folder', { exists: false, isDirectory: true }],
        ['nothing', undefined, { exists: false }],
    ])('has no verdict while the drive is silent, then the right one for %s', async (_what, is, verdict) => {
        const checked = check(`${DEAD}/book.csv`);
        const settled = vi.fn();
        void checked.then(settled);
        // `ask_drive` asks the same thing, and has lost patience by the time it returns.
        await expect(ask_drive(`${DEAD}/book.csv`)).resolves.toBe('silent');
        expect(settled).not.toHaveBeenCalled();
        expect(dead.held).toHaveLength(1);
        const [{ answer, fail }] = dead.held.splice(0);
        if (is) answer({ isFile: () => is('file'), isDirectory: () => is('folder') });
        else fail('ENOENT');
        await expect(checked).resolves.toEqual({ supported: true, extension: 'csv', ...verdict });
    });
});

describe('reopening the previous session', () => {
    it('keeps the order, leaves out what is gone, and keeps a file whose drive is silent', async () => {
        const [first, last] = [local_file('first.csv'), local_file('last.csv')];
        const silent = `${DEAD}/silent.csv`;
        const opened: string[] = [];
        const windows = new PreviousWindows(() => true, (file) => opened.push(file));
        await windows.reopen([first, path.join(dir, 'gone.csv'), silent, last]);
        expect(opened).toEqual([first, silent, last]);
        expect(windows.waiting).toEqual([]);
    });

    it('opens a file that answers without waiting for a later silent one', async () => {
        const first = local_file('first.csv');
        const rest = [`${DEAD}/silent.csv`, local_file('last.csv')];
        // What a quit in the middle still has to save.
        const left_at_open: (readonly string[])[] = [];
        const windows = new PreviousWindows(() => true, () => left_at_open.push(windows.waiting));
        await windows.reopen([first, ...rest]);
        expect(left_at_open).toEqual([rest, rest.slice(1), []]);
    });

    it.each([
        ['the file being asked about', 0], ['a later file', 1],
    ])('leaves out %s when it is opened meanwhile, so that it stays closed once closed', async (_which, index) => {
        const files = [`${DEAD}/silent.csv`, ...['first.csv', 'second.csv', 'third.csv'].map(local_file)];
        const opened: string[] = [];
        const windows = new PreviousWindows(() => true, (file) => {
            opened.push(file);
            if (file === files[2]) windows.leave_out([files[3]]);
        });
        const reopened = windows.reopen(files);
        await vi.waitFor(() => expect(dead.held).toHaveLength(1));
        windows.leave_out([files[index]]);
        const rest = files.filter((_file, at) => at !== index);
        expect(windows.waiting).toEqual(rest);
        await reopened;
        expect(opened).toEqual(rest.slice(0, 2));
        expect(windows.waiting).toEqual([]);
    });

    it('stops for a quit, and goes on when the quit is refused', async () => {
        const files = ['first.csv', 'second.csv', 'third.csv'].map(local_file);
        const opened: string[] = [];
        let quitting = false;
        const windows = new PreviousWindows(() => !quitting, (file) => {
            opened.push(file);
            quitting = opened.length === 1;
        });
        await windows.reopen(files);
        expect(opened).toEqual(files.slice(0, 1));
        // What the quit saves, had it gone through.
        expect(windows.waiting).toEqual(files.slice(1));
        quitting = false;
        // Refused twice in a row, as impatient clicks do: no file is opened twice.
        await Promise.all([windows.resume(), windows.resume()]);
        expect(opened).toEqual(files);
        expect(windows.waiting).toEqual([]);
    });
});

it('lists the stored files though a drive is silent, and calls none of its files missing', async () => {
    const database = new SqliteTestDatabase(path.join(dir, 'state', 'file-state.sqlite3'));
    const held: (() => void)[] = [];
    const { store, maintenance, close } = await open_sqlite_file_state_store(database.databasePath, database.options, undefined, {
        fileExists: (file) => new Promise((resolve) => {
            if (file.startsWith(DEAD)) held.push(() => resolve(true));
            else resolve(false);
        }),
    });
    const files = Array.from({ length: 60 }, (_, index) => `${index % 2 ? DEAD : dir}/${index}.csv`);
    for (const file of files) await store.compare_and_set(file, 0, { activeSheetIndex: 0 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const listing = maintenance.inspect();
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(3_000);
    const { entries } = await listing;
    expect(entries.map(({ path: file, isMissing }) => [file, isMissing]))
        .toEqual(files.map((file) => [file, !file.startsWith(DEAD)]).sort());
    // Asked about a few of its files, and then about no more.
    expect(held.length).toBeLessThan(16);
    vi.useRealTimers();
    const asked = held.length;
    await vi.waitFor(() => {
        for (const answer of held) answer();
        expect(drive_calls_out()).toBe(0);
    });
    // Nor once the drive answers again.
    expect(held.length).toBe(asked);
    await close();
    await database.close();
});
