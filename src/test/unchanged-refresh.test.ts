/**
 * Something touched an open file and left its bytes alone: a chmod, an
 * extended attribute, a sync client, a script writing the same output again.
 * The refresh hashes the file and keeps the source on screen. Parsing it to
 * find that out froze every window for seconds on a large workbook, so these
 * count parses, reads and hashes; the reasons a refresh must still build are
 * below, each with a parse to show for it.
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { content_digest } from '../content-digest';
import { SourceFileChangedError } from '../data-source/source-file';
import type { FileSystemPort, ViewerHost } from '../host-ports';
import type { AuthorityFileStateStore } from '../state';
import { with_in_memory_authority_transactions } from '../state-authority';
import type { HostMessage, WebviewMessage } from '../types';
import {
    attach_viewer, profile_for, type ViewerControllerOptions, type ViewerProfile,
} from '../viewer-controller';
import { dense_mulrk_workbook } from './helpers/biff8-workbook';
import { page_cells } from './helpers/row-page';
import { versioned_state_store } from './helpers/versioned-state-store';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { open_xlsx } from './helpers/xlsx-viewer';
import { fake_git_lfs, fake_viewer_host } from './mocks/host-ports';
import * as vscode_mock from './mocks/vscode';

const enc = new TextEncoder();
const FILE = '/tmp/unchanged-refresh.csv';
const ORIGINAL = '/tmp/unchanged-refresh-original.csv';
const POINTER = [
    'version https://git-lfs.github.com/spec/v1',
    `oid sha256:${'a'.repeat(64)}`,
    'size 12',
    '',
].join('\n');

interface DiskFile { bytes: Uint8Array; mtime: number }
type Call = 'stat' | 'read' | 'digest' | 'write';

/** Files the fake host serves. `calls` lists each port call, by file name. */
function disk(initial: Record<string, string | Uint8Array>) {
    const files = new Map<string, DiskFile>(Object.entries(initial).map(([name, bytes]) => [
        name, { bytes: typeof bytes === 'string' ? enc.encode(bytes) : bytes, mtime: 1 },
    ]));
    const calls: { readonly call: Call; readonly file: string }[] = [];
    /** Runs before each port call answers: to change a file at an exact point. */
    const hook: { before?: (call: Call, file: string) => void | Promise<void> } = {};
    const answer = async (call: Call, file: string): Promise<DiskFile> => {
        calls.push({ call, file });
        await hook.before?.(call, file);
        const found = files.get(file);
        if (found === undefined) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
        return { ...found };
    };
    vscode_mock.__setStatImplementation(async (uri) => {
        const { bytes, mtime } = await answer('stat', uri.fsPath);
        return { size: bytes.byteLength, mtime };
    });
    vscode_mock.__setReadFileImplementation(async (uri) => (await answer('read', uri.fsPath)).bytes);
    vscode_mock.__setWriteFileImplementation(async (uri, content) => {
        calls.push({ call: 'write', file: uri.fsPath });
        const file = files.get(uri.fsPath)!;
        file.bytes = new Uint8Array(content);
        file.mtime += 1;
    });
    const hashing: FileSystemPort = {
        ...fake_viewer_host.fs,
        read_digest: async (uri) => {
            const { bytes } = await answer('digest', uri.fsPath);
            return { digest: content_digest(bytes), byteLength: bytes.byteLength };
        },
    };
    return {
        files,
        calls,
        hook,
        hashing,
        /** Give a file new bytes, or only a new time. */
        write(name: string, bytes?: string | Uint8Array) {
            const file = files.get(name)!;
            if (bytes !== undefined) file.bytes = typeof bytes === 'string' ? enc.encode(bytes) : bytes;
            file.mtime += 1;
        },
        /** The calls since the last `forget`, as `stat FILE` lines. */
        since: () => calls.map(({ call, file }) => `${call} ${path.basename(file)}`),
        count: (call: Call) => calls.filter((one) => one.call === call).length,
        forget() { calls.length = 0; },
    };
}

type Disk = ReturnType<typeof disk>;
type Snapshot = Extract<HostMessage, { type: 'workbookSnapshot' }>['snapshot'];

