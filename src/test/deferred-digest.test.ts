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
import { transform_schema_for_sheet, type HostMessage, type PerFileState } from '../types';
import { attach_viewer, profile_for, type ViewerControllerOptions } from '../viewer-controller';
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
    const applied = () => panel.__receive({
        type: 'snapshotApplied', identity: latest().identity, disposition: 'applied',
    });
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
        authority: () => store.read_authority(file),
        state: async () => (await store.read(file)).state as PerFileState,
        async id_of_row(row: number): Promise<string | null | undefined> {
            const requestId = `rows-${requests += 1}`;
            await panel.__receive({
                type: 'requestRows', sheetIndex: 0, startRow: row, count: 1, requestId, generation: latest().generation,
            });
            return (await answer('rowData', requestId)).rows[0]?.[0]?.raw;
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
        /** Let a held digest be read, after the first rows as in a window. */
        async read_digest(hold: HeldDigest): Promise<void> {
            await hold.release();
            await this.id_of_row(0);
        },
        fire: () => vscode_mock.__getActiveWatchers()[0]!.__fireChange(),
    };
}

/** Open `file` and close it again once its digest is stored. */
async function open_once(file: string, store: AuthorityFileStateStore): Promise<void> {
    const viewer = await open(file, store);
    await viewer.id_of_row(0);
    await vi.waitFor(async () => expect((await viewer.authority()).physicalDigest).toBeDefined(), { timeout: 10_000 });
    viewer.close();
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

    it('tells the window of the revision a new file gets, over the same rows', async () => {
        const held = hold_digests();
        const viewer = await open(new_file(first), await new_store());
        const shown = viewer.latest();
        expect(shown.identity.sourceBasis.physicalRevision).toBe(0);
        await viewer.read_digest(held[0]!);
        await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(2), { timeout: 10_000 });
        expect(viewer.latest()).toMatchObject({
            presentation: 'refresh', generation: shown.generation, sourceGeneration: shown.sourceGeneration,
            identity: { authority: { revision: 1 }, sourceBasis: { physicalRevision: 1 } },
        });
        await viewer.applied();
        // What the window asks under the new revision is stored.
        const sort = viewer.sort('desc');
        await sort.received;
        expect((await viewer.state()).transforms?.[0]?.sort).toEqual([{ colIndex: 0, direction: 'desc' }]);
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
        expect(viewer.latest().identity.sourceBasis.physicalRevision).toBe(2);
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
        const write = deferred();
        const writing = deferred();
        const compare_and_set = store.compare_and_set.bind(store);
        vi.spyOn(store, 'compare_and_set').mockImplementationOnce(async (...args) => {
            writing.resolve();
            await write.promise;
            return compare_and_set(...args);
        });
        const finalize = vi.spyOn(store, 'finalize_authority_transaction');
        const viewer = await open(new_file(first), store);
        const digest = vi.spyOn(SourceFile.prototype, 'read_digest');
        const sort = viewer.sort('desc');
        await writing.promise;

        await viewer.read_digest(held[0]!);
        await digest.mock.results[0]!.value;
        // Everything the read's end leads to has run: only the sort is left.
        await viewer.id_of_row(3);
        expect(finalize).not.toHaveBeenCalled();

        write.resolve();
        await sort.received;
        expect((await viewer.state()).transforms?.[0]?.sort).toEqual([{ colIndex: 0, direction: 'desc' }]);
        await vi.waitFor(async () => expect((await viewer.authority()).physicalDigest).toBe(sha256(first)), { timeout: 10_000 });
        expect((await viewer.state()).transforms?.[0]?.sort).toEqual([{ colIndex: 0, direction: 'desc' }]);
        await vi.waitFor(() => expect(viewer.snapshots().length).toBeGreaterThan(1));
        await viewer.applied();
        expect(await viewer.id_of_row(0)).toBe(String(ROWS - 1));
    });

    it('stores a sort that arrives during the commit under the revision it leads to', async () => {
        const held = hold_digests();
        const store = await new_store();
        const commit = deferred();
        const committing = deferred();
        const finalize = store.finalize_authority_transaction.bind(store);
        vi.spyOn(store, 'finalize_authority_transaction').mockImplementationOnce(async (...args) => {
            committing.resolve();
            await commit.promise;
            return finalize(...args);
        });
        const viewer = await open(new_file(first), store);
        await viewer.read_digest(held[0]!);
        await committing.promise;
        const sort = viewer.sort('desc');
        // Rows do not wait for the commit.
        expect(await viewer.id_of_row(7)).toBe('7');
        commit.resolve();
        await sort.received;
        expect((await viewer.authority()).physicalRevision).toBe(1);
        expect((await viewer.state()).transforms?.[0]?.sort).toEqual([{ colIndex: 0, direction: 'desc' }]);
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
    it('stops the read, and stores nothing', async () => {
        const held = hold_digests();
        const store = await new_store();
        const file = new_file(first);
        const viewer = await open(file, store);
        const finalize = vi.spyOn(store, 'finalize_authority_transaction');
        viewer.close();
        expect(held[0]!.cancelled()).toBe(true);
        void held[0]!.release();
        await vi.waitFor(() => expect(vi.mocked(FileDtaDataSource.prototype.read_digest).mock.settledResults[0]?.type)
            .toBe('rejected'));
        expect(finalize).not.toHaveBeenCalled();
        expect((await store.read_authority(file)).physicalDigest).toBeUndefined();
    });
});

describe('two windows on one file', () => {
    it('both end under its one revision', async () => {
        const held = hold_digests();
        const store = await new_store();
        const file = new_file(first);
        const [a, b] = [await open(file, store), await open(file, store)];
        await b.read_digest(held[1]!);
        await vi.waitFor(async () => expect((await b.authority()).physicalRevision).toBe(1), { timeout: 10_000 });
        await a.read_digest(held[0]!);
        await vi.waitFor(() => expect(a.latest().identity.sourceBasis.physicalRevision).toBe(1), { timeout: 10_000 });
        await a.applied();
        const sort = a.sort('desc');
        await sort.received;
        expect((await a.state()).transforms?.[0]?.sort).toEqual([{ colIndex: 0, direction: 'desc' }]);
        expect(await a.authority()).toMatchObject({ physicalRevision: 1, physicalDigest: sha256(first) });
    });
});
