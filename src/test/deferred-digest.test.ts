/**
 * A large Parquet or .dta file is shown from a few reads, and its digest is
 * read behind the rows. Until it is known nothing may take it as the stored
 * one, or as another; once it is, the file's stored state is what an open that
 * waited for it would have left.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeDta } from 'dta-parser-1.1';
import type * as vscode from 'vscode';
import { FileDtaDataSource } from '../data-source/file-dta-source';
import { SourceFile } from '../data-source/source-file';
import type { ViewerHost } from '../host-ports';
import { open_sqlite_file_state_store } from '../sqlite-file-state-persistence';
import type { AuthorityFileStateStore } from '../state';
import {
    transform_schema_for_sheet,
    type HostMessage,
    type PerFileState,
    type WebviewMessage,
} from '../types';
import { attach_viewer, profile_for, type ViewerControllerOptions } from '../viewer-controller';
import { page_cells } from './helpers/row-page';
import { fake_viewer_host } from './mocks/host-ports';
import * as vscode_mock from './mocks/vscode';

/** Bytes read of files asynchronously, as digests are and rows are not. */
const io = vi.hoisted(() => ({ digest_bytes: 0 }));
vi.mock('node:fs', async (import_original) => {
    const real = await import_original<typeof import('node:fs')>();
    const read = ((fd: number, into: Uint8Array, at: number, length: number, position: number, done: (error: Error | null, n: number) => void) => {
        real.read(fd, into, at, length, position, (error, n) => {
            io.digest_bytes += n;
            done(error, n);
        });
    }) as unknown as typeof real.read;
    return { ...real, read, default: { ...real, read } };
});

const ROWS = 2_300;

/** Over the 4 MiB from which a digest is deferred, in few rows. Column `id` starts at `base`. */
function table(base: number, rows = ROWS): Uint8Array {
    return writeDta({
        variables: [
            { name: 'id', type: 'double', values: Float64Array.from({ length: rows }, (_, row) => base + row) },
            { name: 'note', type: 'str2000', values: Array.from({ length: rows }, (_, row) => `note ${row} `.padEnd(2_000, '-')) },
        ],
    });
}
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

let first: Uint8Array;
let second: Uint8Array;
let directory: string;
beforeAll(() => {
    first = table(0);
    second = table(1_000_000);
    expect(first.length).toBeGreaterThan(4 * 1024 * 1024);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-deferred-digest-'));
});
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((yes) => { resolve = yes; });
    return { promise, resolve };
}

type Snapshot = Extract<HostMessage, { type: 'workbookSnapshot' }>['snapshot'];

let files = 0;
const closing: (() => void)[] = [];
beforeEach(() => vscode_mock.__reset());
afterEach(() => {
    for (const close of closing.splice(0)) close();
    vi.restoreAllMocks();
});

function new_file(bytes: Uint8Array): string {
    const file = path.join(directory, `rows-${files += 1}.dta`);
    fs.writeFileSync(file, bytes);
    return file;
}

async function new_store(): Promise<AuthorityFileStateStore> {
    const file = path.join(fs.mkdtempSync(path.join(directory, 'state-')), 'file-state.sqlite3');
    const opened = await open_sqlite_file_state_store(file, {
        identity: { productKind: 'desktop', databaseId: 'deferred-digest', storageEnvironmentId: 'test' },
        migration: { appliedAtMs: 100, appVersion: '1.0.0' },
        clientKind: 'deferred-digest-test',
        clientVersion: '1.0.0',
        timeoutMs: 0,
    });
    closing.push(() => { void opened.close(); });
    return opened.store;
}

/** Write over `file` in place, as another program saving it. */
function overwrite(file: string, bytes: Uint8Array): void {
    const fd = fs.openSync(file, 'r+');
    try {
        fs.writeSync(fd, bytes, 0, bytes.length, 0);
        fs.ftruncateSync(fd, bytes.length);
    } finally {
        fs.closeSync(fd);
    }
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(file, later, later);
}

interface HeldDigest {
    /** Resolves once it is being read. */
    release(): Promise<void>;
    cancelled(): boolean;
}

/** Hold every digest read until `release`d. */
function hold_digests(): HeldDigest[] {
    const original = FileDtaDataSource.prototype.read_digest;
    const held: HeldDigest[] = [];
    vi.spyOn(FileDtaDataSource.prototype, 'read_digest').mockImplementation(async function (
        this: FileDtaDataSource, is_cancelled,
    ) {
        const gate = deferred();
        const reading = deferred();
        held.push({
            release: () => { gate.resolve(); return reading.promise; },
            cancelled: is_cancelled,
        });
        await gate.promise;
        const read = original.call(this, is_cancelled);
        reading.resolve();
        return read;
    });
    return held;
}

