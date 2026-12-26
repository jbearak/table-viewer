import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceFile } from '../data-source/source-file';
import { drive_calls_out } from '../drive-queue';
import { file_refresh_watch_identity } from '../file-refresh-watcher';
import { VscodeFileRefreshWatcherFactory } from '../vscode-file-refresh-watcher';
import * as vscode_mock from './mocks/vscode';

/** Files under `root` are on a mount of their own, and hang while `silent`. */
const share = vi.hoisted(() => ({
    root: '',
    silent: false,
    asked: [] as string[],
    held: [] as Array<() => void>,
    /** Times the list of mounts was read. */
    looked: 0,
}));

vi.mock('../mount-points', () => ({
    read_mount_points: () => {
        share.looked += 1;
        return ['/', share.root];
    },
}));

vi.mock('fs', async (import_original) => {
    const actual = await import_original<typeof import('fs')>();
    const stat = async (file: string, ...rest: never[]) => {
        if (share.silent) {
            share.asked.push(file);
            await new Promise<void>((answer) => share.held.push(answer));
        }
        return (actual.promises.stat as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    };
    const mocked = { promises: { ...actual.promises, stat } };
    return { ...actual, default: { ...actual, ...mocked }, ...mocked };
});

const POLL_MS = 10;
const WAIT = { timeout: 5000, interval: 10 };
const cleanups: Array<() => void> = [];

beforeEach(() => {
    vscode_mock.__reset();
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vscode-drives-')));
    Object.assign(share, { root, silent: false, asked: [], held: [], looked: 0 });
});

afterEach(() => {
    vi.restoreAllMocks();
    share.silent = false;
    for (const cleanup of cleanups.splice(0)) cleanup();
    for (const answer of share.held.splice(0)) answer();
    fs.rmSync(share.root, { recursive: true, force: true });
});

function share_file(name: string): string {
    const file = path.join(share.root, name);
    fs.writeFileSync(file, 'a,b\n1,2\n');
    return file;
}

function watch(file: string) {
    const watcher = new VscodeFileRefreshWatcherFactory({ poll_interval_ms: POLL_MS })
        .create(file_refresh_watch_identity(vscode_mock.Uri.file(file)));
    cleanups.push(() => watcher.dispose());
    const events: string[] = [];
    watcher.on_event((kind) => events.push(kind));
    return { events, vscode_watcher: vscode_mock.__getWatchers().at(-1)! };
}

describe('files on a network drive in VS Code', () => {
    it('are watched and hashed without a look at the list of mounts, or a turn', async () => {
        const files = Array.from({ length: 10 }, (_, i) => share_file(`book-${i}.csv`));
        const [{ events, vscode_watcher }] = files.map(watch);
        fs.writeFileSync(files[0], 'changed');
        void vscode_watcher.__fireChange();
        // The event is not held back for its stamp.
        expect(events).toEqual(['change']);

        share.silent = true;
        await vi.waitFor(() => expect(share.asked.slice().sort()).toEqual(files), WAIT);
        const fd = fs.openSync(files[1], 'r');
        const source = new SourceFile(fd, files[1], 'CSV', fs.fstatSync(fd));
        cleanups.push(() => source.close());
        await expect(source.observe(true, () => false)).resolves.toMatchObject({ size: 8 });
        expect(drive_calls_out()).toBe(0);
        expect(share.looked).toBe(0);
    });

    it('have a change reported by the poll that found it, however slow', async () => {
        const file = share_file('book.csv');
        const { events } = watch(file);
        share.silent = true;
        await vi.waitFor(() => expect(share.held).toHaveLength(1), WAIT);
        fs.writeFileSync(file, 'changed');
        const start = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => start + 60_000);
        // Still silent, so that no later poll can report it.
        share.held.splice(0)[0]();
        await vi.waitFor(() => expect(share.held).toHaveLength(1), WAIT);
        expect(events).toEqual(['change']);
    });
});