const open_viewers: { dispose(): void }[] = [];

async function open(
    files: Disk,
    {
        file = FILE,
        fs: port = files.hashing,
        store = with_in_memory_authority_transactions(versioned_state_store().store),
        profile,
        options = {},
    }: {
        readonly file?: string;
        readonly fs?: FileSystemPort;
        readonly store?: AuthorityFileStateStore;
        readonly profile?: ViewerProfile;
        readonly options?: ViewerControllerOptions;
    } = {},
) {
    const base = profile ?? profile_for(file, fake_viewer_host.config);
    const builds: string[] = [];
    const host: ViewerHost = { ...fake_viewer_host, fs: port };
    const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
    const controller = attach_viewer(
        panel as unknown as Parameters<typeof attach_viewer>[0],
        (file.includes(':') ? vscode_mock.Uri.parse(file) : vscode_mock.Uri.file(file)) as unknown as vscode.Uri,
        store,
        {
            ...base,
            async build_source(...args) {
                builds.push(path.basename(args[1]));
                return base.build_source(...args);
            },
        } as ViewerProfile,
        host,
        options,
    );
    open_viewers.push({ dispose() { panel.dispose(); controller.dispose(); } });
    const messages = () => panel.__messages as HostMessage[];
    const snapshots = (): Snapshot[] => messages().flatMap((message) =>
        message.type === 'workbookSnapshot' ? [message.snapshot] : []);
    let requests = 0;
    await panel.__receive({ type: 'ready' });
    await vi.waitFor(() => expect(snapshots()).toHaveLength(1));
    const opened = {
        panel, controller, builds, messages, snapshots,
        fire: () => vscode_mock.__getActiveWatchers()[0]!.__fireChange(),
        /** The first column of the sheet, as the renderer would ask for it. */
        async rows(): Promise<(string | undefined)[]> {
            const requestId = `rows-${requests += 1}`;
            const latest = snapshots().at(-1)!;
            await panel.__receive({
                type: 'requestRows', sheetIndex: 0, startRow: 0, count: 50, requestId, generation: latest.generation,
            } as WebviewMessage);
            await vi.waitFor(() => expect(messages().some((message) =>
                message.type === 'rowData' && message.requestId === requestId)).toBe(true));
            const reply = messages().find((message): message is Extract<HostMessage, { type: 'rowData' }> =>
                message.type === 'rowData' && message.requestId === requestId)!;
            return page_cells(reply.rows).map((row) => row[0]?.raw as string | undefined);
        },
        /** Forget what opening cost, so what follows is one refresh's. */
        start() { builds.length = 0; files.forget(); },
    };
    opened.start();
    return opened;
}

beforeEach(() => {
    vi.restoreAllMocks();
    vscode_mock.__reset();
    fake_git_lfs.reset();
});
afterEach(() => {
    for (const viewer of open_viewers.splice(0)) viewer.dispose();
});

const HASHED_ONCE = ['stat', 'digest', 'stat'];
/** A build's read, and the check of it after the parse. */
const BUILT = ['stat', 'read', 'stat', 'digest', 'stat'];