/** Hold the next commit of a digest: `begun` once it is under way, until `end`ed. */
function hold_commit(store: AuthorityFileStateStore): { begun: Promise<void>; end(): void } {
    const gate = deferred();
    const begun = deferred();
    const finalize = store.finalize_authority_transaction.bind(store);
    vi.spyOn(store, 'finalize_authority_transaction').mockImplementationOnce(async (...args) => {
        begun.resolve();
        await gate.promise;
        return finalize(...args);
    });
    return { begun: begun.promise, end: gate.resolve };
}

/** Hold the next write of a file's stored state: `begun` once it is under way, until `end`ed. */
function hold_write(store: AuthorityFileStateStore): { begun: Promise<void>; end(): void } {
    const gate = deferred();
    const begun = deferred();
    const compare_and_set = store.compare_and_set.bind(store);
    vi.spyOn(store, 'compare_and_set').mockImplementationOnce(async (...args) => {
        begun.resolve();
        await gate.promise;
        return compare_and_set(...args);
    });
    return { begun: begun.promise, end: gate.resolve };
}

async function open(file: string, store: AuthorityFileStateStore, options: ViewerControllerOptions = {}) {
    const host: ViewerHost = {
        ...fake_viewer_host,
        fs: {
            ...fake_viewer_host.fs,
            stat: async (uri) => {
                const { size, mtime } = await fs.promises.stat(uri.fsPath);
                return { size, mtime: mtime.getTime() };
            },
            read_file: (uri) => fs.promises.readFile(uri.fsPath),
        },
    };
    const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
    const controller = attach_viewer(
        panel as unknown as Parameters<typeof attach_viewer>[0],
        vscode_mock.Uri.file(file) as unknown as vscode.Uri,
        store,
        profile_for(file, host.config),
        host,
        options,
    );
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        panel.dispose();
        controller.dispose();
    };
    closing.push(close);
    const messages = () => panel.__messages as HostMessage[];
    const snapshots = (): Snapshot[] => messages().flatMap((message) =>
        message.type === 'workbookSnapshot' ? [message.snapshot] : []);
    const latest = () => snapshots().at(-1)!;
    /** The snapshot the window shows, which its choices name: the last one it `applied`. */
    let shown!: Snapshot;
    const applied = () => {
        shown = latest();
        return panel.__receive({ type: 'snapshotApplied', identity: shown.identity, disposition: 'applied' });
    };
    let requests = 0;
    const answer = async <T extends HostMessage['type']>(type: T, request_id: string) => {
        const found = () => messages().find((message) => message.type === type
            && (message as { requestId?: string }).requestId === request_id);
        await vi.waitFor(() => expect(found()).toBeDefined(), { timeout: 10_000 });
        return found() as Extract<HostMessage, { type: T }>;
    };
    await panel.__receive({ type: 'ready' });
    await vi.waitFor(() => expect(snapshots().length).toBeGreaterThan(0), { timeout: 10_000 });
    await applied();
    return {
        panel, close, snapshots, latest, applied, messages, answer,
        shown: () => shown,
        authority: () => store.read_authority(file),
        state: async () => (await store.read(file)).state as PerFileState,
        async id_of_row(row: number): Promise<string | null | undefined> {
            const requestId = `rows-${requests += 1}`;
            await panel.__receive({
                type: 'requestRows', sheetIndex: 0, startRow: row, count: 1, requestId, generation: latest().generation,
            });
            return page_cells((await answer('rowData', requestId)).rows)[0]?.[0]?.raw;
        },
        /** Sort by `id`, as the grid asks; resolves with the host's answer. */
        sort(direction: 'asc' | 'desc') {
            const requestId = `sort-${requests += 1}`;
            const { generation, sourceGeneration, meta } = latest();
            const received = panel.__receive({
                type: 'setTransform', sheetIndex: 0, requestId, generation, sourceGeneration, intent: 'user',
                state: {
                    sort: [{ colIndex: 0, direction }], filters: [],
                    schema: transform_schema_for_sheet(meta.sheets[0]!),
                },
            });
            return { received, requestId };
        },
        /** Highlight the first cell; resolves with the host's answer. */
        async highlight() {
            const requestId = `highlight-${requests += 1}`;
            await panel.__receive({ ...CHOICES['a highlight']![0](shown), requestId } as WebviewMessage);
            return answer('cellHighlightsChanged', requestId);
        },
        digest_stored: () => vi.waitFor(async () => expect((await store.read_authority(file)).physicalDigest)
            .toBe(sha256(fs.readFileSync(file))), { timeout: 10_000 }),
        /** Let a held digest be read, after the first rows as in a window. */
        async read_digest(hold: HeldDigest): Promise<void> {
            await hold.release();
            await this.id_of_row(0);
        },
        fire: () => vscode_mock.__getActiveWatchers()[0]!.__fireChange(),
    };
}

type Viewer = Awaited<ReturnType<typeof open>>;

