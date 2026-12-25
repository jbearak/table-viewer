import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { node_file_system_port } from '../main/desktop-host-ports';
import { drive_calls_out, on_drive, OVERDUE_MS } from '../../src/drive-queue';
import { file_refresh_watch_identity } from '../../src/file-refresh-watcher';
import { NodeFileRefreshWatcherFactory } from '../../src/node-file-refresh-watcher';

/**
 * A folder that stands for a network drive: its files carry another device
 * number, every call on it is counted, and while it is silent its
 * asynchronous calls stay out until it answers. `fs.watch` reports only what a
 * test fires by hand.
 */
const share = vi.hoisted(() => ({
    root: '',
    silent: false,
    /** Asynchronous calls that wait for the drive to answer. */
    held: [] as Array<{ name: string; file: string; answer: () => void }>,
    /** Every asynchronous call, in the order made. */
    calls: [] as string[],
    /** Synchronous calls: each would have stopped the main thread. */
    sync: [] as string[],
    listeners: [] as Array<(event_type: string, filename: string) => void>,
}));

vi.mock('fs', async (import_original) => {
    const actual = await import_original<typeof import('fs')>();
    const on_share = (file: unknown) => share.root !== '' && String(file).startsWith(share.root);
    const from_share = <T>(stat: T): T => Object.assign(stat as object, {
        dev: typeof (stat as { dev: unknown }).dev === 'bigint' ? 987_654n : 987_654,
    }) as T;
    const asynchronous = (name: 'stat' | 'open') => async (file: string, ...rest: never[]) => {
        const call = actual.promises[name] as (...args: unknown[]) => Promise<unknown>;
        if (!on_share(file)) return call(file, ...rest);
        share.calls.push(`${name} ${file.slice(share.root.length + 1)}`);
        if (share.silent) {
            await new Promise<void>((answer) => share.held.push({ name, file, answer }));
        }
        const result = await call(file, ...rest);
        return name === 'stat' ? from_share(result) : result;
    };
    const statSync = (file: string, ...rest: never[]) => {
        const stat = (actual.statSync as (...args: unknown[]) => fs.Stats)(file, ...rest);
        if (!on_share(file)) return stat;
        share.sync.push(`statSync ${file}`);
        return from_share(stat);
    };
    const watch = (directory: string, listener: (event_type: string, filename: string) => void) => {
        if (on_share(directory)) share.sync.push(`watch ${directory}`);
        share.listeners.push(listener);
        return Object.assign(new EventEmitter(), {
            close: () => { share.listeners = share.listeners.filter((each) => each !== listener); },
        });
    };
    const mocked = {
        statSync,
        watch,
        promises: { ...actual.promises, stat: asynchronous('stat'), open: asynchronous('open') },
    };
    return { ...actual, default: { ...actual, ...mocked }, ...mocked };
});

const POLL_MS = 10;
const WAIT = { timeout: 5000, interval: 10 };
const cleanups: Array<() => void> = [];
let temp_dir: string;

beforeEach(() => {
    temp_dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-silent-drive-')));
    share.root = path.join(temp_dir, 'share');
    fs.mkdirSync(share.root);
});

afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0)) cleanup();
    answer();
    await vi.waitFor(() => expect(drive_calls_out()).toBe(0), WAIT);
    Object.assign(share, { root: '', silent: false, held: [], calls: [], sync: [], listeners: [] });
    fs.rmSync(temp_dir, { recursive: true, force: true });
});

/** The drive works again, and answers all it was asked. */
function answer(): void {
    share.silent = false;
    for (const { answer: release } of share.held.splice(0)) release();
}