describe('a refresh that finds the same bytes', () => {
    it.each([
        ['an attribute changed', (_files: Disk) => {}],
        ['the same bytes were written again', (files: Disk) => files.write(FILE)],
    ])('parses nothing and hashes the file once when %s', async (_what, touch) => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        touch(files);

        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect(viewer.builds).toEqual([]);
        expect(files.calls.map(({ call }) => call)).toEqual(HASHED_ONCE);
        expect(viewer.snapshots()).toHaveLength(1);
        expect(await viewer.rows()).toEqual(['a', 'b']);
    });

    it('does the same for a watcher event', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        files.write(FILE);

        await viewer.fire();
        await vi.waitFor(() => expect(files.since()).toHaveLength(3));

        expect(files.calls.map(({ call }) => call)).toEqual(HASHED_ONCE);
        expect(viewer.builds).toEqual([]);
        expect(await viewer.rows()).toEqual(['a', 'b']);
    });

    it('reads the file once where the host cannot hash it', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files, { fs: fake_viewer_host.fs });
        files.write(FILE);

        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect(viewer.builds).toEqual([]);
        expect(files.calls.map(({ call }) => call)).toEqual(['stat', 'read', 'stat']);
    });

    it('takes up the next real change', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        await viewer.controller.refresh_if_changed();
        files.write(FILE, 'h\nx\nb\n');

        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect(viewer.builds).toHaveLength(1);
        expect(await viewer.rows()).toEqual(['x', 'b']);
    });

    it('leaves a file of another size to the build, without hashing it first', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        files.write(FILE, 'h\na\nb\nc\n');

        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect(viewer.builds).toHaveLength(1);
        expect(files.calls.map(({ call }) => call)).toEqual(BUILT);
    });

    it('still saves over the file it kept, whose time has moved', async () => {
        const book = (value: number) => build_fixture_xlsx({ sheets: [{
            name: 'Data', body: `<sheetData><row r="1"><c r="A1"><v>${value}</v></c></row></sheetData>`,
        }] });
        const base = profile_for('/tmp/kept.xlsx', fake_viewer_host.config);
        const build_source = vi.fn(base.build_source);
        const viewer = await open_xlsx(book(1), {
            state: { excelFirstRowHeaders: { Data: 'off' } },
            profile: { ...base, build_source } as ViewerProfile,
        });
        open_viewers.push(viewer);
        await vi.waitFor(() => expect(viewer.messages().some((message) => message.type === 'workbookSnapshot')).toBe(true));
        const basis = viewer.basis(0);
        build_source.mockClear();

        // Another program writes the same workbook again.
        await viewer.change(book(1));
        expect(build_source).not.toHaveBeenCalled();
        expect(viewer.basis(0)).toEqual(basis);

        const { success } = await viewer.save([{ sheetIndex: 0, cells: { '0:0': { value: '7', base: '1' } } }]);
        expect(success).toBe(true);
        expect(viewer.file.writes).toHaveLength(1);
    });
});