/**
 * Everything a window asks to have stored, as it sends it against the rows it
 * shows, and what is stored then.
 */
const CHOICES: Record<string, [(shown: Snapshot) => WebviewMessage, Partial<PerFileState>]> = {
    'a hidden column': [({ identity, sourceGeneration, meta }) => ({
        type: 'setColumnVisibility', sheetIndex: 0, sheetName: meta.sheets[0]!.name, requestId: 'choice',
        state: { hiddenColumns: [1], schema: transform_schema_for_sheet(meta.sheets[0]!) },
        sourceGeneration, snapshotIdentity: identity,
    }), { columnVisibility: [expect.objectContaining({ hiddenColumns: [1] })] }],
    'the place of its tabs': [({ identity, sourceGeneration, state }) => ({
        type: 'stateChanged', state: { ...state, tabOrientation: 'vertical' } as PerFileState,
        sourceGeneration, snapshotIdentity: identity,
    }), { tabOrientation: 'vertical' }],
    'a highlight': [({ identity, generation, sourceGeneration, meta }) => ({
        type: 'applyCellHighlights', sheetIndex: 0, sheetName: meta.sheets[0]!.name, requestId: 'choice',
        selection: { displayRows: [{ start: 0, end: 0 }], sourceColumns: [0] }, mutation: { type: 'set', color: 'yellow' },
        generation, sourceGeneration, snapshotIdentity: identity,
    }), { cellHighlights: expect.objectContaining({
        sheets: [expect.objectContaining({ cells: { '0:0': 'yellow' } })],
    }) }],
    'a column width': [({ sourceGeneration, meta }) => ({
        type: 'setColumnWidths', requestId: 'choice', sourceGeneration,
        sheets: [{ sheetIndex: 0, sheetName: meta.sheets[0]!.name, widths: [{ column: 0, width: 222 }] }],
    }), { columnWidths: [{ 0: 222 }] }],
    'a row height': [({ generation, sourceGeneration }) => ({
        type: 'setRowHeights', requestId: 'choice', sheetIndex: 0, rows: [{ start: 2, end: 2 }], height: 60,
        generation, sourceGeneration,
    }), { rowHeights: [{ 2: 60 }] }],
    'a row height undone': [({ sourceGeneration, meta }) => ({
        type: 'setSourceRowHeights', requestId: 'choice', sheetIndex: 0, sheetName: meta.sheets[0]!.name,
        sourceGeneration, rows: [{ start: 3, end: 3, height: 70 }],
    }), { rowHeights: [{ 3: 70 }] }],
    'a sort': [({ generation, sourceGeneration, meta }) => ({
        type: 'setTransform', sheetIndex: 0, requestId: 'choice', generation, sourceGeneration, intent: 'user',
        state: {
            sort: [{ colIndex: 0, direction: 'desc' }], filters: [],
            schema: transform_schema_for_sheet(meta.sheets[0]!),
        },
    }), { transforms: [expect.objectContaining({ sort: [{ colIndex: 0, direction: 'desc' }] })] }],
};
const choices = Object.keys(CHOICES);
/** Make a choice in the window; resolves once the host has dealt with it. */
const choose = (viewer: Viewer, choice: string) => viewer.panel.__receive(CHOICES[choice]![0](viewer.shown()));

/** Open `file` and close it again once its digest is stored, and `use` is through; the state it leaves. */
async function open_once(
    file: string, store: AuthorityFileStateStore, use?: (viewer: Viewer) => Promise<void>,
): Promise<PerFileState> {
    const viewer = await open(file, store);
    await viewer.id_of_row(0);
    await viewer.digest_stored();
    await use?.(viewer);
    viewer.close();
    return viewer.state();
}

