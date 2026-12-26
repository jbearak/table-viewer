// The controller while an .xlsx parses on another thread: the panel stays
// live for all of it, where a parse on this thread let nothing through.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { attach_viewer, profile_for, type ViewerController } from '../viewer-controller';
import { with_in_memory_authority_transactions } from '../state-authority';
import { content_digest } from '../content-digest';
import { page_rows_for_row_bytes } from '../data-source/row-text-weight';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { transform_schema_for_sheet, type HostMessage, type PerFileState, type WebviewMessage } from '../types';
import type { WorkbookSnapshot } from '../viewer-snapshot';
import type { XlsxWorkbookOpenerPort } from '../xlsx-workbook-opener';
import * as structure from '../xlsx-structural-observation';
import { read_xlsx_first_rows, xlsx_first_rows_signature } from '../xlsx-first-rows';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { page_cells } from './helpers/row-page';
import { versioned_state_store } from './helpers/versioned-state-store';
import { fake_viewer_host } from './mocks/host-ports';
import * as vscode_mock from './mocks/vscode';

const FILE = '/tmp/xlsx-open-off-thread.xlsx';
const ORIGINAL = '/tmp/xlsx-open-off-thread-original.xlsx';

const workbook = (...values: string[]) => build_fixture_xlsx({ sheets: [{ name: 'Data', body: `<sheetData>${
    values.map((value, index) => `<row r="${index + 1}"><c r="A${index + 1}" t="inlineStr"><is><t>${value}</t></is></c></row>`).join('')
}</sheetData>` }] });

/** Two worksheets, the first with more rows than are sent ahead. */
const LONG = 700;
const long_workbook = (name = 'n', last = '') => build_fixture_xlsx({ sheets: [
    { name: 'Data', body: `<dimension ref="A1:B${LONG}"/><sheetData>${Array.from({ length: LONG }, (_, index) =>
        `<row r="${index + 1}">${index + 1 === LONG ? last : ''}<c r="A${index + 1}" t="inlineStr"><is><t>${name}${index + 1}</t></is></c><c r="B${index + 1}"><v>${index * 7 % 100}</v></c></row>`,
    ).join('')}</sheetData>` },
    { name: 'Other', body: '<dimension ref="A1:A2"/><sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><v>2</v></c></row></sheetData>' },
] });

/** A worker each of whose parses waits to be let go; first rows, when asked for, go ahead of it. */
function held_opener() {
    const jobs: { raw: Uint8Array; signal: AbortSignal; firstRowsOf?: number; finish(): void; fail(error: Error): void }[] = [];
    let hold = false;
    const port: XlsxWorkbookOpenerPort = {
        async open(job, { signal, on_worker, on_first_rows } = {}) {
            on_worker?.();
            const first = job.firstRowsOf === undefined ? undefined : await read_xlsx_first_rows(job.raw, job.firstRowsOf);
            if (first !== undefined) on_first_rows!(first);
            await new Promise<void>((resolve, reject) => {
                jobs.push({ ...job, signal: signal!, finish: resolve, fail: reject });
                signal!.addEventListener('abort', () => reject(signal!.reason));
                if (!hold) resolve();
            });
            const source = await XlsxDataSource.create(job.raw);
            return {
                source,
                ...(job.structure ? { structure: structure.observe_xlsx_structure(job.raw) } : {}),
                ...(first !== undefined && xlsx_first_rows_signature(first) === xlsx_first_rows_signature({ ...first, source })
                    ? { firstRowsKept: true as const } : {}),
            };
        },
    };
    return { port, jobs, hold(next = true) { hold = next; } };
}

function attach(options: { compare?: boolean; opener?: ReturnType<typeof held_opener>; state?: PerFileState; bytes?: Uint8Array;
    store?: ReturnType<typeof versioned_state_store> } = {}) {
    const files = new Map([[FILE, { bytes: options.bytes ?? workbook('b', 'a', 'c'), mtime: 1 }], [ORIGINAL, { bytes: workbook('b'), mtime: 1 }]]);
    const file = files.get(FILE)!;
    const at = (resource: unknown) => files.get((resource as { fsPath: string }).fsPath)!;
    vscode_mock.__setStatImplementation(async (resource) => ({ size: at(resource).bytes.length, mtime: at(resource).mtime }));
    vscode_mock.__setReadFileImplementation(async (resource) => at(resource).bytes);
    vscode_mock.__setWriteFileImplementation(async (resource, content) => {
        at(resource).bytes = content;
        at(resource).mtime += 1;
    });
    const opener = options.opener ?? held_opener();
    const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
    const store = options.store ?? versioned_state_store({ excelFirstRowHeaders: { Data: 'off' }, ...options.state });
    const controller: ViewerController = attach_viewer(
        panel as unknown as Parameters<typeof attach_viewer>[0],
        vscode_mock.Uri.file(FILE) as unknown as vscode.Uri,
        with_in_memory_authority_transactions(store.store),
        profile_for(FILE),
        { ...fake_viewer_host, xlsxWorkbookOpener: opener.port },
        {
            structuralEditingEnabled: true,
            requestClose: () => panel.dispose(),
            ...(options.compare ? { compare: { originalUri: vscode_mock.Uri.file(ORIGINAL) as unknown as vscode.Uri } } : {}),
        } as Parameters<typeof attach_viewer>[5],
    );
    panel.onDidDispose(() => controller.dispose());
    const messages = () => panel.__messages as HostMessage[];
    const snapshots = () => messages().flatMap((message): WorkbookSnapshot[] =>
        message.type === 'workbookSnapshot' ? [message.snapshot] : []);
    const send = (message: WebviewMessage) => panel.__receive(message);
    return {
        file, files, opener, panel, controller, messages, snapshots, send, store,
        stored: () => store.get_state(FILE),
        applied: () => send({ type: 'snapshotApplied', identity: snapshots().at(-1)!.identity, disposition: 'applied' }),
        change(bytes: Uint8Array) {
            file.bytes = bytes;
            file.mtime += 1;
            return vscode_mock.__getActiveWatchers()[0]!.__fireChange();
        },
        /** The first column as the grid would show it now. */
        async column(request: string) {
            const { meta } = snapshots().at(-1)!;
            const { rowCount } = meta.sheets[0]!;
            const generation = messages().reduce((latest, message) =>
                message.type === 'workbookSnapshot' ? message.snapshot.generation
                    : message.type === 'transformInstalled' ? message.view.basis.generation : latest, 0);
            await send({ type: 'requestRows', sheetIndex: 0, startRow: 0, count: rowCount, requestId: request, generation });
            const answer = await vi.waitFor(() => {
                const found = messages().find((message) => message.type === 'rowData' && message.requestId === request);
                expect(found).toBeDefined();
                return found as Extract<HostMessage, { type: 'rowData' }>;
            });
            return page_cells(answer.rows).map((row) => row[0]?.raw);
        },
    };
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((settle) => { resolve = settle; });
    return { promise, resolve };
}