describe('a refresh that must still build', () => {
    it('is a forced one: the renderer refused what it was sent', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        viewer.panel.__autoAckSnapshots = false;
        await viewer.panel.__receive({ type: 'requestEditSession' });
        const sent = viewer.snapshots();
        viewer.start();

        await viewer.panel.__receive({
            type: 'snapshotApplied', identity: sent.at(-1)!.identity, disposition: 'stale',
        });
        await vi.waitFor(() => expect(viewer.snapshots().length).toBeGreaterThan(sent.length));

        expect(viewer.builds).toHaveLength(1);
        expect(files.count('read')).toBe(1);
    });

    it('is one whose view the renderer has not taken', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        viewer.panel.__autoAckSnapshots = false;
        files.write(FILE, 'h\nx\nb\n');
        await viewer.controller.refresh_if_changed();
        viewer.start();

        await viewer.controller.refresh_if_changed();

        expect(viewer.builds).toHaveLength(1);
        // Known before the file is read, so it is not hashed for nothing.
        expect(files.calls.map(({ call }) => call)).toEqual(BUILT);
    });

    it('is one during which the renderer started over', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        viewer.panel.__autoAckSnapshots = false;
        let hashes = 0;
        files.hook.before = async (call) => {
            if (call === 'digest' && (hashes += 1) === 1) await viewer.panel.__receive({ type: 'ready' });
        };

        await viewer.controller.refresh_if_changed();

        expect(viewer.builds).toHaveLength(1);
    });

    it('is Load all rows', async () => {
        vscode_mock.__setConfigurationValue('tableViewer.csvMaxRows', 1);
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        expect(await viewer.rows()).toEqual(['a']);

        await viewer.panel.__receive({ type: 'loadAllCsvRows' });
        await vi.waitFor(() => expect(viewer.snapshots().at(-1)!.meta.sheets[0]!.rowCount).toBe(2));
        expect(viewer.builds).toHaveLength(1);
        expect(await viewer.rows()).toEqual(['a', 'b']);

        // From then on the source on screen is the one with every row.
        viewer.start();
        await viewer.controller.refresh_if_changed();
        expect(viewer.builds).toEqual([]);
        expect(await viewer.rows()).toEqual(['a', 'b']);
    });

    it('is one after the row limit changed, once', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        vscode_mock.__setConfigurationValue('tableViewer.csvMaxRows', 1);

        await viewer.controller.refresh_if_changed();
        expect(viewer.builds).toHaveLength(1);
        await viewer.controller.refresh_if_changed();
        expect(viewer.builds).toHaveLength(1);
    });

    it('is one after the size limit was lowered, which asks about an .xls by its memory', async () => {
        const xls = '/tmp/unchanged-refresh.xls';
        const files = disk({ [xls]: new Uint8Array(dense_mulrk_workbook(400, 255)) });
        const viewer = await open(files, { file: xls });
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage').mockResolvedValue('Open Anyway' as never);

        await viewer.controller.refresh_if_changed();
        expect(viewer.builds).toEqual([]);
        expect(warning).not.toHaveBeenCalled();

        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        await viewer.controller.refresh_if_changed();
        expect(warning).toHaveBeenCalledOnce();
        expect(warning.mock.calls[0]![1]).toMatchObject({
            detail: expect.stringContaining('opening it may take up to about'),
        });

        // Open Anyway was recorded with the build it admitted.
        viewer.start();
        await viewer.controller.refresh_if_changed();
        expect(viewer.builds).toEqual([]);
        expect(warning).toHaveBeenCalledOnce();
    });

    it('is the one after a Save, and not the one after that', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        await viewer.panel.__receive({ type: 'requestEditSession' });
        viewer.start();

        // The saved file has the size the old one had.
        await viewer.panel.__receive({ type: 'saveCsv', edits: { '0:0': 'x' } });
        await vi.waitFor(() => expect(viewer.snapshots().at(-1)!.reason).toBe('save'));
        expect(new TextDecoder().decode(files.files.get(FILE)!.bytes)).toBe('h\nx\nb\n');
        expect(viewer.builds).toHaveLength(1);
        expect(await viewer.rows()).toEqual(['x', 'b']);
        // Known to be other bytes, so they are read without being hashed first.
        const calls = files.calls.map(({ call }) => call);
        expect(calls.slice(calls.indexOf('write') + 1)).toEqual(BUILT);

        viewer.start();
        await viewer.controller.refresh_if_changed();
        expect(viewer.builds).toEqual([]);
        expect(await viewer.rows()).toEqual(['x', 'b']);
    });

    it('is one that overtakes the reload of a source that refuses reads', async () => {
        const base = profile_for(FILE, fake_viewer_host.config);
        let refusing = true;
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        const viewer = await open(disk({ [FILE]: 'h\na\nb\n' }), { profile: {
            ...base,
            async build_source(...args) {
                const source = await base.build_source(...args);
                if (refusing) {
                    refusing = false;
                    source.read_rows = () => { throw new SourceFileChangedError('CSV'); };
                } else await held;
                return source;
            },
        } as ViewerProfile });

        // The read asks for a forced reload, and an ordinary one overtakes it.
        await viewer.rows();
        await vi.waitFor(() => expect(viewer.builds).toHaveLength(1));
        const overtaking = viewer.controller.refresh_if_changed();
        await vi.waitFor(() => expect(viewer.builds).toHaveLength(2));
        release();

        expect(await overtaking).toBe(true);
        expect(await viewer.rows()).toEqual(['a', 'b']);
    });

    it('is one after a failed load that finds other bytes; the old ones need none', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const [name, file] = [...files.files][0]!;

        files.files.delete(name);
        await viewer.controller.refresh_if_changed();
        await vi.waitFor(() => expect(error).toHaveBeenCalled(), { timeout: 5_000 });

        files.files.set(name, { ...file, mtime: 9 });
        viewer.start();
        expect(await viewer.controller.refresh_if_changed()).toBe(true);
        expect(viewer.builds).toEqual([]);
        expect(await viewer.rows()).toEqual(['a', 'b']);

        files.write(FILE, 'h\nx\nb\n');
        expect(await viewer.controller.refresh_if_changed()).toBe(true);
        expect(viewer.builds).toHaveLength(1);
        expect(await viewer.rows()).toEqual(['x', 'b']);
    });

    it('is any one of a workbook whose structure was never scanned', async () => {
        // Its object was fetched into memory, so the file on disk is still the
        // pointer and there is nothing to scan (`xlsxStructure`).
        const file = 'git:/tmp/pointer.xlsx?ref';
        const files = disk({ '/tmp/pointer.xlsx': POINTER });
        const viewer = await open(files, {
            file, profile: profile_for('/tmp/pointer.xlsx', fake_viewer_host.config),
        });
        expect(viewer.snapshots()[0]!.configuration.unresolvedLfs).toBeDefined();
        fake_git_lfs.smudge_outcomes.push({ type: 'resolved', content: build_fixture_xlsx({ sheets: [{
            name: 'Data', body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>',
        }] }) });
        await viewer.panel.__receive({ type: 'resolveLfsObject', requestId: 'resolve' });
        await vi.waitFor(() => expect(viewer.snapshots().at(-1)!.configuration.unresolvedLfs).toBeUndefined());
        viewer.start();

        await viewer.controller.refresh_if_changed();

        expect(viewer.builds).toHaveLength(1);
    });
});