describe('a large file shown before its digest is read', () => {
    it('is shown, with its first rows, before any of it is read for the digest', async () => {
        io.digest_bytes = 0;
        const viewer = await open(new_file(first), await new_store());
        expect(io.digest_bytes).toBe(0);
        expect(await viewer.id_of_row(0)).toBe('0');
        expect(io.digest_bytes).toBe(0);
        await vi.waitFor(async () => expect((await viewer.authority()).physicalDigest).toBe(sha256(first)), { timeout: 10_000 });
        expect(io.digest_bytes).toBe(first.length);
    });

    it('serves rows with none of the digest read, and stores what waiting for it would have', async () => {
        const held = hold_digests();
        const store = await new_store();
        const viewer = await open(new_file(first), store);
        expect(await viewer.id_of_row(ROWS - 1)).toBe(String(ROWS - 1));
        expect((await viewer.authority()).physicalDigest).toBeUndefined();
        expect(held).toHaveLength(1);

        await viewer.read_digest(held[0]!);
        await vi.waitFor(async () => expect(await viewer.authority()).toMatchObject({
            physicalDigest: sha256(first), physicalRevision: 1, authorityRevision: 1,
        }), { timeout: 10_000 });
    });

    it('tells the window nothing when a new file gets its revision', async () => {
        const held = hold_digests();
        const viewer = await open(new_file(first), await new_store());
        await viewer.read_digest(held[0]!);
        await viewer.digest_stored();
        expect(await viewer.authority()).toMatchObject({ authorityRevision: 1, physicalRevision: 1 });
        await choose(viewer, 'a hidden column');
        // The choice's own delivery is the first, and the rows are the ones shown.
        const [shown, after] = viewer.snapshots();
        expect(viewer.snapshots()).toHaveLength(2);
        expect(after).toMatchObject({
            generation: shown!.generation, sourceGeneration: shown!.sourceGeneration,
            identity: { authority: shown!.identity.authority, sourceBasis: shown!.identity.sourceBasis },
            state: { columnVisibility: [{ hiddenColumns: [1] }] },
        });
    });

    it('sends nothing more for a file that is as it was when last open', async () => {
        const store = await new_store();
        const file = new_file(first);
        await open_once(file, store);
        const before = await store.read_authority(file);
        const held = hold_digests();
        const viewer = await open(file, store);
        await viewer.read_digest(held[0]!);
        await vi.waitFor(async () => expect((await viewer.authority()).commitSequence)
            .toBe(before.commitSequence + 1), { timeout: 10_000 });
        expect(await viewer.authority()).toEqual({ ...before, commitSequence: before.commitSequence + 1 });
        await viewer.id_of_row(5);
        expect(viewer.snapshots()).toHaveLength(1);
    });

    it('moves the revision of a file changed since it was last open', async () => {
        const store = await new_store();
        const file = new_file(first);
        await open_once(file, store);
        overwrite(file, second);
        const viewer = await open(file, store);
        expect(await viewer.id_of_row(0)).toBe('1000000');
        await vi.waitFor(async () => expect(await viewer.authority()).toMatchObject({
            physicalDigest: sha256(second), physicalRevision: 2,
        }), { timeout: 10_000 });
        expect(viewer.snapshots()).toHaveLength(1);
    });

    it('leaves a changed file the state it had, and what is chosen before its digest is known', async () => {
        const store = await new_store();
        const file = new_file(first);
        await open_once(file, store, async (viewer) => { await choose(viewer, 'a column width'); });
        overwrite(file, second);
        const held = hold_digests();
        const viewer = await open(file, store);
        await choose(viewer, 'the place of its tabs');
        await viewer.read_digest(held[0]!);
        await viewer.digest_stored();
        await choose(viewer, 'a hidden column');
        expect(await viewer.state()).toMatchObject({
            ...CHOICES['a column width']![1], ...CHOICES['the place of its tabs']![1], ...CHOICES['a hidden column']![1],
        });
    });

    it('waits for the digest of a small file, and of a comparison', async () => {
        const held = hold_digests();
        const small = await open(new_file(table(0, 100)), await new_store());
        expect((await small.authority()).physicalDigest).toBeDefined();
        const compared = await open(new_file(first), await new_store(), {
            compare: { originalUri: vscode_mock.Uri.file(new_file(second)) } as ViewerControllerOptions['compare'],
        });
        expect((await compared.authority()).physicalDigest).toBe(sha256(first));
        expect(held).toHaveLength(0);
    });
});