type Viewer = ReturnType<typeof attach>;
async function opened(options: Parameters<typeof attach>[0] = {}): Promise<Viewer> {
    const viewer = attach(options);
    await viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
    await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(1));
    await viewer.applied();
    return viewer;
}
const parsing = (viewer: Viewer, count: number) => vi.waitFor(() => expect(viewer.opener.jobs).toHaveLength(count));

describe('an .xlsx parsed off the main thread', () => {
    beforeEach(() => vscode_mock.__reset());
    afterEach(() => {
        for (const panel of vscode_mock.__getPanels()) panel.dispose();
        vi.restoreAllMocks();
    });

    it('opens with the structure the worker found, without scanning it again', async () => {
        const viewer = attach();
        viewer.opener.hold();
        const scans = vi.spyOn(structure, 'observe_xlsx_structure');
        void viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await parsing(viewer, 1);
        expect(viewer.snapshots()).toHaveLength(0);
        viewer.opener.jobs[0]!.finish();
        await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(1));
        expect(scans).toHaveBeenCalledTimes(1); // The held worker's own.
        expect(viewer.snapshots()[0]!.capabilities.structuralEditing!.sheets[0]).toMatchObject({ rows: { supported: true } });
    });

    it('stops the worker when the panel closes', async () => {
        const viewer = attach();
        viewer.opener.hold();
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const ready = viewer.send({ type: 'ready' });
        await parsing(viewer, 1);
        viewer.panel.dispose();
        expect(viewer.opener.jobs[0]!.signal.aborted).toBe(true);
        await ready;
        await viewer.controller.drain();
        expect(viewer.opener.jobs).toHaveLength(1);
        expect(error).not.toHaveBeenCalled();
    });

    it('stops the worker when the file changes again, and shows the newest bytes', async () => {
        const viewer = await opened();
        viewer.opener.hold();
        const first = viewer.change(workbook('older'));
        await parsing(viewer, 2);
        const second = viewer.change(workbook('newer'));
        await parsing(viewer, 3);
        expect(viewer.opener.jobs[1]!.signal.aborted).toBe(true);
        viewer.opener.jobs[2]!.finish();
        await Promise.all([first, second]);
        await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(2));
        await viewer.applied();
        expect(await viewer.column('after')).toEqual(['newer']);
    });

    it('parses a save once when its own watcher reports it during the parse', async () => {
        const viewer = await opened();
        await viewer.send({ type: 'requestEditSession', requestId: 'edit' });
        const { editSessionId } = viewer.messages().find((message) => message.type === 'editSessionResult') as { editSessionId: string };
        viewer.opener.hold();
        // A saved value would go over the open workbook. A formula takes a parse.
        const save = viewer.send({ type: 'saveCsv', operation: { editSessionId, saveRequestId: 'save', worksheets: [{
            sheetIndex: 0, sheetName: 'Data', edits: { '0:0': '=1+1' }, dirtyEdits: { '0:0': { value: '=1+1', base: 'b' } },
        }] } });
        await parsing(viewer, 2);
        const reads = vi.fn();
        const read = viewer.file.bytes;
        vscode_mock.__setReadFileImplementation(async () => { reads(); return read; });
        const watcher = vscode_mock.__getActiveWatchers()[0]!.__fireChange();
        // The report has read the file, found the save's own bytes and joined.
        await vi.waitFor(() => expect(reads).toHaveBeenCalled());
        await new Promise((resolve) => setImmediate(resolve));
        expect(viewer.opener.jobs[1]!.signal.aborted).toBe(false);
        viewer.opener.jobs[1]!.finish();
        await Promise.all([save, watcher]);
        await viewer.controller.drain();
        await vi.waitFor(() => expect(viewer.snapshots().at(-1)!.reason).toBe('save'));
        await viewer.applied();
        expect(viewer.opener.jobs).toHaveLength(2);
        expect(await viewer.column('saved')).toEqual(['2', 'a', 'c']);
    });

    it.each([
        ['begins an edit asked for while a save is parsed on what was saved', false],
        ['saves an edit begun before a save was parsed once that is on screen', true],
    ])('%s', async (_what, early) => {
        const viewer = await opened();
        const session = (requestId: string) => viewer.messages().find((message) => (
            message.type === 'editSessionResult' && message.requestId === requestId && message.granted
        )) as { editSessionId: string } | undefined;
        const save = (requestId: string, key: string, value: string, base: string) => viewer.send({
            type: 'saveCsv', operation: {
                editSessionId: session(requestId)!.editSessionId, saveRequestId: requestId, worksheets: [{
                    sheetIndex: 0, sheetName: 'Data', edits: { [key]: value }, dirtyEdits: { [key]: { value, base } },
                }],
            },
        });
        const results = () => viewer.messages().flatMap((message) => (message.type === 'saveResult' ? [message.success] : []));
        let read_back!: () => void;
        const gate = new Promise<void>((resolve) => { read_back = resolve; });
        vscode_mock.__setReadFileImplementation(async () => {
            if (early && results().length > 0) await gate;
            return viewer.file.bytes;
        });
        await viewer.send({ type: 'requestEditSession', requestId: 'first' });
        viewer.opener.hold();
        // A formula, which takes a parse to show.
        await save('first', '0:0', '=1+1', 'b');
        let second: Promise<unknown>;
        if (early) {
            await viewer.column('settled');
            await viewer.send({ type: 'requestEditSession', requestId: 'second' });
            expect(session('second')).toBeDefined();
            read_back();
            await parsing(viewer, 2);
            second = save('second', '1:0', 'typed', 'a');
        } else {
            await parsing(viewer, 2);
            second = viewer.send({ type: 'requestEditSession', requestId: 'second' });
        }
        expect(await viewer.column('meanwhile')).toEqual(['b', 'a', 'c']);
        expect(results()).toEqual([true]);
        if (!early) expect(session('second')).toBeUndefined();
        viewer.opener.hold(false);
        viewer.panel.__autoAckSnapshots = false;
        viewer.opener.jobs[1]!.finish();
        await vi.waitFor(() => expect(viewer.snapshots().at(-1)!.reason).toBe('save'));
        await viewer.column('unacknowledged');
        expect(results()).toEqual([true]);
        viewer.panel.__autoAckSnapshots = true;
        await viewer.applied();
        await second;
        if (!early) await save('second', '1:0', 'typed', 'a');
        await viewer.controller.drain();
        expect(results()).toEqual([true, true]);
    });

    it.each([
        ['another program moved its rows', 'refused'],
        ['the window reloaded', 'dropped'],
        ['more was typed', 'refused'],
    ])('does not run a save that waited for a parse when %s meanwhile', async (what, how) => {
        const viewer = await opened({ bytes: workbook('Open', 'Open', 'Open') });
        const session = async (requestId: string) => {
            await viewer.send({ type: 'requestEditSession', requestId });
            return (viewer.messages().find((message) => (
                message.type === 'editSessionResult' && message.requestId === requestId && message.granted
            )) as { editSessionId: string }).editSessionId;
        };
        const save = (editSessionId: string, saveRequestId: string, key: string, value: string) => viewer.send({
            type: 'saveCsv', operation: { editSessionId, saveRequestId, worksheets: [{
                sheetIndex: 0, sheetName: 'Data', edits: { [key]: value }, dirtyEdits: { [key]: { value, base: 'Open' } },
            }] },
        });
        const publish = (editSessionId: string, sequence: number, value: string) => viewer.send({
            type: 'pendingEditsChanged', editSessionId, sequence, sheetIndex: 0, sheetName: 'Data',
            edits: { '1:0': { value, base: 'Open' } },
        });
        let read_back!: () => void;
        const gate = new Promise<void>((resolve) => { read_back = resolve; });
        vscode_mock.__setReadFileImplementation(async () => {
            if (viewer.messages().some(({ type }) => type === 'saveResult')) await gate;
            return viewer.file.bytes;
        });
        const first = await session('first');
        viewer.opener.hold();
        await save(first, 'first', '2:0', '=1+1');
        await viewer.column('settled');
        const second = await session('second');
        await publish(second, 1, 'Paid');
        read_back();
        await parsing(viewer, 2);
        const saving = save(second, 'second', '1:0', 'Paid');
        viewer.opener.hold(false);
        if (what === 'the window reloaded') {
            await viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
            viewer.opener.jobs[1]!.finish();
        } else if (what === 'more was typed') {
            await publish(second, 2, 'Paid twice');
            viewer.opener.jobs[1]!.finish();
        } else await viewer.change(workbook('Open', 'Open', 'Open', 'Open'));
        const written = viewer.file.bytes;
        await saving;
        await viewer.controller.drain();
        expect(viewer.file.bytes).toBe(written);
        expect(viewer.messages().flatMap((message) => (message.type === 'saveResult' ? [message.success] : [])))
            .toEqual(how === 'refused' ? [true, false] : [true]);
        // The edit is still there to be saved.
        expect(JSON.stringify(viewer.stored())).toContain('Paid');
    });

    /** Sessions and saves of the first worksheet, and whether each save went through. */
    const saving = (viewer: Viewer) => ({
        async session(requestId: string) {
            await viewer.send({ type: 'requestEditSession', requestId });
            return (viewer.messages().find((message) => (
                message.type === 'editSessionResult' && message.requestId === requestId && message.granted
            )) as { editSessionId: string }).editSessionId;
        },
        /** Save one cell, edited on the rows of the file as it was in `shown`. */
        save: (editSessionId: string, saveRequestId: string, key: string, value: string, shown = viewer.file.bytes) => viewer.send({
            type: 'saveCsv', operation: { editSessionId, saveRequestId, worksheets: [{
                sheetIndex: 0, sheetName: 'Data', edits: { [key]: value },
                dirtyEdits: { [key]: { value, base: 'Open', baseDigest: content_digest(shown) } },
            }] },
        }),
        results: () => viewer.messages().flatMap((message) => (message.type === 'saveResult' ? [message.success] : [])),
    });

    it('refuses a save made on another program\'s rows while the file goes back to what was saved before', async () => {
        const viewer = await opened({ bytes: workbook('Alice', 'Bob', 'Open', 'Open') });
        const { session, save, results } = saving(viewer);
        viewer.opener.hold();
        await save(await session('first'), 'first', '3:0', '=1+1');
        await parsing(viewer, 2);
        const saved = viewer.file.bytes;
        viewer.opener.hold(false);
        const swapped = workbook('Bob', 'Alice', 'Open', '2');
        await viewer.change(swapped);
        expect(await viewer.column('swapped')).toEqual(['Bob', 'Alice', 'Open', '2']);
        await viewer.applied();
        const second = await session('second');
        viewer.opener.hold();
        const back = viewer.change(saved);
        await parsing(viewer, 4);
        const held = save(second, 'second', '2:0', 'Paid', swapped);
        viewer.opener.hold(false);
        viewer.opener.jobs.at(-1)!.finish();
        await Promise.all([back, held]);
        await viewer.controller.drain();
        expect(results()).toEqual([true, false]);
        expect(viewer.file.bytes).toBe(saved);
    });

    it('refuses a save made on rows another program wrote while the one before it was written', async () => {
        const viewer = await opened({ bytes: workbook('Alice', 'Bob', 'Open', 'Open') });
        const { session, save, results } = saving(viewer);
        const first = await session('first');
        // A report of a change is being looked at when the save begins.
        const looking = deferred();
        const writing = deferred();
        const read = deferred();
        const stat = vi.fn(async () => {
            if (stat.mock.calls.length === 1) await looking.promise;
            return { size: viewer.file.bytes.length, mtime: viewer.file.mtime };
        });
        vscode_mock.__setStatImplementation(stat);
        const watched = vscode_mock.__getActiveWatchers()[0]!.__fireChange();
        await vi.waitFor(() => expect(stat).toHaveBeenCalled());
        const swapped = workbook('Bob', 'Alice', 'Open', 'Open');
        const put = (bytes: Uint8Array) => { viewer.file.bytes = bytes; viewer.file.mtime += 1; };
        let saved: Uint8Array | undefined;
        vscode_mock.__setWriteFileImplementation(async (_resource, bytes) => {
            if (saved !== undefined) return put(bytes);
            saved = bytes;
            put(swapped);
            looking.resolve();
            await writing.promise;
        });
        const saved_first = save(first, 'first', '3:0', '=1+1');
        await vi.waitFor(() => expect(saved).toBeDefined());
        await watched;
        await vi.waitFor(async () => expect(await viewer.column(`swapped ${viewer.messages().length}`)).toEqual(['Bob', 'Alice', 'Open', 'Open']));
        await viewer.applied();
        vscode_mock.__setReadFileImplementation(async () => {
            if (results().length > 0) await read.promise;
            return viewer.file.bytes;
        });
        const jobs = viewer.opener.jobs.length;
        viewer.opener.hold();
        put(saved!);
        writing.resolve();
        await saved_first;
        expect(results()).toEqual([true]);
        // Still the other program's rows, until the save is read back.
        expect(await viewer.column('settled')).toEqual(['Bob', 'Alice', 'Open', 'Open']);
        const second = await session('second');
        read.resolve();
        await parsing(viewer, jobs + 1);
        const held = save(second, 'second', '2:0', 'Paid', swapped);
        viewer.opener.hold(false);
        viewer.opener.jobs.at(-1)!.finish();
        await held;
        await viewer.controller.drain();
        expect(results()).toEqual([true, false]);
        expect(viewer.file.bytes).toBe(saved);
    });

    it('loads a save again on a report after its parse failed and the file stopped answering', async () => {
        const viewer = await opened();
        await viewer.send({ type: 'requestEditSession', requestId: 'edit' });
        const { editSessionId } = viewer.messages().find((message) => message.type === 'editSessionResult') as { editSessionId: string };
        viewer.opener.hold();
        await viewer.send({ type: 'saveCsv', operation: { editSessionId, saveRequestId: 'save', worksheets: [{
            sheetIndex: 0, sheetName: 'Data', edits: { '0:0': '=1+1' }, dirtyEdits: { '0:0': { value: '=1+1', base: 'b' } },
        }] } });
        await parsing(viewer, 2);
        const stat = vi.fn();
        const { size, mtime } = { size: viewer.file.bytes.length, mtime: viewer.file.mtime };
        vscode_mock.__setStatImplementation(() => {
            stat();
            return stat.mock.calls.length === 1 ? new Promise(() => {}) : Promise.resolve({ size, mtime });
        });
        viewer.opener.hold(false);
        viewer.opener.jobs[1]!.fail(new Error('parse failed'));
        await vi.waitFor(() => expect(stat).toHaveBeenCalledOnce());
        await vscode_mock.__getActiveWatchers()[0]!.__fireChange();
        await vi.waitFor(() => expect(viewer.snapshots().at(-1)!.reason).toBe('save'));
        expect(viewer.opener.jobs).toHaveLength(3);
    });

    it('keeps an edit and a sort made while a reload parses, and parses once', async () => {
        const viewer = await opened();
        await viewer.send({ type: 'requestEditSession', requestId: 'edit' });
        const { editSessionId } = viewer.messages().find((message) => message.type === 'editSessionResult') as { editSessionId: string };
        viewer.opener.hold();
        const reload = viewer.change(workbook('b', 'a', 'c', 'd'));
        await parsing(viewer, 2);
        await viewer.send({ type: 'pendingEditsChanged', editSessionId, sequence: 1, sheetIndex: 0, sheetName: 'Data',
            edits: { '1:0': { value: 'typed', base: 'a' } } });
        const shown = viewer.snapshots().at(-1)!;
        await viewer.send({ type: 'setTransform', sheetIndex: 0, requestId: 'sort', generation: shown.generation,
            sourceGeneration: shown.sourceGeneration, intent: 'user',
            state: { sort: [{ colIndex: 0, direction: 'desc' }], filters: [], schema: transform_schema_for_sheet(shown.meta.sheets[0]!) } });
        await vi.waitFor(() => expect(viewer.messages()).toContainEqual(
            expect.objectContaining({ type: 'transformSettled', requestId: 'sort' })));
        expect(await viewer.column('sorted')).toEqual(['c', 'b', 'a']);
        viewer.opener.jobs[1]!.finish();
        await reload;
        await vi.waitFor(() => expect(viewer.snapshots().at(-1)!.meta.sheets[0]!.rowCount).toBe(4));
        await viewer.applied();
        expect(viewer.opener.jobs).toHaveLength(2);
        const latest = viewer.snapshots().at(-1)!;
        expect(JSON.stringify(latest.state.pendingEdits)).toContain('typed');
        expect(latest.state.transforms?.[0]?.sort).toEqual([{ colIndex: 0, direction: 'desc' }]);
    });

    it('does not call the comparison unavailable because the load was superseded', async () => {
        const viewer = attach({ compare: true });
        viewer.opener.hold();
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const ready = viewer.send({ type: 'ready' });
        await parsing(viewer, 2);
        // This file is read; its original is still parsing when the file changes.
        viewer.opener.jobs.find(({ raw }) => raw === viewer.file.bytes)!.finish();
        await new Promise((resolve) => setImmediate(resolve));
        viewer.opener.hold(false);
        await Promise.all([ready, viewer.change(workbook('b', 'x'))]);
        await vi.waitFor(() => expect(viewer.snapshots().at(-1)?.meta.sheets[0]!.rowCount).toBe(2));
        expect(viewer.snapshots().at(-1)!.configuration).toHaveProperty('gitCompare');
        expect(warning).not.toHaveBeenCalled();
    });

    it('says there is not enough memory after one try of a file that has settled', async () => {
        const viewer = await opened();
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        viewer.opener.hold();
        const reload = viewer.change(workbook('large'));
        await parsing(viewer, 2);
        viewer.opener.jobs[1]!.fail(Object.assign(
            new Error('There is not enough memory to open this workbook.'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
        await reload;
        await vi.waitFor(() => expect(error)
            .toHaveBeenCalledWith('Failed to reload: There is not enough memory to open this workbook.'));
        expect(viewer.opener.jobs).toHaveLength(2);
        // The rows shown before are still there.
        expect(await viewer.column('kept')).toEqual(['b', 'a', 'c']);
    });

    it('closes a window that cannot be opened for want of memory after one try', async () => {
        const viewer = attach();
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        viewer.opener.hold();
        const ready = viewer.send({ type: 'ready' });
        await parsing(viewer, 1);
        viewer.opener.jobs[0]!.fail(Object.assign(new Error('no memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
        await ready;
        await vi.waitFor(() => expect(error).toHaveBeenCalledWith('no memory'));
        expect(viewer.opener.jobs).toHaveLength(1);
        expect(viewer.snapshots()).toHaveLength(0);
    });
});

describe('an .xlsx whose first rows are shown while it parses', () => {
    beforeEach(() => vscode_mock.__reset());
    afterEach(() => {
        for (const panel of vscode_mock.__getPanels()) panel.dispose();
        vi.restoreAllMocks();
    });

    /** A viewer showing first rows, its workbook still parsing. */
    async function previewed(options: Parameters<typeof attach>[0] = {}): Promise<Viewer> {
        const viewer = attach({ bytes: long_workbook(), ...options });
        viewer.opener.hold();
        void viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await parsing(viewer, 1);
        await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(1));
        expect(viewer.snapshots()[0]!.configuration.firstRowsOf).toBe(0);
        await viewer.applied();
        return viewer;
    }
    async function whole(viewer: Viewer, job = 0): Promise<WorkbookSnapshot> {
        viewer.opener.jobs[job]!.finish();
        await vi.waitFor(() => expect(viewer.snapshots().at(-1)!.configuration).not.toHaveProperty('firstRowsOf'));
        await viewer.applied();
        return viewer.snapshots().at(-1)!;
    }
    const rows = (viewer: Viewer, requestId: string) => viewer.messages().find((message) =>
        message.type === 'rowData' && message.requestId === requestId) as Extract<HostMessage, { type: 'rowData' }> | undefined;
    const request = (viewer: Viewer, requestId: string, startRow: number, sheetIndex = 0) => void viewer.send({
        type: 'requestRows', sheetIndex, startRow, count: 100, requestId, generation: viewer.snapshots().at(-1)!.generation });
    const sort = (viewer: Viewer, requestId: string, colIndex: number) => {
        const shown = viewer.snapshots().at(-1)!;
        return viewer.send({ type: 'setTransform', sheetIndex: 0, requestId, generation: shown.generation,
            sourceGeneration: shown.sourceGeneration, intent: 'user',
            state: { sort: [{ colIndex, direction: 'desc' }], filters: [], schema: transform_schema_for_sheet(shown.meta.sheets[0]!) } });
    };
    const settled = (viewer: Viewer, requestId: string) => vi.waitFor(() => expect(viewer.messages()).toContainEqual(
        expect.objectContaining({ type: 'transformSettled', requestId })));
    /** Lets everything already due run, so that what is still missing was held. */
    const idle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

    it('opens the workbook anew with the edits another window left meanwhile', async () => {
        const viewer = await previewed();
        const [first] = viewer.snapshots();
        // Held for the whole workbook; the window forgets it when that opens anew.
        const sorting = sort(viewer, 'sort', 0);
        const other = attach({ bytes: long_workbook(), store: viewer.store });
        await other.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await other.applied();
        await other.send({ type: 'requestEditSession', requestId: 'edit' });
        const grant = other.messages().find((message) => message.type === 'editSessionResult') as { editSessionId: string };
        const edits = { '1:0': { value: 'typed', base: 'n2' } };
        await other.send({ type: 'pendingEditsChanged', editSessionId: grant.editSessionId, sequence: 1, sheetIndex: 0, sheetName: 'Data', edits });
        await vi.waitFor(() => expect(JSON.stringify(other.stored().pendingEdits)).toContain('typed'));
        other.panel.dispose();
        await other.controller.drain();
        // As a refresh the window would not take them up: it edits nothing.
        const opened = await whole(viewer);
        expect(opened.presentation).toBe('initial');
        expect(opened.capabilities.csvEditSessionId).toBeDefined();
        expect(JSON.stringify(opened.state.pendingEdits)).toContain('typed');
        expect(opened.sourceGeneration).toBeGreaterThan(first!.sourceGeneration);
        await sorting;
        await idle();
        expect(viewer.stored().transforms ?? []).toEqual([]);
        await viewer.send({ type: 'requestRows', sheetIndex: 0, generation: opened.generation, startRow: 500, count: 100, requestId: 'more' });
        expect(rows(viewer, 'more')).toBeDefined();
    });

    it('stores nothing until the workbook is here, which takes their place without moving a row', async () => {
        const viewer = await previewed();
        const first = viewer.snapshots()[0]!;
        expect(first.meta.sheets.map(({ name }) => name)).toEqual(['Data', 'Other']);
        expect(first.meta.sheets[0]!.rowCount).toBe(LONG);
        expect(first.capabilities.structuralEditing!.sheets).toEqual([
            expect.objectContaining({ rows: expect.objectContaining({ supported: false }) }),
            expect.objectContaining({ rows: expect.objectContaining({ supported: false }) }),
        ]);
        await idle();
        const before = await viewer.store.store.read(FILE);
        expect(before.revision).toBe(0);
        const last = await whole(viewer);
        expect(last).toMatchObject({ generation: first.generation, sourceGeneration: first.sourceGeneration,
            mappingGenerations: first.mappingGenerations, presentation: 'refresh' });
        expect(last.meta.sheets[0]).toEqual(first.meta.sheets[0]);
        expect(last.meta.sheets[1]!.rowCount).toBe(2);
        expect(last.capabilities.structuralEditing!.sheets[0]).toMatchObject({ rows: { supported: true } });
        expect(viewer.opener.jobs).toHaveLength(1);
    });

    it('gives the other worksheets their row heights once their rows are here', async () => {
        // Row heights are shown before the file is digested only if it was open before.
        const before = attach({ bytes: long_workbook() });
        void before.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await vi.waitFor(() => expect(before.snapshots().at(-1)?.configuration).not.toHaveProperty('firstRowsOf'));
        await before.applied();
        const { generation, sourceGeneration } = before.snapshots().at(-1)!;
        for (const [sheetIndex, row, height] of [[0, 2, 50], [1, 1, 60]] as const) {
            await before.send({ type: 'setRowHeights', sheetIndex, rows: [{ start: row, end: row }], height, generation, sourceGeneration });
        }
        before.panel.dispose();
        await before.controller.drain();

        const viewer = await previewed({ store: before.store });
        expect(viewer.snapshots()[0]!.rowHeightProjection[0]).toEqual({ 2: 50 });
        expect((await whole(viewer)).rowHeightProjection).toEqual([{ 2: 50 }, { 1: 60 }]);
    });

    it('stores the layout sent with the whole workbook, and only a change to it', async () => {
        const viewer = await previewed();
        const last = await whole(viewer);
        const revision = () => viewer.store.revision(FILE);
        const opened_at = revision();
        const layout = (activeSheetIndex: number) => viewer.send({ type: 'stateChanged', sourceGeneration: last.sourceGeneration,
            snapshotIdentity: last.identity, state: { ...last.state, activeSheetIndex } as PerFileState });
        await layout(0);
        expect(revision()).toBe(opened_at);
        await layout(1);
        expect(viewer.store.get_state(FILE).activeSheetIndex).toBe(1);
    });

    it('answers for rows that are here, and keeps the others waiting for theirs', async () => {
        const viewer = await previewed();
        request(viewer, 'here', 400);
        request(viewer, 'past', 600);
        request(viewer, 'other sheet', 0, 1);
        await vi.waitFor(() => expect(rows(viewer, 'here')).toBeDefined());
        await idle();
        expect(page_cells(rows(viewer, 'here')!.rows)[0]![0]!.raw).toBe('n401');
        expect(rows(viewer, 'past')).toBeUndefined();
        expect(rows(viewer, 'other sheet')).toBeUndefined();
        await whole(viewer);
        await vi.waitFor(() => expect(rows(viewer, 'other sheet')).toBeDefined());
        expect(page_cells(rows(viewer, 'past')!.rows)[0]![0]!.raw).toBe('n601');
        expect(page_cells(rows(viewer, 'other sheet')!.rows).map((row) => row[0]!.raw)).toEqual(['1', '2']);
    });

    it('sends no page asked for before rows further down were known to be heavy', async () => {
        const long = '<c r="A" t="s"><v>0</v></c>';
        const heavy = (r: number) => ['A', 'B', 'C', 'D'].map((column) => long.replace('r="A"', `r="${column}${r}"`)).join('');
        const bytes = build_fixture_xlsx({ sharedStrings: ['z'.repeat(32_767)], sheets: [{ name: 'Data', body:
            `<dimension ref="A1:D${LONG}"/><sheetData>${Array.from({ length: LONG }, (_, index) => (
                `<row r="${index + 1}">${index < 600 ? `<c r="A${index + 1}"><v>${index}</v></c>` : heavy(index + 1)}</row>`
            )).join('')}</sheetData>` }] });
        const viewer = await previewed({ bytes });
        const first = viewer.snapshots()[0]!;
        request(viewer, 'far', 600);
        viewer.panel.__autoAckSnapshots = false;
        viewer.opener.jobs[0]!.finish();
        await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(2));
        // Nor one asked for before the window has shown the whole workbook.
        request(viewer, 'late', 600);
        for (const requestId of ['a merge', 'another']) {
            void viewer.send({ type: 'requestRows', mergeAnchor: true, sheetIndex: 0, startRow: 0, count: 100, requestId,
                generation: first.generation });
        }
        const last = await whole(viewer);
        expect(first.meta.sheets[0]!.estimatedRowBytes).toBeUndefined();
        const page = page_rows_for_row_bytes(last.meta.sheets[0]!.estimatedRowBytes!);
        expect(page).toBeLessThan(100);
        await idle();
        expect(rows(viewer, 'far')).toBeUndefined();
        expect(rows(viewer, 'late')).toBeUndefined();
        // Of the reads for merges it has out, which are few, it is told that they are over.
        expect(rows(viewer, 'a merge')).toBeUndefined();
        expect(viewer.messages().filter(({ type }) => type === 'mergeAnchorComplete')).toEqual(
            ['a merge', 'another'].map((requestId) => ({ type: 'mergeAnchorComplete', requestId })),
        );
        void viewer.send({ type: 'requestRows', sheetIndex: 0, startRow: 600, count: page, requestId: 'again', generation: last.generation });
        await vi.waitFor(() => expect(rows(viewer, 'again')).toBeDefined());
        expect(page_cells(rows(viewer, 'again')!.rows)).toHaveLength(page);
        expect(last.generation).toBe(first.generation);
    });

    it('installs only the newest of the sorts asked for early', async () => {
        const viewer = await previewed();
        void sort(viewer, 'older', 0);
        void sort(viewer, 'newer', 1);
        await idle();
        const installed = () => viewer.messages().filter(({ type }) => type === 'transformInstalled');
        expect(installed()).toEqual([]);
        await whole(viewer);
        await settled(viewer, 'newer');
        expect(installed()).toEqual([expect.objectContaining({ requestId: 'newer' })]);
        expect((await viewer.column('sorted'))[0]).toBe('n58'); // 57 * 7 % 100 is 99.
    });

    it('says at once which rows a hide chosen early is for', async () => {
        const viewer = await previewed();
        const shown = viewer.snapshots()[0]!;
        await viewer.send({ type: 'resolveHiddenRows', sheetIndex: 0, displayRows: [{ start: 2, end: 3 }], requestId: 'hide',
            mappingGeneration: shown.mappingGenerations[0]!, sourceGeneration: shown.sourceGeneration });
        expect(viewer.messages()).toContainEqual(
            expect.objectContaining({ type: 'hiddenRowsResolved', requestId: 'hide', sourceRows: [2, 3] }));
    });

    const sorted = { sort: [{ colIndex: 0, direction: 'desc' as const }], filters: [] };
    it.each<[string, Parameters<typeof attach>[0]]>([
        ['unsaved edits', { state: { pendingEdits: [{ sheetName: 'Data', cells: { '3:0': { value: 'x', base: 'n4' } } }] } }],
        ['unsaved edits on another worksheet', { state: { pendingEdits: [undefined, { sheetName: 'Other', cells: { '1:0': { value: 'x', base: '2' } } }] } }],
        ['a sort', { state: { transforms: [sorted] } }],
        ['a sort on another worksheet', { state: { transforms: [undefined, sorted] } }],
        ['a filter', { state: { transforms: [{ sort: [], filters: [{ colIndex: 0, enabled: true, operator: 'contains', value: '1' }] }] } } as never],
        ['hidden rows', { state: { transforms: [{ sort: [], filters: [], hiddenRows: [3] }] } }],
        ['row heights from before they were kept by file row', { state: { excelFirstRowHeaders: { Data: 'on' }, rowHeights: [{ 3: 60 }] } }],
        ['a comparison', { compare: true }],
    ])('waits for the whole of a workbook with %s', async (_name, options) => {
        const viewer = attach({ bytes: long_workbook(), ...options });
        viewer.opener.hold();
        void viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await parsing(viewer, options!.compare ? 2 : 1);
        await idle();
        expect(viewer.snapshots()).toHaveLength(0);
        for (const job of viewer.opener.jobs) job.finish();
        await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(1));
        expect(viewer.snapshots()[0]!.configuration).not.toHaveProperty('firstRowsOf');
        expect(viewer.snapshots()[0]!.meta.sheets[0]!.sourceRowCount).toBe(LONG);
    });

    it('waits for the whole of a workbook that another window has open', async () => {
        await whole(await previewed());
        const second = attach({ bytes: long_workbook() });
        second.opener.hold();
        void second.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await parsing(second, 1);
        expect(second.opener.jobs[0]!.firstRowsOf).toBeUndefined();
    });

    /** A viewer showing first rows, reading the workbook again since another window changed its header row. */
    async function headed_elsewhere(): Promise<Viewer & { other: Viewer }> {
        // The file is known already, so the change is to the very revision shown.
        const loaded = async (store?: Viewer['store']) => {
            const viewer = attach({ bytes: long_workbook(), store });
            void viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
            await vi.waitFor(() => expect(viewer.snapshots().at(-1)?.configuration).not.toHaveProperty('firstRowsOf'));
            expect(viewer.snapshots()).not.toEqual([]);
            await viewer.applied();
            return viewer;
        };
        const before = await loaded();
        const viewer = attach({ bytes: long_workbook(), store: before.store });
        before.panel.dispose();
        await before.controller.drain();
        viewer.opener.hold();
        void viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(1));
        expect(viewer.snapshots()[0]!.configuration.firstRowsOf).toBe(0);
        await viewer.applied();

        const other = await loaded(before.store);
        const shown = other.snapshots().at(-1)!;
        await other.send({ type: 'setExcelFirstRowHeader', requestId: 'header', sheetIndex: 0, sheetName: 'Data', enabled: true,
            generation: shown.generation, sourceGeneration: shown.sourceGeneration } as WebviewMessage);
        await parsing(viewer, 2);
        return { ...viewer, other };
    }

    it('reads the workbook again, still showing first rows, when another window changes the header row', async () => {
        const viewer = await headed_elsewhere();
        expect(viewer.opener.jobs[0]!.signal.aborted).toBe(true);
        await idle();
        expect(viewer.snapshots().at(-1)!.configuration.firstRowsOf).toBe(0);
        request(viewer, 'far', LONG - 50);
        await idle();
        expect(rows(viewer, 'far')).toBeUndefined();

        const last = await whole(viewer, 1);
        expect(last.meta.sheets[0]).toMatchObject({ rowCount: LONG - 1, excelFirstRowHeader: { active: true } });
    });

    it('asks for none again on a reload', async () => {
        const viewer = await previewed();
        await whole(viewer);
        const reload = viewer.change(long_workbook('x'));
        await parsing(viewer, 2);
        expect(viewer.opener.jobs[1]!.firstRowsOf).toBeUndefined();
        viewer.opener.jobs[1]!.finish();
        await reload;
    });

    it('replaces the rows, not just completes them, when the file changed meanwhile', async () => {
        const viewer = await previewed();
        const first = viewer.snapshots()[0]!;
        const changed = viewer.change(long_workbook('changed'));
        await parsing(viewer, 2);
        expect(viewer.opener.jobs[0]!.signal.aborted).toBe(true);
        const last = await whole(viewer, 1);
        await changed;
        expect(last.sourceGeneration).not.toBe(first.sourceGeneration);
        expect((await viewer.column('after'))[0]).toBe('changed1');
    });

    it('replaces the rows when the rest of the same file changed one of them', async () => {
        const viewer = await previewed({ bytes: long_workbook('n', '<c r="A2"><v>99</v></c>') });
        const last = await whole(viewer);
        expect(last.generation).not.toBe(viewer.snapshots()[0]!.generation);
        expect((await viewer.column('after')).slice(0, 3)).toEqual(['n1', '99', 'n3']);
    });

    it('does not take them for the file when it is only touched', async () => {
        const viewer = await previewed();
        // The same bytes under a new time, which a whole workbook is kept for.
        const touched = viewer.change(viewer.file.bytes);
        await parsing(viewer, 2);
        await whole(viewer, 1);
        await touched;
        expect((await viewer.column('after')).at(-1)).toBe(`n${LONG}`);
    });

    it('takes them away and says why when the workbook cannot be read', async () => {
        const viewer = await previewed();
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        void sort(viewer, 'sort', 0);
        viewer.opener.jobs[0]!.fail(Object.assign(new Error('no memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
        await vi.waitFor(() => expect(error).toHaveBeenCalledWith('no memory'));
        expect(viewer.messages()).toContainEqual({ type: 'firstRowsWithdrawn' });
        expect((await viewer.store.store.read(FILE)).revision).toBe(0);
        expect(viewer.messages().some(({ type }) => type === 'transformInstalled')).toBe(false);
    });

    it('loads the workbook again for a window that reloads after a load failed', async () => {
        const viewer = await headed_elsewhere();
        viewer.opener.jobs[1]!.fail(Object.assign(new Error('no memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
        await vi.waitFor(() => expect(viewer.messages()).toContainEqual({ type: 'firstRowsWithdrawn' }));
        void viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await parsing(viewer, 3);
        await viewer.applied();
        const last = await whole(viewer, 2);
        expect(last.meta.sheets[0]).toMatchObject({ rowCount: LONG - 1, excelFirstRowHeader: { active: true } });
    });

    it('does not show them again after a load failed when another window starts editing', async () => {
        const { other, ...viewer } = await headed_elsewhere();
        viewer.opener.jobs[1]!.fail(Object.assign(new Error('no memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
        await vi.waitFor(() => expect(viewer.messages()).toContainEqual({ type: 'firstRowsWithdrawn' }));
        const shown = viewer.snapshots().length;
        await other.applied();
        await other.send({ type: 'requestEditSession', requestId: 'edit' });
        await vi.waitFor(() => expect(other.messages().find((message) => message.type === 'editSessionResult')).toMatchObject({ granted: true }));
        await idle();
        expect(viewer.snapshots()).toHaveLength(shown);
    });

    it('sorts none of them by a sort another window stored, in a window that reloads', async () => {
        const viewer = await previewed();
        const other = attach({ bytes: long_workbook(), store: viewer.store });
        await other.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await other.applied();
        await sort(other, 'elsewhere', 0);
        await settled(other, 'elsewhere');

        await viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await viewer.applied();
        const shown = viewer.snapshots().at(-1)!;
        expect(shown.configuration.firstRowsOf).toBe(0);
        request(viewer, 'before', 0);
        await vi.waitFor(() => expect(rows(viewer, 'before')).toBeDefined());
        expect(rows(viewer, 'before')!.sourceRows.slice(0, 2)).toEqual([0, 1]);
        // It asks for the sort it was told of, which has to wait, and is refused while the other window edits.
        void viewer.send({ type: 'setTransform', sheetIndex: 0, requestId: 'restore', generation: shown.generation,
            sourceGeneration: shown.sourceGeneration, intent: 'restore', state: shown.state.transforms![0]! });
        await other.send({ type: 'requestEditSession', requestId: 'edit' });
        const last = await whole(viewer);
        request(viewer, 'after', 0);
        await vi.waitFor(() => expect(rows(viewer, 'after')).toBeDefined());
        // Under the same generation the window keeps the rows it has.
        expect([last.generation, rows(viewer, 'after')!.sourceRows.slice(0, 2)]).toEqual([shown.generation, [0, 1]]);
    });

    it('stops the worker when the panel closes over them, and stores nothing', async () => {
        const viewer = await previewed();
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const waiting = sort(viewer, 'sort', 0);
        viewer.panel.dispose();
        expect(viewer.opener.jobs[0]!.signal.aborted).toBe(true);
        await waiting;
        await viewer.controller.drain();
        expect((await viewer.store.store.read(FILE)).revision).toBe(0);
        expect(error).not.toHaveBeenCalled();
    });

    it('shows them again to a window that reloads, and drops what the old one asked for', async () => {
        const viewer = await previewed();
        void sort(viewer, 'old', 0);
        void viewer.send({ type: 'ready', structuralLayout: 1, cellVersions: true });
        await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(2));
        expect(viewer.snapshots()[1]).toMatchObject({ presentation: 'initial', configuration: { firstRowsOf: 0 } });
        await viewer.applied();
        await whole(viewer);
        expect((await viewer.column('after'))[0]).toBe('n1');
        expect(viewer.messages().some(({ type }) => type === 'transformInstalled')).toBe(false);
        expect(viewer.opener.jobs).toHaveLength(1);
    });
});