describe('a Git LFS pointer', () => {
    it('is built again while its object is missing, so a fetched one shows', async () => {
        const files = disk({ [FILE]: POINTER });
        const viewer = await open(files);
        expect(viewer.snapshots()[0]!.configuration.unresolvedLfs).toBeDefined();

        await viewer.controller.refresh_if_changed();
        // Read as a file that may be a pointer, not only hashed.
        expect(files.count('read')).toBe(1);

        files.write(FILE, 'h\na\nb\n');
        await viewer.controller.refresh_if_changed();
        expect(viewer.builds).toHaveLength(1);
        expect(viewer.snapshots().at(-1)!.configuration.unresolvedLfs).toBeUndefined();
        expect(await viewer.rows()).toEqual(['a', 'b']);
    });

    it('is built again when its object is in memory and not yet shown', async () => {
        const file = 'git:/tmp/pointer.csv?ref';
        const base = profile_for('/tmp/pointer.csv', fake_viewer_host.config);
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        const viewer = await open(disk({ '/tmp/pointer.csv': POINTER }), { file, profile: {
            ...base,
            async build_source(...args) {
                await held;
                return base.build_source(...args);
            },
        } as ViewerProfile });
        fake_git_lfs.smudge_outcomes.push({ type: 'resolved', content: enc.encode('h\na\nb\n') });
        const resolved = viewer.panel.__receive({ type: 'resolveLfsObject', requestId: 'resolve' });
        await vi.waitFor(() => expect(viewer.builds).toHaveLength(1));

        // The pointer on disk has not changed, but the table to show has.
        const overtaking = viewer.controller.refresh_if_changed();
        await vi.waitFor(() => expect(viewer.builds).toHaveLength(2));
        release();
        await Promise.all([resolved, overtaking]);
    });

    it('seen for a moment leaves no notice over the table that came back', async () => {
        // A checkout writes the pointer, then the real object: the refresh that
        // read the pointer found the file changed under it and tried again.
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        const table = files.files.get(FILE)!;
        files.files.set(FILE, { bytes: enc.encode(POINTER), mtime: 2 });
        let reads = 0;
        files.hook.before = (call) => {
            if (call === 'read' && (reads += 1) === 1) return;
            if (call === 'stat' && reads === 1) files.files.set(FILE, { ...table, mtime: 3 });
        };

        void viewer.controller.refresh_if_changed();
        await vi.waitFor(() => expect(reads).toBe(2), { timeout: 5_000 });
        await vi.waitFor(() => expect(viewer.builds).toHaveLength(1));

        await viewer.panel.__receive({ type: 'requestEditSession' });
        expect(viewer.snapshots().at(-1)!.configuration.unresolvedLfs).toBeUndefined();
        expect(await viewer.rows()).toEqual(['a', 'b']);
    });
});