function share_file(name: string, content = 'a,b\n1,2\n'): string {
    const file = path.join(share.root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
}

function watch(file: string): string[] {
    const watcher = new NodeFileRefreshWatcherFactory({ poll_interval_ms: POLL_MS })
        .create(file_refresh_watch_identity(file));
    cleanups.push(() => watcher.dispose());
    const events: string[] = [];
    watcher.on_event((kind) => events.push(kind));
    return events;
}

/** Watch as the desktop app does: the drive is asked about the file first. */
function open(file: string): string[] {
    void on_drive(file, () => fs.promises.stat(file), true).catch(() => {});
    return watch(file);
}

function fire_native(event_type: 'change' | 'rename', file: string): void {
    for (const listener of [...share.listeners]) listener(event_type, path.basename(file));
}

/** A poll of `file` has been made and answered since the call. */
async function polled_again(file: string): Promise<void> {
    const name = `stat ${file.slice(share.root.length + 1)}`;
    const count = () => share.calls.filter((call) => call === name).length;
    // Two more: the first may have been made already, the second follows its answer.
    const target = count() + 2;
    await vi.waitFor(() => expect(count()).toBeGreaterThanOrEqual(target), WAIT);
}

const resource = (file: string) => file_refresh_watch_identity(file).uri;

describe('watching files on a drive that stops answering', () => {
    it('holds one thread for ten watched files, and a local file still reads', async () => {
        const files = Array.from({ length: 10 }, (_, i) => share_file(`folder-${i}/book.csv`));
        files.forEach(open);
        for (const file of files) await polled_again(file);

        share.silent = true;
        await vi.waitFor(() => expect(share.held).toHaveLength(1), WAIT);
        // Late native events, and the reloads a person asks for, on every window.
        for (const file of files) fire_native('change', file);
        const loads = files.map((file) => node_file_system_port.stat(resource(file)));
        const local = path.join(temp_dir, 'local.csv');
        fs.writeFileSync(local, 'local');
        await expect(node_file_system_port.stat(resource(local))).resolves.toMatchObject({ size: 5 });
        await expect(node_file_system_port.read_file(resource(local)))
            .resolves.toEqual(Buffer.from('local'));
        expect(share.held).toHaveLength(1);

        answer();
        await expect(Promise.all(loads)).resolves.toHaveLength(10);
    });

    it('opens and watches a silent drive\'s file without a synchronous call on it', async () => {
        const file = share_file('book.csv');
        share.silent = true;
        const events = open(file);
        await vi.waitFor(() => expect(share.held).toHaveLength(1), WAIT);
        expect(share.sync).toEqual([]);

        answer();
        await polled_again(file);
        // Now that it answers promptly, native events are worth having.
        expect(share.sync).toEqual([`watch ${share.root}`]);
        fs.writeFileSync(file, 'changed');
        await vi.waitFor(() => expect(events).toEqual(['change']), WAIT);
        fire_native('rename', file);
        await vi.waitFor(() => expect(events).toEqual(['change', 'create']), WAIT);
        expect(share.sync).toHaveLength(1);
    });

    it('reports a change made while the drive was silent, once', async () => {
        const file = share_file('book.csv');
        const events = open(file);
        await polled_again(file);
        share.silent = true;
        await vi.waitFor(() => expect(share.held).toHaveLength(1), WAIT);
        fs.writeFileSync(file, 'changed while away');
        answer();
        await vi.waitFor(() => expect(events).toEqual(['change']), WAIT);
        await polled_again(file);
        expect(events).toEqual(['change']);
    });

    it('reports a file deleted and then recreated on such a drive', async () => {
        const file = share_file('book.csv');
        const events = open(file);
        await polled_again(file);
        fs.rmSync(file);
        await vi.waitFor(() => expect(events).toEqual(['delete']), WAIT);
        share_file('book.csv', 'made anew');
        await vi.waitFor(() => expect(events).toEqual(['delete', 'create']), WAIT);
    });

    it('stamps a file before its first load reads it', async () => {
        const file = share_file('book.csv');
        share.silent = true;
        const events = open(file);
        const loaded = node_file_system_port.stat(resource(file))
            .then(() => node_file_system_port.read_file(resource(file)));
        // The question asked on opening, then the watcher's stamp, then the load:
        // each made only once the one before has answered.
        for (const made of [1, 2, 3]) {
            await vi.waitFor(() => expect(share.held).toHaveLength(made), WAIT);
            expect(share.calls).toHaveLength(made);
            if (made < 3) share.held[made - 1].answer();
        }
        // Between the stamp and the load's read: the load sees it, and since it
        // might not have, the poll reports it.
        fs.writeFileSync(file, 'after the stamp');
        answer();
        await expect(loaded).resolves.toEqual(Buffer.from('after the stamp'));
        await vi.waitFor(() => expect(events).toEqual(['change']), WAIT);
    });

    it('reports a native event with a stamp taken before the reload, and not again', async () => {
        const file = share_file('book.csv');
        const events = open(file);
        await polled_again(file);
        await vi.waitFor(() => expect(share.listeners).toHaveLength(1), WAIT);
        const reads: string[] = [];
        fs.writeFileSync(file, 'PK');
        fire_native('change', file);
        fire_native('change', file);
        await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), WAIT);
        reads.push(String(await node_file_system_port.read_file(resource(file))));
        expect(reads).toEqual(['PK']);
        await polled_again(file);
        const reported = events.length;
        // The poll may have seen the write before the event did; no more than that.
        expect(reported).toBeLessThanOrEqual(2);
        await polled_again(file);
        expect(events).toHaveLength(reported);
        fs.appendFileSync(file, ' and the rest');
        await vi.waitFor(() => expect(events).toHaveLength(reported + 1), WAIT);
    });

    it('reports a change it cannot place when the first stamp was overdue', async () => {
        const file = share_file('book.csv');
        share.silent = true;
        const events = open(file);
        const clock = vi.spyOn(Date, 'now');
        for (const made of [1, 2]) {
            await vi.waitFor(() => expect(share.held).toHaveLength(made), WAIT);
            // The queue may have let a load past the stamp by now, so nobody can
            // say whether that load saw what the stamp did.
            const late = performance.timeOrigin + performance.now() + made * 2 * OVERDUE_MS;
            clock.mockImplementation(() => late + performance.now());
            if (made < 2) share.held[0].answer();
        }
        answer();
        await vi.waitFor(() => expect(events).toEqual(['change']), WAIT);
        await polled_again(file);
        expect(events).toEqual(['change']);
    });

    it('reports nothing after dispose, however late the drive answers', async () => {
        const file = share_file('book.csv');
        const events = open(file);
        await polled_again(file);
        share.silent = true;
        await vi.waitFor(() => expect(share.held).toHaveLength(1), WAIT);
        fire_native('change', file);
        for (const cleanup of cleanups.splice(0)) cleanup();
        fs.writeFileSync(file, 'changed');
        answer();
        await vi.waitFor(() => expect(drive_calls_out()).toBe(0), WAIT);
        expect(events).toEqual([]);
    });
});