describe('state written while the digest is read', () => {
    it('keeps a sort made before the digest, whose commit waits for the sort', async () => {
        const held = hold_digests();
        const store = await new_store();
        const write = hold_write(store);
        const finalize = vi.spyOn(store, 'finalize_authority_transaction');
        const viewer = await open(new_file(first), store);
        const digest = vi.spyOn(SourceFile.prototype, 'read_digest');
        const sort = viewer.sort('desc');
        await write.begun;

        await viewer.read_digest(held[0]!);
        await digest.mock.results[0]!.value;
        // Everything the read's end leads to has run: only the sort is left.
        await viewer.id_of_row(3);
        expect(finalize).not.toHaveBeenCalled();

        write.end();
        await sort.received;
        await viewer.digest_stored();
        expect(await viewer.state()).toMatchObject(CHOICES['a sort']![1]);
    });

    it.each(choices)('stores %s chosen while the digest is committed', async (choice) => {
        const held = hold_digests();
        const store = await new_store();
        const commit = hold_commit(store);
        const viewer = await open(new_file(first), store);
        await viewer.read_digest(held[0]!);
        await commit.begun;
        const chosen = choose(viewer, choice);
        // Rows do not wait for the commit.
        expect(await viewer.id_of_row(7)).toBe('7');
        commit.end();
        await chosen;
        expect(await viewer.state()).toMatchObject(CHOICES[choice]![1]);
    });

    it.each(choices)('stores %s chosen after the commit, by a window told nothing of it', async (choice) => {
        const held = hold_digests();
        const viewer = await open(new_file(first), await new_store());
        await viewer.read_digest(held[0]!);
        await viewer.digest_stored();
        // By now a snapshot would have been sent, and not been applied yet.
        await viewer.id_of_row(3);
        await choose(viewer, choice);
        expect(await viewer.state()).toMatchObject(CHOICES[choice]![1]);
    });

    it.each(['a sort', 'a highlight'])('stores nothing of %s sent by a page that reloads during the commit', async (choice) => {
        const held = hold_digests();
        const store = await new_store();
        const viewer = await open(new_file(first), store);
        const commit = hold_commit(store);
        await viewer.read_digest(held[0]!);
        await commit.begun;
        const chosen = choose(viewer, choice);
        await viewer.panel.__receive({ type: 'ready' });
        await viewer.applied();
        commit.end();
        await chosen;
        await viewer.digest_stored();
        const stored = await viewer.state();
        expect(stored.transforms ?? []).toEqual([]);
        expect(stored.cellHighlights).toBeUndefined();
    });

    it('clears the highlights of a changed file while its digest is committed, and after', async () => {
        const store = await new_store();
        const file = new_file(first);
        await open_once(file, store, async (viewer) => { await choose(viewer, 'a highlight'); });
        overwrite(file, second);
        const held = hold_digests();
        const commit = hold_commit(store);
        const viewer = await open(file, store);
        const clear = () => {
            const { generation, sourceGeneration, identity } = viewer.shown();
            return viewer.panel.__receive({
                type: 'clearAllCellHighlights', requestId: 'clear', generation, sourceGeneration, snapshotIdentity: identity,
            });
        };
        await viewer.read_digest(held[0]!);
        await commit.begun;
        const cleared = clear();
        commit.end();
        await cleared;
        expect((await viewer.state()).cellHighlights).toBeUndefined();
        await choose(viewer, 'a highlight');
        expect((await viewer.state()).cellHighlights).toBeDefined();
        await clear();
        expect((await viewer.state()).cellHighlights).toBeUndefined();
    });

    it.each([
        ['never seen before', false],
        ['opened before', true],
    ])('says that a highlight on a file %s has to wait for its digest', async (_when, seen) => {
        const store = await new_store();
        const file = new_file(first);
        if (seen) await open_once(file, store);
        const held = hold_digests();
        const viewer = await open(file, store);
        const refused = await viewer.highlight();
        expect(refused.error).toContain('once Table Viewer has read the whole file');
        expect((await viewer.state()).cellHighlights).toBeUndefined();
        await viewer.read_digest(held[0]!);
        await viewer.digest_stored();
        await vi.waitFor(async () => expect((await viewer.highlight()).error).toBeUndefined(), { timeout: 10_000 });
        expect(await viewer.state()).toMatchObject(CHOICES['a highlight']![1]);
        // The window drops an answer that names another revision than its rows'.
        const { physicalRevision } = viewer.shown().identity.sourceBasis;
        expect([refused.physicalRevision, (await viewer.highlight()).physicalRevision])
            .toEqual([physicalRevision, physicalRevision]);
    });
});

describe('a file that changes while its digest is read', () => {
    it.each([
        ['written in place', (file: string) => overwrite(file, second)],
        ['replaced by another', (file: string) => {
            fs.writeFileSync(`${file}.new`, second);
            fs.renameSync(`${file}.new`, file);
        }],
    ])('is loaded again when the read ends, %s', async (_how, change) => {
        const held = hold_digests();
        const file = new_file(first);
        const viewer = await open(file, await new_store());
        expect(await viewer.id_of_row(0)).toBe('0');
        change(file);
        void held[0]!.release();
        await vi.waitFor(() => expect(viewer.latest().sourceGeneration).toBe(2), { timeout: 10_000 });
        await viewer.applied();
        expect(await viewer.id_of_row(0)).toBe('1000000');
        expect((await viewer.authority()).physicalDigest).toBe(sha256(second));
        // The load after it read the file whole, as any reload does.
        expect(held).toHaveLength(1);
    });

    it('is loaded again at once when a row is read, and its digest is not', async () => {
        const held = hold_digests();
        const file = new_file(first);
        const viewer = await open(file, await new_store());
        overwrite(file, second);
        await viewer.id_of_row(1_500);
        await vi.waitFor(() => expect(viewer.latest().sourceGeneration).toBe(2), { timeout: 10_000 });
        expect(held[0]!.cancelled()).toBe(true);
        void held[0]!.release();
        expect((await viewer.authority()).physicalDigest).toBe(sha256(second));
    });

    it('is loaded again at once when a watcher reports it', async () => {
        const held = hold_digests();
        const file = new_file(first);
        const viewer = await open(file, await new_store());
        overwrite(file, second);
        await viewer.fire();
        await vi.waitFor(() => expect(viewer.latest().sourceGeneration).toBe(2), { timeout: 10_000 });
        expect(held[0]!.cancelled()).toBe(true);
    });

    it('is loaded again at once when a link to it names another of the same size and time', async () => {
        const held = hold_digests();
        const [old, next] = [new_file(first), new_file(second)];
        for (const file of [old, next]) fs.utimesSync(file, 1_000, 1_000);
        const link = `${old}.link.dta`;
        fs.symlinkSync(old, link);
        const viewer = await open(link, await new_store());
        fs.unlinkSync(link);
        fs.symlinkSync(next, link);
        // The drive of the old one may be silent, which would stop the app.
        const looked = vi.spyOn(FileDtaDataSource.prototype, 'file_changed');
        const opens = vi.spyOn(FileDtaDataSource, 'open_observed');
        await viewer.fire();
        await vi.waitFor(() => expect(opens).toHaveBeenCalled(), { timeout: 10_000 });
        expect(looked).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(viewer.latest().sourceGeneration).toBe(2), { timeout: 10_000 });
        expect(held[0]!.cancelled()).toBe(true);
        await viewer.applied();
        expect(await viewer.id_of_row(0)).toBe('1000000');
    });

    it('says so when it cannot be loaded again', async () => {
        const held = hold_digests();
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const file = new_file(first);
        const requestClose = vi.fn();
        const viewer = await open(file, await new_store(), { requestClose });
        fs.rmSync(file);
        void held[0]!.release();
        await vi.waitFor(() => expect(error).toHaveBeenCalled(), { timeout: 10_000 });
        // The rows read before stay up, as in any failed reload.
        expect(requestClose).not.toHaveBeenCalled();
        expect(viewer.snapshots()).toHaveLength(1);
    });
});