describe('a comparison', () => {
    const COMPARED = { [FILE]: 'h\na\nb\n', [ORIGINAL]: 'h\nA\n' };
    const options: ViewerControllerOptions = {
        compare: { originalUri: vscode_mock.Uri.file(ORIGINAL) as unknown as vscode.Uri },
    };
    const compared = (viewer: Awaited<ReturnType<typeof open>>) =>
        viewer.snapshots().at(-1)!.configuration.gitCompare !== undefined;

    it('is kept, neither side parsed nor aligned, when both hold the same bytes', async () => {
        const files = disk(COMPARED);
        const viewer = await open(files, { options });
        expect(compared(viewer)).toBe(true);

        for (const touched of [FILE, ORIGINAL]) {
            viewer.start();
            files.write(touched);
            expect(await viewer.controller.refresh_if_changed()).toBe(true);
            expect(viewer.builds).toEqual([]);
            // Each side once.
            expect(files.since().sort()).toEqual([
                ...HASHED_ONCE.map((call) => `${call} ${path.basename(FILE)}`),
                ...HASHED_ONCE.map((call) => `${call} ${path.basename(ORIGINAL)}`),
            ].sort());
        }
        expect(viewer.snapshots()).toHaveLength(1);
    });

    it.each([
        ['the original, at another size', ORIGINAL, 'h\nA\nB\n'],
        ['the original, at the same size', ORIGINAL, 'h\nZ\n'],
        ['the file, at another size', FILE, 'h\na\nb\nc\n'],
        ['the file, at the same size', FILE, 'h\nz\nb\n'],
    ])('is built again when one side changed: %s', async (_what, side, bytes) => {
        const files = disk(COMPARED);
        const viewer = await open(files, { options });
        files.write(side, bytes);

        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect([...viewer.builds].sort()).toEqual([path.basename(ORIGINAL), path.basename(FILE)].sort());
        expect(viewer.snapshots()).toHaveLength(2);
        expect(compared(viewer)).toBe(true);
    });

    it('is built again when its original changes after the part already hashed', async () => {
        const files = disk(COMPARED);
        const viewer = await open(files, { options });
        let hashes = 0;
        files.hook.before = (call, file) => {
            if (file !== ORIGINAL) return;
            if (call === 'stat' && hashes === 1) files.write(ORIGINAL, 'h\nZ\n');
            if (call !== 'stat' || hashes === 1) hashes += 1;
        };

        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect(viewer.builds).toHaveLength(2);
        expect(viewer.snapshots()).toHaveLength(2);
    });

    it('is built again when its original changes while the file is hashed', async () => {
        const files = disk(COMPARED);
        const viewer = await open(files, { options });
        files.write(FILE);
        files.forget();
        files.hook.before = (call, file) => {
            // No watcher reports it: only the refresh under way can see it.
            if (call !== 'digest' || file !== FILE) return;
            files.hook.before = undefined;
            files.write(ORIGINAL, 'h\nZ\n');
        };

        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect(viewer.builds).toHaveLength(2);
        expect(viewer.snapshots()).toHaveLength(2);
    });

    it('does not hash the original for a file that changed at the same size', async () => {
        const files = disk(COMPARED);
        const viewer = await open(files, { options });
        files.write(FILE, 'h\nz\nb\n');
        files.forget();
        let hashed_before_build = 0;
        files.hook.before = (call, file) => {
            if (call === 'digest' && file === ORIGINAL && files.count('read') === 0) hashed_before_build += 1;
        };

        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect(viewer.builds).toHaveLength(2);
        expect(hashed_before_build).toBe(0);
    });

    it('is built again when its original could not be read before, and can be now', async () => {
        const files = disk(COMPARED);
        const original = files.files.get(ORIGINAL)!;
        files.files.delete(ORIGINAL);
        vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const viewer = await open(files, { options });
        expect(compared(viewer)).toBe(false);

        files.files.set(ORIGINAL, original);
        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect(compared(viewer)).toBe(true);
    });

    it('degrades to a plain view when its original is gone, though the file is the same', async () => {
        const files = disk(COMPARED);
        const viewer = await open(files, { options });
        files.files.delete(ORIGINAL);
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');

        expect(await viewer.controller.refresh_if_changed()).toBe(true);

        expect(compared(viewer)).toBe(false);
        expect(warning).toHaveBeenCalledOnce();
    });
});