describe('a refresh while the digest is read', () => {
    it('waits for it when the file is the one shown, and then keeps the source', async () => {
        const held = hold_digests();
        const viewer = await open(new_file(first), await new_store());
        const opens = vi.spyOn(FileDtaDataSource, 'open_observed');
        const refreshed = viewer.fire();
        await viewer.id_of_row(0);
        expect(opens).not.toHaveBeenCalled();
        await viewer.read_digest(held[0]!);
        await refreshed;
        await vi.waitFor(() => expect(opens).toHaveBeenCalledOnce(), { timeout: 10_000 });
        await vi.waitFor(async () => expect((await viewer.authority()).commitSequence).toBeGreaterThanOrEqual(1));
        await viewer.applied();
        expect(await viewer.id_of_row(1)).toBe('1');
        expect(viewer.latest().sourceGeneration).toBe(1);
    });
});

describe('closing the window', () => {
    it('stops the read, and stores no digest, but keeps a sort', async () => {
        const held = hold_digests();
        const store = await new_store();
        const file = new_file(first);
        const viewer = await open(file, store);
        await choose(viewer, 'a sort');
        const finalize = vi.spyOn(store, 'finalize_authority_transaction');
        viewer.close();
        expect(held[0]!.cancelled()).toBe(true);
        void held[0]!.release();
        await vi.waitFor(() => expect(vi.mocked(FileDtaDataSource.prototype.read_digest).mock.settledResults[0]?.type)
            .toBe('rejected'));
        expect(finalize).not.toHaveBeenCalled();
        expect((await store.read_authority(file)).physicalDigest).toBeUndefined();
        expect((await open(file, store)).latest().state).toMatchObject(CHOICES['a sort']![1]);
    });
});