describe('a file that moves while it is checked', () => {
    it('is reported gone when it disappears between the stat and the hash', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        files.hook.before = (call) => { if (call === 'digest') files.files.delete(FILE); };

        await viewer.controller.refresh_if_changed();

        await vi.waitFor(() => expect(error).toHaveBeenCalledWith(
            expect.stringMatching(/^The file was deleted or moved, so .+ could not reload it\.$/u),
        ), { timeout: 5_000 });
        expect(viewer.builds).toEqual([]);
        // What is on screen stays readable.
        expect(await viewer.rows()).toEqual(['a', 'b']);
    });

    it('is checked again, not parsed, when its time moves during the hash', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        let hashes = 0;
        files.hook.before = (call) => {
            if (call === 'digest' && (hashes += 1) === 1) files.write(FILE);
        };

        void viewer.controller.refresh_if_changed();
        await vi.waitFor(() => expect(hashes).toBe(2), { timeout: 5_000 });
        await vi.waitFor(() => expect(files.calls.at(-1)!.call).toBe('stat'));

        expect(viewer.builds).toEqual([]);
        expect(viewer.snapshots()).toHaveLength(1);
    });

    it('shows the new bytes when they are written after the part already hashed', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        let hashes = 0;
        files.hook.before = (call) => {
            // The first hash covers the old bytes; the write lands before the stat after it.
            if (call === 'stat' && hashes === 1) {
                hashes += 1;
                files.write(FILE, 'h\nx\nb\n');
            }
            if (call === 'digest') hashes += 1;
        };

        void viewer.controller.refresh_if_changed();

        await vi.waitFor(() => expect(viewer.snapshots()).toHaveLength(2), { timeout: 5_000 });
        expect(viewer.builds).toHaveLength(1);
        expect(await viewer.rows()).toEqual(['x', 'b']);
    });

    it('is left to a newer event that arrives during the hash', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const viewer = await open(files);
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let hashes = 0;
        files.hook.before = (call) => {
            if (call === 'digest' && (hashes += 1) === 1) return held;
        };
        files.write(FILE);
        const overtaken = viewer.controller.refresh_if_changed();
        await vi.waitFor(() => expect(hashes).toBe(1));

        files.write(FILE, 'h\nx\nb\n');
        const newer = viewer.controller.refresh_if_changed();
        release();

        expect(await Promise.all([overtaken, newer])).toEqual([false, true]);
        // The overtaken check did not go on to parse.
        expect(viewer.builds).toHaveLength(1);
        expect(await viewer.rows()).toEqual(['x', 'b']);
    });

    it('does not stop a newer load when its own last stat answers late', async () => {
        const files = disk({ [FILE]: 'h\na\nb\n' });
        const store = with_in_memory_authority_transactions(versioned_state_store().store);
        let answer_stat!: () => void;
        const late_stat = new Promise<void>((resolve) => { answer_stat = resolve; });
        let let_newer_commit!: () => void;
        const newer_commit = new Promise<void>((resolve) => { let_newer_commit = resolve; });
        let opened = false;
        let stats = 0;
        let staged = 0;
        const viewer = await open(files, {
            fs: {
                ...files.hashing,
                async stat(uri) {
                    const seen = await files.hashing.stat(uri);
                    // The second stat of a check that finds the same bytes is its last.
                    if (opened && (stats += 1) === 2) await late_stat;
                    return seen;
                },
            },
            store: {
                ...store,
                async stage_authority_transaction(...args) {
                    if (opened && (staged += 1) === 1) await newer_commit;
                    return store.stage_authority_transaction(...args);
                },
            },
        });
        opened = true;
        files.write(FILE);
        const overtaken = viewer.controller.refresh_if_changed();
        await vi.waitFor(() => expect(stats).toBe(2));
        files.write(FILE, 'h\nx\nb\n');
        const newer = viewer.controller.refresh_if_changed();
        await vi.waitFor(() => expect(staged).toBe(1));

        answer_stat();
        expect(await overtaken).toBe(false);
        let_newer_commit();

        // At its first try: stopped, it would have built the file again.
        expect(await newer).toBe(true);
        expect(viewer.builds).toHaveLength(1);
        expect(await viewer.rows()).toEqual(['x', 'b']);
    });
});