describe('two windows on one file', () => {
    const comparison = (): ViewerControllerOptions => ({
        compare: { originalUri: vscode_mock.Uri.file(new_file(first)) } as ViewerControllerOptions['compare'],
    });

    /** The first is shown before its digest is read, and the second waits for it. */
    async function open_two() {
        const held = hold_digests();
        const store = await new_store();
        const file = new_file(first);
        const two = { store, held, a: await open(file, store), b: await open(file, store) };
        expect(held).toHaveLength(1);
        return two;
    }

    it('both end under its one revision', async () => {
        const { held, a, b } = await open_two();
        await b.digest_stored();
        await a.read_digest(held[0]!);
        await vi.waitFor(async () => expect((await a.highlight()).error).toBeUndefined(), { timeout: 10_000 });
        expect(await a.authority()).toMatchObject({ physicalRevision: 1, physicalDigest: sha256(first) });
        expect(await a.state()).toMatchObject(CHOICES['a highlight']![1]);
    });

    it.each(choices)('stores %s chosen in one after the digest of the other', async (choice) => {
        const { held, a, b } = await open_two();
        await a.read_digest(held[0]!);
        await a.digest_stored();
        await choose(b, choice);
        expect(await b.state()).toMatchObject(CHOICES[choice]![1]);
    });

    describe.each([['before', false], ['after', true]])('one opened %s its digest is read', (_when, digested) => it.each([
        ['a link to another file', (file: string) => {
            fs.rmSync(file);
            fs.symlinkSync(new_file(second), file);
        }],
        ['in another folder of the same name', (file: string) => {
            fs.renameSync(path.dirname(file), `${path.dirname(file)}.old`);
            fs.mkdirSync(path.dirname(file));
            fs.writeFileSync(file, second);
        }],
        ['another file renamed over it', (file: string) => {
            fs.writeFileSync(`${file}.new`, second);
            fs.renameSync(`${file}.new`, file);
        }],
        ['written in place', (file: string) => overwrite(file, second)],
    ])('marks nothing on the rows of another file, which its path names by now: %s', async (_how, change) => {
        const store = await new_store();
        const file = path.join(fs.mkdtempSync(path.join(directory, 'folder-')), 'rows', 'rows.dta');
        fs.mkdirSync(path.dirname(file));
        fs.symlinkSync(new_file(first), file);
        if (!digested) hold_digests();
        const a = await open(file, store);
        if (digested) {
            await a.id_of_row(0);
            await a.digest_stored();
            hold_digests();
        }
        change(file);
        const b = await open(file, store);
        expect(await b.id_of_row(0)).toBe('1000000');
        // The first window has not heard of the change, and shows the rows it had.
        expect((await a.highlight()).error).toBeDefined();
        await choose(a, 'a row height');
        const { cellHighlights, rowHeights } = await a.state();
        expect({ cellHighlights, rowHeights }).toEqual({ cellHighlights: undefined, rowHeights: undefined });
    }));

    it('leaves the digest of a changed file in place of one read before the change', async () => {
        const held = hold_digests();
        const store = await new_store();
        const file = new_file(first);
        const a = await open(file, store);
        const write = hold_write(store);
        const sort = a.sort('desc');
        await write.begun;
        const digest = vi.spyOn(SourceFile.prototype, 'read_digest');
        await a.read_digest(held[0]!);
        await digest.mock.results[0]!.value;
        // The digest is known to be the file's, and waits for the sort to be committed.
        overwrite(file, second);
        const opening = open(file, store, comparison());
        write.end();
        await sort.received;
        const b = await opening;
        const changed = await b.authority();
        expect(changed.physicalDigest).toBe(sha256(second));

        // The first window loads the file it finds changed.
        await vi.waitFor(() => expect(a.latest().sourceGeneration).toBe(2), { timeout: 10_000 });
        await a.applied();
        expect(await a.id_of_row(0)).toBe('1000000');
        expect(await a.authority()).toMatchObject({
            physicalDigest: changed.physicalDigest, physicalRevision: changed.physicalRevision,
        });
        await choose(b, 'a hidden column');
        expect(await b.state()).toMatchObject(CHOICES['a hidden column']![1]);
    });

    it('keeps a sort under way in one when the other reads the digest', async () => {
        const { store, held, a, b } = await open_two();
        const write = hold_write(store);
        const finalize = vi.spyOn(store, 'finalize_authority_transaction');
        const digest = vi.spyOn(SourceFile.prototype, 'read_digest');
        const sort = b.sort('desc');
        await write.begun;
        await a.read_digest(held[0]!);
        await digest.mock.results[0]!.value;
        await a.id_of_row(3);
        expect(finalize).not.toHaveBeenCalled();
        write.end();
        await sort.received;
        await a.digest_stored();
        expect(await b.state()).toMatchObject(CHOICES['a sort']![1]);
    });

    it.each([
        ['a window', () => ({})],
        ['a comparison', comparison],
    ])('keeps a sort being computed in one when %s of the file opens', async (_other, options) => {
        hold_digests();
        const store = await new_store();
        const file = new_file(first);
        const a = await open(file, store);
        const begun = deferred();
        const gate = deferred();
        const read_columns = FileDtaDataSource.prototype.read_raw_columns_async;
        vi.spyOn(FileDtaDataSource.prototype, 'read_raw_columns_async').mockImplementationOnce(async function (
            this: FileDtaDataSource, ...args
        ) {
            begun.resolve();
            await gate.promise;
            return read_columns.apply(this, args);
        });
        const digested = vi.spyOn(FileDtaDataSource, 'open_observed');
        const sort = a.sort('desc');
        await begun.promise;
        const opening = open(file, store, options());
        await vi.waitFor(() => expect(digested).toHaveBeenCalled());
        await digested.mock.results[0]!.value;
        expect(await a.id_of_row(0)).toBe('0');
        gate.resolve();
        await sort.received;
        await opening;
        expect(await a.state()).toMatchObject(CHOICES['a sort']![1]);
    });

    it('marks nothing on a file whose digest is not read, when its path names one stored before again', async () => {
        const store = await new_store();
        const file = new_file(second);
        await open_once(file, store);
        const name = (bytes: Uint8Array) => {
            fs.writeFileSync(`${file}.new`, bytes);
            fs.renameSync(`${file}.new`, file);
        };
        name(first);
        const held = hold_digests();
        const a = await open(file, store);
        expect(await a.id_of_row(0)).toBe('0');
        name(second);
        const b = await open(file, store);
        expect((await a.highlight()).error).toBeDefined();
        await a.read_digest(held[0]!);
        await vi.waitFor(() => expect(a.latest().sourceGeneration).toBe(2), { timeout: 10_000 });
        expect((await b.state()).cellHighlights).toBeUndefined();
    });

    it.each(choices)('stores nothing of %s made on a file whose path names one stored before again', async (choice) => {
        const store = await new_store();
        const file = new_file(second);
        await open_once(file, store);
        const name = (bytes: Uint8Array) => {
            fs.writeFileSync(`${file}.new`, bytes);
            fs.renameSync(`${file}.new`, file);
        };
        name(first);
        const held = hold_digests();
        const a = await open(file, store);
        expect(await a.id_of_row(0)).toBe('0');
        name(second);
        const b = await open(file, store);
        const before = await b.state();
        await choose(a, choice);
        expect(await b.state()).toEqual(before);
        await vi.waitFor(() => expect(a.latest().sourceGeneration).toBe(2), { timeout: 10_000 });
        expect(await a.id_of_row(0)).toBe('1000000');
        void held[0]!.release();
        // Shown again, the file takes what is chosen.
        await a.applied();
        await choose(a, choice);
        expect(await b.state()).toMatchObject(CHOICES[choice]![1]);
    });

    it('marks nothing on a file that the path stopped naming while another window read the next', async () => {
        const held = hold_digests();
        const store = await new_store();
        const file = new_file(first);
        const next = new_file(second);
        // Nothing but its name tells the next file from this one.
        fs.utimesSync(file, 1_000, 1_000);
        fs.utimesSync(next, 1_000, 1_000);
        const begun = deferred();
        const gate = deferred();
        const read = store.read.bind(store);
        // The first window's last look at the file is done, and it is about to show it.
        vi.spyOn(store, 'read').mockImplementationOnce(read).mockImplementationOnce(async (...args) => {
            begun.resolve();
            await gate.promise;
            return read(...args);
        });
        const opening = open(file, store);
        await begun.promise;
        fs.renameSync(next, file);
        const b = await open(file, store);
        expect(await b.id_of_row(0)).toBe('1000000');
        gate.resolve();
        const a = await opening;
        expect((await a.highlight()).error).toBeDefined();
        void held[0]!.release();
        await vi.waitFor(() => expect(a.latest().sourceGeneration).toBe(2), { timeout: 10_000 });
        expect(await a.id_of_row(0)).toBe('1000000');
        expect((await b.state()).cellHighlights).toBeUndefined();
    });

    it.each(['the other marks', 'it is refused a mark on'])(
        'shows no highlight on a file that the path stopped naming, of the file %s', async (how) => {
            const store = await new_store();
            const file = new_file(first);
            const next = new_file(second);
            const link = `${file}.link.dta`;
            // The next file's digest is the one stored for the path.
            fs.symlinkSync(next, link);
            await open_once(link, store);
            const name = (target: string) => {
                fs.unlinkSync(link);
                fs.symlinkSync(target, link);
            };
            name(file);
            const held = hold_digests();
            const a = await open(link, store);
            expect(await a.id_of_row(0)).toBe('0');
            name(next);
            const b = await open(link, store);
            expect(await b.id_of_row(0)).toBe('1000000');
            const highlights = () => a.messages().flatMap((message) =>
                message.type === 'cellHighlightsChanged' && message.sourceGeneration === 1 ? [message.state] : []);
            expect((await b.highlight()).error).toBeUndefined();
            if (how === 'it is refused a mark on') {
                expect(await a.highlight()).toMatchObject({ error: expect.any(String), state: undefined });
            }
            await vi.waitFor(() => expect(a.latest().sourceGeneration).toBe(2), { timeout: 10_000 });
            expect(highlights().filter((state) => state !== undefined)).toEqual([]);
            await a.applied();
            expect(await a.id_of_row(0)).toBe('1000000');
            expect(a.latest().state.cellHighlights).toMatchObject(CHOICES['a highlight']![1].cellHighlights!);
            void held[0]?.release();
        }, 15_000,
    );

    it('shows in one, still without its digest, what is highlighted in the other', async () => {
        const { a, b } = await open_two();
        const opens = vi.spyOn(FileDtaDataSource, 'open_observed');
        expect((await b.highlight()).error).toBeUndefined();
        await vi.waitFor(() => expect(a.messages().at(-1)).toMatchObject({
            type: 'cellHighlightsChanged', state: CHOICES['a highlight']![1].cellHighlights,
            physicalRevision: a.shown().identity.sourceBasis.physicalRevision,
        }));
        expect(opens).not.toHaveBeenCalled();
    });
});
