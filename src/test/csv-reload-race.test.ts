import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import {
    attach_viewer,
    build_csv_source,
    csv_table_profile,
    plan_csv_save,
    type ViewerProfile,
    type ViewerSourceBuildOptions,
} from '../viewer-controller';
import { dispose_csv_preview, show_csv_preview } from '../csv-preview';
import { CsvDataSource } from '../data-source/csv-source';
import type { DataSource } from '../data-source/interface';
import { acquire_file_coordinator } from '../file-coordinator';
import { FILE_SETTLE_LIMIT_MS } from '../file-settle';
import type { AuthorityFileStateStore } from '../state';
import { versioned_state_store } from './helpers/versioned-state-store';
import * as vscode_mock from './mocks/vscode';
import { fake_viewer_host } from './mocks/host-ports';
import { with_in_memory_authority_transactions } from '../state-authority';
import type { WorkbookSnapshot } from '../viewer-snapshot';
import type { HostMessage } from '../types';
import { sheet_cells, sheet_edits } from './pending-edits-helper';

/**
 * Drive the CSV-table lifecycle through the shared controller, mirroring the
 * old `open_csv_table` entry point: create a mock panel, attach the editable
 * CSV profile, and route disposal the way the custom-editor host does.
 */
const default_state_stores = new Map<string, AuthorityFileStateStore>();

function open_csv_table(
    file_uri: vscode.Uri,
    store?: AuthorityFileStateStore,
    profile = csv_table_profile(),
) {
    let resolved_store = store;
    if (!resolved_store) {
        const key = file_uri.toString();
        resolved_store = default_state_stores.get(key);
        if (!resolved_store) {
            resolved_store = state_store();
            default_state_stores.set(key, resolved_store);
        }
    }
    const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
    const controller = attach_viewer(
        panel as unknown as Parameters<typeof attach_viewer>[0],
        file_uri,
        resolved_store,
        profile,
        fake_viewer_host,
        { requestClose: () => panel.dispose() },
    );
    panel.onDidDispose(() => controller.dispose());
    return panel;
}

const enc = new TextEncoder();

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((r, j) => {
        resolve = r;
        reject = j;
    });
    return { promise, resolve, reject };
}

async function flush_promises(): Promise<void> {
    // Coordinator adoption adds a short serialized authority-establishment hop.
    for (let i = 0; i < 200; i++) {
        await Promise.resolve();
    }
}

function state_store(): AuthorityFileStateStore {
    return with_in_memory_authority_transactions(versioned_state_store().store);
}

function uri(path: string): vscode.Uri {
    return vscode_mock.Uri.file(path) as unknown as vscode.Uri;
}

function view_column(column: number): vscode.ViewColumn {
    return column as vscode.ViewColumn;
}

type WorkbookSnapshotMessage = Extract<HostMessage, { type: 'workbookSnapshot' }>;
type TestWorkbookSnapshot = WorkbookSnapshot & { readonly previewMode: boolean };

function workbook_snapshots(panel: { __messages: unknown[] }): TestWorkbookSnapshot[] {
    return panel.__messages.flatMap((message) => (
        typeof message === 'object'
        && message !== null
        && 'type' in message
        && message.type === 'workbookSnapshot'
        && 'snapshot' in message
            ? [{
                ...(message as WorkbookSnapshotMessage).snapshot,
                previewMode: (message as WorkbookSnapshotMessage)
                    .snapshot.configuration.previewMode,
            }]
            : []
    ));
}

function refresh_snapshots(panel: { __messages: unknown[] }) {
    return workbook_snapshots(panel).filter((snapshot) => snapshot.presentation === 'refresh');
}

function source_refresh_snapshots(panel: { __messages: unknown[] }) {
    return refresh_snapshots(panel).filter((snapshot) => snapshot.reason !== 'other');
}

function initial_snapshots(panel: { __messages: unknown[] }) {
    return workbook_snapshots(panel).filter((snapshot) => snapshot.presentation === 'initial');
}

beforeEach(() => {
    default_state_stores.clear();
    dispose_csv_preview();
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
});

// A test that fails between useFakeTimers and its own useRealTimers must not
// hand fake timers to the next one.
afterEach(() => {
    vi.useRealTimers();
});

describe('CSV reload races', () => {
    it('opens the row-limit setting and loads all rows for this viewer', async () => {
        const bytes = enc.encode('h\na\nb\nc\nd\n');
        vscode_mock.__setConfigurationValue('tableViewer.csvMaxRows', 2);
        vscode_mock.__setStatImplementation(async () => ({
            size: bytes.byteLength,
            mtime: 1,
        }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        const open_setting = vi.spyOn(fake_viewer_host.ui, 'open_setting');
        const panel = open_csv_table(
            uri('/tmp/truncated-load-all.csv'),
            undefined,
            csv_table_profile(fake_viewer_host.config),
        );

        await panel.__receive({ type: 'ready' });
        await flush_promises();
        expect(initial_snapshots(panel).at(-1)).toMatchObject({
            truncationMessage: 'Showing 2 of 4 rows',
            capabilities: { csvEditable: false },
            meta: { sheets: [{ rowCount: 2 }] },
        });

        await panel.__receive({ type: 'openCsvRowLimitSetting' });
        expect(open_setting).toHaveBeenCalledWith('csvMaxRows');

        await panel.__receive({ type: 'loadAllCsvRows' });
        await flush_promises();
        expect(refresh_snapshots(panel).at(-1)).toMatchObject({
            truncationMessage: null,
            capabilities: { csvEditable: true },
            meta: { sheets: [{ rowCount: 4 }] },
        });
    });

    it('opens a file above the configured threshold when the user confirms once', async () => {
        let bytes = enc.encode('h\na\n');
        let mtime = 1;
        let size = 2 * 1024 * 1024;
        let reads = 0;
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async () => ({ size, mtime }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return bytes;
        });
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const panel = open_csv_table(uri('/tmp/oversized-confirmed.csv'));

        await panel.__receive({ type: 'ready' });
        await flush_promises();

        expect(warning).toHaveBeenCalledOnce();
        expect(warning).toHaveBeenCalledWith(
            'This file exceeds the configured file-size threshold.',
            expect.objectContaining({
                modal: true,
                detail: expect.stringContaining('configured to ask before opening files larger than 1 MiB'),
            }),
            'Open Anyway',
            'Change Limit',
        );
        expect(initial_snapshots(panel)).toHaveLength(1);
        expect(reads).toBe(2);

        // The admission holds while the document is open: a change reloads
        // without asking again, the file grown to 1.5 times what was admitted.
        bytes = enc.encode('h\na\nb\n');
        mtime = 2;
        size = 3 * 1024 * 1024;
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(source_refresh_snapshots(panel).at(-1))
            .toMatchObject({ meta: { sheets: [{ rowCount: 2 }] } }));
        expect(warning).toHaveBeenCalledOnce();

        // Past twice what was admitted (2.5 times), it asks again, and Open
        // Anyway admits the new size.
        bytes = enc.encode('h\na\nb\nc\n');
        mtime = 3;
        size = 5 * 1024 * 1024;
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(source_refresh_snapshots(panel).at(-1))
            .toMatchObject({ meta: { sheets: [{ rowCount: 3 }] } }));
        expect(warning).toHaveBeenCalledTimes(2);
        expect(warning).toHaveBeenLastCalledWith(
            'This file exceeds the configured file-size threshold.',
            expect.objectContaining({
                detail: expect.stringMatching(/^The file is 5 MiB\. .* larger than 1 MiB\./),
            }),
            'Open Anyway',
            'Change Limit',
        );

        // 1.5 times the new admission (7.5 MiB, past twice the first) reloads.
        bytes = enc.encode('h\na\nb\nc\nd\n');
        mtime = 4;
        size = 7.5 * 1024 * 1024;
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(source_refresh_snapshots(panel).at(-1))
            .toMatchObject({ meta: { sheets: [{ rowCount: 4 }] } }));
        expect(warning).toHaveBeenCalledTimes(2);
    });

    it('uses one admission and no whole-file read for a file-backed oversized source', async () => {
        const source = await CsvDataSource.create(enc.encode('h\na\n'), ',', 10, {
            firstRowIsHeader: true,
        });
        const build_from_file = vi.fn(async (
            _file_path: string,
            _state: unknown,
            _options?: ViewerSourceBuildOptions,
        ) => ({
            source,
            digest: 'file-backed-digest',
            size: 5 * 1024 * 1024 * 1024,
            mtime: 1,
        }));
        const build_from_buffer = vi.fn(async () => {
            throw new Error('whole-file builder should not run');
        });
        const profile: ViewerProfile = {
            editing: false,
            build_source: build_from_buffer,
            build_file_source: build_from_file,
        };
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async () => ({
            size: 5 * 1024 * 1024 * 1024,
            mtime: 1,
        }));
        const read = vi.fn(async () => {
            throw Object.assign(new Error('greater than 2 GiB'), {
                code: 'ERR_FS_FILE_TOO_LARGE',
            });
        });
        vscode_mock.__setReadFileImplementation(read);
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const panel = open_csv_table(uri('/tmp/file-backed.dta'), undefined, profile);

        await panel.__receive({ type: 'ready' });
        await flush_promises();

        expect(warning).toHaveBeenCalledOnce();
        expect(build_from_file).toHaveBeenCalledOnce();
        expect(build_from_buffer).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(initial_snapshots(panel)).toHaveLength(1);
        const build_options = build_from_file.mock.calls[0][2];
        expect(build_options?.isCancelled?.()).toBe(false);
        panel.dispose();
        expect(build_options?.isCancelled?.()).toBe(true);
    });

    it('does not ask again when an admitted file-backed load is retried', async () => {
        const source = await CsvDataSource.create(enc.encode('h\na\n'), ',', 10, {
            firstRowIsHeader: true,
        });
        let builds = 0;
        const profile: ViewerProfile = {
            editing: false,
            async build_source() {
                throw new Error('whole-file builder should not run');
            },
            async build_file_source() {
                builds += 1;
                if (builds === 1) throw new Error('transient open failure');
                return {
                    source,
                    digest: 'retried-file-backed-digest',
                    size: 5 * 1024 * 1024 * 1024,
                    mtime: 1,
                };
            },
        };
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async () => ({
            size: 5 * 1024 * 1024 * 1024,
            mtime: 1,
        }));
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const panel = open_csv_table(uri('/tmp/retried-file-backed.dta'), undefined, profile);

        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_snapshots(panel)).toHaveLength(1));

        expect(builds).toBe(2);
        expect(warning).toHaveBeenCalledOnce();
    });

    it('closes every file-backed source whose observed stat misses the admitted file', async () => {
        const closed: ReturnType<typeof vi.fn>[] = [];
        const profile: ViewerProfile = {
            editing: false,
            async build_source() {
                throw new Error('whole-file builder should not run');
            },
            async build_file_source() {
                const source = await CsvDataSource.create(enc.encode('h\na\n'), ',', 10, {
                    firstRowIsHeader: true,
                });
                const close = vi.spyOn(source, 'close');
                closed.push(close);
                return {
                    source,
                    digest: 'mismatched-source',
                    size: 5 * 1024 * 1024 * 1024 - 1,
                    mtime: 1,
                };
            },
        };
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async () => ({
            size: 5 * 1024 * 1024 * 1024,
            mtime: 1,
        }));
        vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const panel = open_csv_table(uri('/tmp/mismatched-file-backed.dta'), undefined, profile);

        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());

        expect(closed).toHaveLength(4);
        for (const close of closed) expect(close).toHaveBeenCalledOnce();
    });

    it('does not deduplicate different file-backed content with the same stat', async () => {
        const first = await CsvDataSource.create(enc.encode('h\na\n'), ',', 10, {
            firstRowIsHeader: true,
        });
        const second = await CsvDataSource.create(enc.encode('h\nb\n'), ',', 10, {
            firstRowIsHeader: true,
        });
        const first_close = vi.spyOn(first, 'close');
        let builds = 0;
        const profile: ViewerProfile = {
            editing: false,
            async build_source() {
                throw new Error('whole-file builder should not run');
            },
            async build_file_source() {
                const source = builds++ === 0 ? first : second;
                return {
                    source,
                    digest: source === first ? 'content-a' : 'content-b',
                    size: 5 * 1024 * 1024 * 1024,
                    mtime: 1,
                };
            },
        };
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async () => ({
            size: 5 * 1024 * 1024 * 1024,
            mtime: 1,
        }));
        vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const panel = open_csv_table(uri('/tmp/same-stat-file-backed.dta'), undefined, profile);

        await panel.__receive({ type: 'ready' });
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(refresh_snapshots(panel)).toHaveLength(1));

        expect(builds).toBe(2);
        expect(first_close).toHaveBeenCalledOnce();
    });

    it('saves output above the threshold after the file is admitted through Open Anyway', async () => {
        const bytes = enc.encode('h\na\n');
        const saved = 'x'.repeat(1024 * 1024);
        const writes: Uint8Array[] = [];
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async () => ({
            size: 2 * 1024 * 1024,
            mtime: 1,
        }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            writes.push(new Uint8Array(content));
        });
        vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Open Anyway' as never);
        const panel = open_csv_table(uri('/tmp/oversized-save.csv'));

        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        await panel.__receive({ type: 'saveCsv', edits: { '0:0': saved } });

        expect(writes).toHaveLength(1);
        expect(writes[0].byteLength).toBe(saved.length + 3);
        expect(writes[0].subarray(0, 2)).toEqual(enc.encode('h\n'));
        expect(writes[0].at(-1)).toBe(0x0a);
        expect(writes[0].subarray(2, -1).every(byte => byte === 0x78)).toBe(true);
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'saveResult',
            success: true,
        }));
    });

    it('closes an initially loading viewer when the user declines an oversized file', async () => {
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async () => ({ size: 2 * 1024 * 1024, mtime: 1 }));
        const read = vi.fn(async () => enc.encode('h\na\n'));
        vscode_mock.__setReadFileImplementation(read);
        vi.spyOn(vscode_mock.window, 'showWarningMessage').mockResolvedValue(undefined as never);
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const panel = open_csv_table(uri('/tmp/oversized-declined.csv'));
        const close = vi.spyOn(panel, 'dispose');

        await panel.__receive({ type: 'ready' });
        await flush_promises();

        expect(close).toHaveBeenCalledOnce();
        expect(read).not.toHaveBeenCalled();
        expect(initial_snapshots(panel)).toHaveLength(0);
        expect(error).not.toHaveBeenCalled();
    });

    it('ignores an Open Anyway choice after the viewer is disposed', async () => {
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async () => ({ size: 2 * 1024 * 1024, mtime: 1 }));
        const read = vi.fn(async () => enc.encode('h\na\n'));
        vscode_mock.__setReadFileImplementation(read);
        const choice = deferred<unknown>();
        vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockReturnValue(choice.promise);
        const panel = open_csv_table(uri('/tmp/oversized-stale-choice.csv'));

        const ready = panel.__receive({ type: 'ready' });
        await flush_promises();
        panel.dispose();
        choice.resolve('Open Anyway');
        await ready;
        await flush_promises();

        expect(read).not.toHaveBeenCalled();
        expect(initial_snapshots(panel)).toHaveLength(0);
    });

    it('opens the exact limit setting and closes the initially loading viewer', async () => {
        vscode_mock.__setConfigurationValue('tableViewer.maxFileSizeMiB', 1);
        vscode_mock.__setStatImplementation(async () => ({ size: 2 * 1024 * 1024, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        vi.spyOn(vscode_mock.window, 'showWarningMessage')
            .mockResolvedValue('Change Limit' as never);
        const open_setting = vi.spyOn(fake_viewer_host.ui, 'open_setting');
        const panel = open_csv_table(uri('/tmp/oversized-configure.csv'));
        const close = vi.spyOn(panel, 'dispose');

        await panel.__receive({ type: 'ready' });
        await flush_promises();

        expect(open_setting).toHaveBeenCalledWith('maxFileSizeMiB');
        expect(close).toHaveBeenCalledOnce();
        expect(initial_snapshots(panel)).toHaveLength(0);
    });

    it('uses only native metadata and resends an active source on a new ready epoch', async () => {
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return enc.encode('h\na\n');
        });
        open_csv_table(uri('/tmp/native-only.csv'));
        const panel = vscode_mock.__getPanels()[0];

        await panel.__receive({ type: 'ready' });
        await flush_promises();
        const first = workbook_snapshots(panel).at(-1)!;
        await panel.__receive({ type: 'ready' });
        await flush_promises();
        const second = workbook_snapshots(panel).at(-1)!;

        expect(second.identity).not.toEqual(first.identity);
        expect(second.generation).toBe(first.generation);
        expect(second.sourceGeneration).toBe(first.sourceGeneration);
        expect(reads).toBe(2);
    });

    it('requires an exact current snapshot ACK before CSV save', async () => {
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        open_csv_table(uri('/tmp/ack-save.csv'));
        const panel = vscode_mock.__getPanels()[0];
        panel.__autoAckSnapshots = false;
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        const delivered = workbook_snapshots(panel).at(-1)!;

        await panel.__receive({ type: 'saveCsv', edits: {} });
        expect(panel.__messages.at(-1)).toEqual(expect.objectContaining({ type: 'saveResult', success: false }));
        await panel.__receive({
            type: 'snapshotApplied',
            identity: { ...delivered.identity, deliveryId: 999 },
            disposition: 'applied',
        });
        await panel.__receive({ type: 'saveCsv', edits: {} });
        expect(panel.__messages.at(-1)).toEqual(expect.objectContaining({ type: 'saveResult', success: false }));

        await panel.__receive({
            type: 'snapshotApplied',
            identity: delivered.identity,
            disposition: 'duplicate',
        });
        await panel.__receive({ type: 'saveCsv', edits: {} });
        expect(panel.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: true }));
    });

    it('mock event disposables unregister handlers', async () => {
        let calls = 0;
        const watcher = vscode_mock.workspace.createFileSystemWatcher();
        const disposable = watcher.onDidChange(() => { calls++; });

        disposable.dispose();
        await watcher.__fireChange();

        expect(calls).toBe(0);
    });

    it('shares one watcher while each panel refreshes independently', async () => {
        const file_path = '/tmp/shared-watchers.csv';
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return enc.encode('h\na\n');
        });

        open_csv_table(uri(file_path));
        open_csv_table(uri(file_path));
        const panels = vscode_mock.__getPanels();
        await panels[0].__receive({ type: 'ready' });
        await panels[1].__receive({ type: 'ready' });

        const watchers = vscode_mock.__getActiveWatchers();
        expect(watchers).toHaveLength(1);
        const authority = acquire_file_coordinator(file_path);
        expect(authority.authority()).toMatchObject({
            physicalRevision: 1,
            projectionRevision: 0,
            authorityRevision: 1,
        });

        const reads_before_refresh = reads;
        await watchers[0].__fireChange();
        expect(reads - reads_before_refresh).toBe(4);
        expect(authority.authority()).toMatchObject({
            physicalRevision: 1,
            projectionRevision: 0,
            authorityRevision: 1,
        });

        panels[0].dispose();
        expect(vscode_mock.__getActiveWatchers()).toHaveLength(1);
        panels[1].dispose();
        authority.dispose();
        expect(vscode_mock.__getActiveWatchers()).toHaveLength(0);
    });

    it('shares a watcher between preview and table while building separate sources', async () => {
        let reads = 0;
        const file_path = '/tmp/preview-table-shared.csv';
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return enc.encode('h\na\n');
        });

        show_csv_preview(
            uri(file_path),
            uri('/ext'),
            state_store(),
            view_column(vscode_mock.ViewColumn.Active),
        );
        open_csv_table(uri(file_path));
        const panels = vscode_mock.__getPanels();
        await panels[0].__receive({ type: 'ready' });
        await panels[1].__receive({ type: 'ready' });
        expect(vscode_mock.__getActiveWatchers()).toHaveLength(1);

        const reads_before_refresh = reads;
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        expect(reads - reads_before_refresh).toBe(4);
    });

    it('re-adopts a shared same-digest event only for an unacknowledged panel', async () => {
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));

        open_csv_table(uri('/tmp/shared-ack.csv'));
        open_csv_table(uri('/tmp/shared-ack.csv'));
        const [acknowledged, unacknowledged] = vscode_mock.__getPanels();
        unacknowledged.__autoAckSnapshots = false;
        await acknowledged.__receive({ type: 'ready' });
        await unacknowledged.__receive({ type: 'ready' });
        const unacknowledged_initial = workbook_snapshots(unacknowledged).at(-1)!;

        await vscode_mock.__getActiveWatchers()[0].__fireChange();

        expect(refresh_snapshots(acknowledged)).toHaveLength(0);
        const recovered = workbook_snapshots(unacknowledged).at(-1)!;
        expect(recovered.sourceGeneration).toBeGreaterThan(
            unacknowledged_initial.sourceGeneration,
        );
    });

    it('coalesces delete-create-change into one panel-local build per subscriber', async () => {
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return enc.encode('h\na\n');
        });

        open_csv_table(uri('/tmp/coalesced-shared.csv'));
        open_csv_table(uri('/tmp/coalesced-shared.csv'));
        const panels = vscode_mock.__getPanels();
        await panels[0].__receive({ type: 'ready' });
        await panels[1].__receive({ type: 'ready' });
        const reads_before_refresh = reads;
        const watcher = vscode_mock.__getActiveWatchers()[0];

        await Promise.all([
            watcher.__fireDelete(),
            watcher.__fireCreate(),
            watcher.__fireChange(),
        ]);

        expect(reads - reads_before_refresh).toBe(4);
        expect(refresh_snapshots(panels[0])).toHaveLength(0);
        expect(refresh_snapshots(panels[1])).toHaveLength(0);
    });

    it('lets another panel finish when one shared-event parser fails', async () => {
        let bytes = enc.encode('h\na\n');
        let fail_first_panel = false;
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        const base_profile = csv_table_profile();
        const failing_profile = {
            ...base_profile,
            async build_source(raw: Uint8Array, file_path: string, state: Parameters<typeof base_profile.build_source>[2]) {
                if (fail_first_panel) throw new Error('panel parser failed');
                return base_profile.build_source(raw, file_path, state);
            },
        };
        const first = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'first');
        const second = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'second');
        const shared_store = state_store();
        const first_controller = attach_viewer(
            first as unknown as Parameters<typeof attach_viewer>[0],
            uri('/tmp/shared-parser.csv'),
            shared_store,
            failing_profile,
            fake_viewer_host,
        );
        const second_controller = attach_viewer(
            second as unknown as Parameters<typeof attach_viewer>[0],
            uri('/tmp/shared-parser.csv'),
            shared_store,
            csv_table_profile(),
            fake_viewer_host,
        );
        await first.__receive({ type: 'ready' });
        await second.__receive({ type: 'ready' });
        fail_first_panel = true;
        bytes = enc.encode('h\na\nb\n');

        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(refresh_snapshots(second)).toHaveLength(1));
        expect(refresh_snapshots(first)).toHaveLength(0);

        first_controller.dispose();
        second_controller.dispose();
    });

    it('lets a newer episode pass a stalled panel load without blocking peers', async () => {
        let bytes = enc.encode('h\na\n');
        let mtime = 1;
        let builds = 0;
        const stalled = deferred<DataSource>();
        const stalled_started = deferred<DataSource>();
        vscode_mock.__setStatImplementation(async () => ({
            size: bytes.byteLength,
            mtime,
        }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        const base_profile = csv_table_profile();
        const stalling_profile = {
            ...base_profile,
            async build_source(raw: Uint8Array, file_path: string, state: Parameters<typeof base_profile.build_source>[2]) {
                builds += 1;
                const built = await base_profile.build_source(raw, file_path, state);
                if (builds === 2) {
                    stalled_started.resolve(built);
                    return stalled.promise;
                }
                return built;
            },
        };
        const stalled_panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'stalled');
        const healthy_panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'healthy');
        const shared_store = state_store();
        const stalled_controller = attach_viewer(
            stalled_panel as unknown as Parameters<typeof attach_viewer>[0],
            uri('/tmp/stalled-shared.csv'),
            shared_store,
            stalling_profile,
            fake_viewer_host,
        );
        const healthy_controller = attach_viewer(
            healthy_panel as unknown as Parameters<typeof attach_viewer>[0],
            uri('/tmp/stalled-shared.csv'),
            shared_store,
            csv_table_profile(),
            fake_viewer_host,
        );
        await stalled_panel.__receive({ type: 'ready' });
        await healthy_panel.__receive({ type: 'ready' });
        const watcher = vscode_mock.__getActiveWatchers()[0];

        bytes = enc.encode('h\na\nb\n');
        mtime = 2;
        await watcher.__fireChange();
        const stale_source = await stalled_started.promise;
        await vi.waitFor(() => expect(refresh_snapshots(healthy_panel)).toHaveLength(1));

        bytes = enc.encode('h\na\nb\nc\n');
        mtime = 3;
        await watcher.__fireChange();
        await vi.waitFor(() => expect(refresh_snapshots(healthy_panel)).toHaveLength(2));
        await vi.waitFor(() => expect(refresh_snapshots(stalled_panel)).toHaveLength(1));

        const stale_close = vi.spyOn(stale_source, 'close');
        stalled.resolve(stale_source);
        await flush_promises();
        expect(stale_close).toHaveBeenCalledTimes(1);
        expect(refresh_snapshots(stalled_panel)).toHaveLength(1);

        stalled_controller.dispose();
        healthy_controller.dispose();
    });

    it.each(['ENOENT', 'FileNotFound'])(
        'retains the adopted view across %s delete retries and recovers on create',
        async (code) => {
            let deleted = false;
            let bytes = enc.encode('h\na\n');
            vscode_mock.__setStatImplementation(async () => {
                if (deleted) throw Object.assign(new Error('not found'), { code });
                return { size: bytes.byteLength, mtime: 1 };
            });
            vscode_mock.__setReadFileImplementation(async () => bytes);
            open_csv_table(uri('/tmp/delete-create.csv'));
            const panel = vscode_mock.__getPanels()[0];
            await panel.__receive({ type: 'ready' });
            const error_spy = vi.spyOn(vscode_mock.window, 'showErrorMessage');
            vi.useFakeTimers();
            deleted = true;

            await vscode_mock.__getActiveWatchers()[0].__fireDelete();
            await vi.advanceTimersByTimeAsync(500);

            expect(refresh_snapshots(panel)).toHaveLength(0);
            expect(error_spy).toHaveBeenCalledTimes(1);
            expect(error_spy).toHaveBeenCalledWith(
                'The file was deleted or moved, so Table Viewer could not reload it.',
            );

            deleted = false;
            bytes = enc.encode('h\na\nb\n');
            await vscode_mock.__getActiveWatchers()[0].__fireCreate();
            await vi.waitFor(() => expect(refresh_snapshots(panel)).toHaveLength(1));
            expect(refresh_snapshots(panel)[0].meta.sheets[0].rowCount).toBe(2);
            vi.useRealTimers();
        },
    );

    it('closes a same-digest dedup candidate without transferring it', async () => {
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');

        open_csv_table(uri('/tmp/dedup-ownership.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await vscode_mock.__getWatchers()[0].__fireChange();

        expect(close_spy).toHaveBeenCalledTimes(1);
        expect(refresh_snapshots(panel)).toHaveLength(0);
        panel.dispose();
        expect(close_spy).toHaveBeenCalledTimes(2);
    });

    it('delivers the latest durable panel state after physical finalization', async () => {
        const file_path = '/tmp/receipt-state.csv';
        const versioned = versioned_state_store({
            pendingEdits: sheet_edits({ '0:0': 'committed' }),
        });
        const base = with_in_memory_authority_transactions(versioned.store);
        const store: AuthorityFileStateStore = {
            ...base,
            async finalize_authority_transaction(path, id) {
                const finalized = await base.finalize_authority_transaction(path, id);
                if (finalized.type === 'finalized') {
                    await versioned.store.compare_and_set(
                        path,
                        finalized.snapshot.revision,
                        { pendingEdits: sheet_edits({ '0:0': 'later' }) },
                    );
                }
                return finalized;
            },
        };
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));

        open_csv_table(uri(file_path), store);
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        expect(initial_snapshots(panel)[0]).toMatchObject({
            state: { pendingEdits: sheet_edits({ '0:0': 'later' }) },
        });
        expect(sheet_cells(versioned.get_state(file_path).pendingEdits)).toEqual({ '0:0': 'later' });
    });

    it('adopts a candidate reconciled from an exact committed finalization', async () => {
        const versioned = versioned_state_store();
        const base = with_in_memory_authority_transactions(versioned.store);
        const store: AuthorityFileStateStore = {
            ...base,
            async finalize_authority_transaction(path, id) {
                await base.finalize_authority_transaction(path, id);
                throw new Error('reported after commit');
            },
        };
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));

        open_csv_table(uri('/tmp/reconciled-commit.csv'), store);
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        expect(initial_snapshots(panel)).toHaveLength(1);
        expect(close_spy).not.toHaveBeenCalled();
        panel.dispose();
        expect(close_spy).toHaveBeenCalledTimes(1);
    });

    it('recovers when successful finalization is followed by a transient inspect failure', async () => {
        const versioned = versioned_state_store();
        const base = with_in_memory_authority_transactions(versioned.store);
        let injected = false;
        let fail_inspect = false;
        const store: AuthorityFileStateStore = {
            ...base,
            async finalize_authority_transaction(path, id) {
                const local = await base.finalize_authority_transaction(path, id);
                if (local.type === 'finalized' && !injected && id.startsWith('physical:')) {
                    injected = true;
                    const current = await base.read(path);
                    await base.stage_authority_transaction(path, {
                        id: 'post-finalize-sequence',
                        kind: 'physical',
                        ordinal: 999,
                        expectedStateRevision: current.revision,
                        expectedCommitSequence: local.authority.commitSequence,
                        physicalDigest: local.authority.physicalDigest,
                    });
                    await base.finalize_authority_transaction(path, 'post-finalize-sequence');
                    fail_inspect = true;
                }
                return local;
            },
            async inspect_authority_transaction(path, id) {
                if (fail_inspect && id.startsWith('physical:')) {
                    fail_inspect = false;
                    throw new Error('transient inspect failure');
                }
                return base.inspect_authority_transaction(path, id);
            },
        };
        let bytes = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.length, mtime: bytes.length }));
        vscode_mock.__setReadFileImplementation(async () => bytes);

        open_csv_table(uri('/tmp/post-finalize-inspect.csv'), store);
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_snapshots(panel)).toHaveLength(1));

        bytes = enc.encode('h\na\nb\n');
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(refresh_snapshots(panel)).toHaveLength(1));
    });

    it('never transfers a candidate after advanced finalization reconciliation', async () => {
        const versioned = versioned_state_store();
        const base = with_in_memory_authority_transactions(versioned.store);
        const store: AuthorityFileStateStore = {
            ...base,
            async finalize_authority_transaction(path, id) {
                const local = await base.finalize_authority_transaction(path, id);
                if (local.type !== 'finalized') return local;
                await base.stage_authority_transaction(path, {
                    id: 'external-advance',
                    kind: 'physical',
                    ordinal: 999,
                    expectedStateRevision: local.snapshot.revision,
                    expectedCommitSequence: local.authority.commitSequence,
                    physicalDigest: 'external-digest',
                });
                await base.finalize_authority_transaction(path, 'external-advance');
                throw new Error('ambiguous finalization');
            },
        };
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));

        open_csv_table(uri('/tmp/advanced-finalization.csv'), store);
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        expect(initial_snapshots(panel)).toHaveLength(0);
        expect(refresh_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
        panel.dispose();
        expect(close_spy).toHaveBeenCalledTimes(1);
    });

    it('observes authority advancement reported by staging without retrying forever', async () => {
        const versioned = versioned_state_store();
        const base = with_in_memory_authority_transactions(versioned.store);
        let advanced = false;
        const store: AuthorityFileStateStore = {
            ...base,
            async stage_authority_transaction(path, input) {
                if (!advanced) {
                    advanced = true;
                    await base.stage_authority_transaction(path, {
                        id: 'external-stage-advance',
                        kind: 'physical',
                        ordinal: 999,
                        expectedStateRevision: input.expectedStateRevision,
                        expectedCommitSequence: input.expectedCommitSequence,
                        physicalDigest: 'external-digest',
                    });
                    await base.finalize_authority_transaction(path, 'external-stage-advance');
                }
                return base.stage_authority_transaction(path, input);
            },
        };
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));

        open_csv_table(uri('/tmp/stage-authority-advance.csv'), store);
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        expect(initial_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
        panel.dispose();
    });

    it('uses a preferred file-backed source even when the Stata file is small', async () => {
        const source = await CsvDataSource.create(enc.encode('h\na\n'), ',', 10, {
            firstRowIsHeader: true,
        });
        const build_from_file = vi.fn(async () => ({
            source,
            digest: 'file-backed-digest',
            size: 1_024,
            mtime: 1,
        }));
        const build_from_buffer = vi.fn(async () => {
            throw new Error('whole-file builder should not run');
        });
        const profile: ViewerProfile = {
            editing: false,
            build_source: build_from_buffer,
            build_file_source: build_from_file,
            prefer_file_source: true,
        };
        vscode_mock.__setStatImplementation(async () => ({ size: 1_024, mtime: 1 }));
        const read = vi.fn(async () => {
            throw new Error('whole-file read should not run');
        });
        vscode_mock.__setReadFileImplementation(read);
        const panel = open_csv_table(uri('/tmp/wide.dta'), undefined, profile);

        await panel.__receive({ type: 'ready' });
        await flush_promises();

        expect(build_from_file).toHaveBeenCalledOnce();
        expect(build_from_buffer).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(initial_snapshots(panel)).toHaveLength(1);
        panel.dispose();
    });

    it('observes authority advancement returned by finalization without a receipt', async () => {
        const versioned = versioned_state_store();
        const base = with_in_memory_authority_transactions(versioned.store);
        let advanced = false;
        const store: AuthorityFileStateStore = {
            ...base,
            async finalize_authority_transaction(path, id) {
                if (!advanced) {
                    advanced = true;
                    const snapshot = await base.read(path);
                    const authority = await base.read_authority(path);
                    await base.stage_authority_transaction(path, {
                        id: 'external-finalize-advance',
                        kind: 'physical',
                        ordinal: 999,
                        expectedStateRevision: snapshot.revision,
                        expectedCommitSequence: authority.commitSequence,
                        physicalDigest: 'external-digest',
                    });
                    await base.finalize_authority_transaction(
                        path,
                        'external-finalize-advance',
                    );
                }
                return base.finalize_authority_transaction(path, id);
            },
        };
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));

        open_csv_table(uri('/tmp/finalize-authority-advance.csv'), store);
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        expect(initial_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
        panel.dispose();
    });

    it('CSV table ignores an older reload and sends an initial snapshot when the newer reload is first delivery', async () => {
        const older = deferred<Uint8Array>();
        const newer = deferred<Uint8Array>();
        // Each candidate is read once to parse and once immediately before
        // adoption. The newer candidate completes verification first.
        const reads = [older, newer, newer, older];
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        let mtime = 0;

        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: Math.min(++mtime, 2) }));
        vscode_mock.__setReadFileImplementation(async () => reads.shift()!.promise);

        open_csv_table(uri('/tmp/race.csv'));
        const watcher = vscode_mock.__getWatchers()[0];
        const first_reload = watcher.__fireChange();
        const second_reload = watcher.__fireChange();

        newer.resolve(enc.encode('h\nn\n1\n2\n'));
        await second_reload;
        older.resolve(enc.encode('h\nold\n'));
        await first_reload;

        const panel = vscode_mock.__getPanels()[0];
        expect(workbook_snapshots(panel)).toHaveLength(0);
        await panel.__receive({ type: 'ready' });
        const metas = initial_snapshots(panel);
        expect(metas).toHaveLength(1);
        expect(metas[0].meta.sheets[0].rowCount).toBe(3);
        expect(refresh_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
    });

    it('retains candidate ownership when replacing the previous source throws', async () => {
        let current = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => current);
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');

        open_csv_table(uri('/tmp/adoption-close-throw.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        current = enc.encode('h\nb\n');
        close_spy.mockImplementationOnce(() => { throw new Error('old close failed'); });

        await vscode_mock.__getWatchers()[0].__fireChange();

        // Installation and transfer are confirmed before old-source cleanup. The
        // The new adoption is installed before old-source cleanup; its snapshot
        // may already be posted even when closing the old source throws.
        expect(close_spy).toHaveBeenCalledTimes(1);
        expect(refresh_snapshots(panel)).toHaveLength(1);
        panel.dispose();
        expect(close_spy).toHaveBeenCalledTimes(2);
    });

    it('keeps transferred ownership unambiguous during reentrant panel disposal', async () => {
        let current = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => current);
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');

        open_csv_table(uri('/tmp/reentrant-adoption-disposal.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        current = enc.encode('h\nb\n');
        close_spy.mockImplementationOnce(() => { panel.dispose(); });

        await vscode_mock.__getWatchers()[0].__fireChange();

        expect(refresh_snapshots(panel)).toHaveLength(1);
        expect(close_spy).toHaveBeenCalledTimes(2);
        panel.dispose();
        expect(close_spy).toHaveBeenCalledTimes(2);
    });

    it('does not install an older commit after a newer reload supersedes finalization', async () => {
        const versioned = versioned_state_store();
        const base = with_in_memory_authority_transactions(versioned.store);
        let finalize_calls = 0;
        let mark_old_finalizing!: () => void;
        const old_finalizing = new Promise<void>((resolve) => {
            mark_old_finalizing = resolve;
        });
        let release_old!: () => void;
        const old_gate = new Promise<void>((resolve) => { release_old = resolve; });
        const store: AuthorityFileStateStore = {
            ...base,
            async finalize_authority_transaction(path, id) {
                finalize_calls += 1;
                if (finalize_calls === 2) {
                    mark_old_finalizing();
                    await old_gate;
                }
                return base.finalize_authority_transaction(path, id);
            },
        };
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 20, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            if (reads <= 2) return enc.encode('h\noriginal\n');
            if (reads <= 4) return enc.encode('h\nstale\nextra\n');
            throw new Error('newer reload failed');
        });
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');

        open_csv_table(uri('/tmp/finalization-supersession.csv'), store);
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        const initial = initial_snapshots(panel)[0] as unknown as {
            generation: number;
            sourceGeneration: number;
        };
        const watcher = vscode_mock.__getWatchers()[0];
        const old_reload = watcher.__fireChange();
        await old_finalizing;
        await watcher.__fireChange();
        release_old();
        await old_reload;
        await flush_promises();

        expect(refresh_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
        await panel.__receive({
            type: 'requestRows',
            sheetIndex: 0,
            startRow: 0,
            count: 1,
            requestId: 'retained-source',
            generation: initial.generation,
            sourceGeneration: initial.sourceGeneration,
        });
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'retained-source',
            rows: [[expect.objectContaining({ raw: 'original' })]],
        }));
        panel.dispose();
        expect(close_spy).toHaveBeenCalledTimes(2);
    });

    it('reloads changed bytes even when stat metadata is unchanged', async () => {
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return reads <= 2
                ? enc.encode('h\na\n')
                : enc.encode('h\nb\nc\n');
        });

        open_csv_table(uri('/tmp/same-stat.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await vscode_mock.__getWatchers()[0].__fireChange();

        expect(refresh_snapshots(panel).at(-1)?.meta.sheets[0].rowCount).toBe(2);
    });

    it('ignores a delayed initial post after a newer initial adoption fails delivery', async () => {
        let current = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => current);
        open_csv_table(uri('/tmp/delayed-initial-delivery.csv'));
        const panel = vscode_mock.__getPanels()[0];
        const original_post = panel.webview.postMessage.bind(panel.webview);
        const older_post = deferred<boolean>();
        const older_started = deferred<void>();
        const attempts: Array<{ generation: number; sourceGeneration: number }> = [];
        vi.spyOn(panel.webview, 'postMessage').mockImplementation(async (message: any) => {
            if (message?.type === 'workbookSnapshot') {
                attempts.push({
                    generation: message.snapshot.generation,
                    sourceGeneration: message.snapshot.sourceGeneration,
                });
                if (attempts.length === 1) {
                    older_started.resolve(undefined);
                    return older_post.promise;
                }
                if (attempts.length === 2) return false;
            }
            return original_post(message);
        });

        const ready = panel.__receive({ type: 'ready' });
        await older_started.promise;
        current = enc.encode('h\nb\n');
        const watcher = vscode_mock.__getWatchers()[0];
        await watcher.__fireChange();
        older_post.resolve(true);
        await ready;

        // The successful A post cannot make B initial/delivered. A same-digest B
        // event must re-adopt and retry the initial snapshot rather than
        // deduplicating or switching prematurely to a refresh presentation.
        await watcher.__fireChange();
        expect(attempts).toEqual([
            { generation: 1, sourceGeneration: 1 },
            { generation: 1, sourceGeneration: 1 },
            { generation: 2, sourceGeneration: 2 },
        ]);
        expect(initial_snapshots(panel).at(-1)).toMatchObject({
            generation: 2,
            sourceGeneration: 2,
        });
        expect(refresh_snapshots(panel)).toHaveLength(0);
    });

    it('counts the source re-adoption, not the failed initial metadata post', async () => {
        vi.useFakeTimers();
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        open_csv_table(uri('/tmp/initial-delivery.csv'));
        const panel = vscode_mock.__getPanels()[0];
        const original_post = panel.webview.postMessage.bind(panel.webview);
        let initial_snapshots_attempts = 0;
        vi.spyOn(panel.webview, 'postMessage').mockImplementation(async (message: unknown) => {
            if (
                typeof message === 'object'
                && message !== null
                && 'type' in message
                && message.type === 'workbookSnapshot'
            ) {
                initial_snapshots_attempts += 1;
                if (initial_snapshots_attempts === 1) return false;
            }
            return original_post(message);
        });

        await panel.__receive({ type: 'ready' });
        await vi.advanceTimersByTimeAsync(50);

        expect(initial_snapshots_attempts).toBe(2);
        expect(initial_snapshots(panel)).toMatchObject([{
            sourceGeneration: 1,
            generation: 1,
        }]);
        await vscode_mock.__getWatchers()[0].__fireChange();
        expect(initial_snapshots_attempts).toBe(2);
        vi.useRealTimers();
    });

    it('does not credit a delayed older post to a newer failed adoption', async () => {
        let current = enc.encode('h\ninitial\n');
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => current);
        open_csv_table(uri('/tmp/delayed-delivery.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        const original_post = panel.webview.postMessage.bind(panel.webview);
        const older_post = deferred<boolean>();
        const older_started = deferred<void>();
        const attempts: Array<{ generation: number; sourceGeneration: number }> = [];
        vi.spyOn(panel.webview, 'postMessage').mockImplementation(async (message: any) => {
            if (message?.type === 'workbookSnapshot') {
                attempts.push({
                    generation: message.snapshot.generation,
                    sourceGeneration: message.snapshot.sourceGeneration,
                });
                if (attempts.length === 1) {
                    older_started.resolve(undefined);
                    return older_post.promise;
                }
                if (attempts.length === 2) return false;
            }
            return original_post(message);
        });

        const watcher = vscode_mock.__getWatchers()[0];
        current = enc.encode('h\na\n');
        const older_reload = watcher.__fireChange();
        await older_started.promise;

        current = enc.encode('h\nb\n');
        await watcher.__fireChange();
        older_post.resolve(true);
        await older_reload;

        await panel.__receive({ type: 'saveCsv', edits: {} });
        expect(panel.__messages.at(-1)).toEqual(expect.objectContaining({ type: 'saveResult', success: false }));

        // The same B digest must not deduplicate: only a B metadata post can mark
        // this adoption delivered. The third event therefore reparses and posts.
        await watcher.__fireChange();
        expect(attempts).toEqual([
            { generation: 2, sourceGeneration: 2 },
            { generation: 2, sourceGeneration: 2 },
            { generation: 3, sourceGeneration: 3 },
        ]);
        expect(refresh_snapshots(panel).at(-1)).toMatchObject({
            generation: 3,
            sourceGeneration: 3,
            meta: { sheets: [{ rowCount: 1 }] },
        });
    });

    it('does not deduplicate a same-digest watcher after failed reload delivery', async () => {
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        let current = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => current);
        open_csv_table(uri('/tmp/reload-delivery.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        current = enc.encode('h\nb\nc\n');
        const original_post = panel.webview.postMessage.bind(panel.webview);
        let reload_attempts = 0;
        vi.spyOn(panel.webview, 'postMessage').mockImplementation(async (message: unknown) => {
            if (
                typeof message === 'object'
                && message !== null
                && 'type' in message
                && message.type === 'workbookSnapshot'
            ) {
                reload_attempts += 1;
                if (reload_attempts === 1) return false;
            }
            return original_post(message);
        });

        const watcher = vscode_mock.__getWatchers()[0];
        await watcher.__fireChange();
        await watcher.__fireChange();

        expect(reload_attempts).toBe(2);
        expect(source_refresh_snapshots(panel)).toMatchObject([{
            sourceGeneration: 2,
            generation: 2,
            meta: { sheets: [{ rowCount: 2 }] },
        }]);
        expect(close_spy).toHaveBeenCalledTimes(2);
    });

    it('rejects stale same-stat parsed bytes and retries the current snapshot', async () => {
        vi.useFakeTimers();
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            if (reads <= 2) return enc.encode('h\na\n');
            if (reads === 3) return enc.encode('h\nstale\n');
            return enc.encode('h\n1\n2\n3\n');
        });
        open_csv_table(uri('/tmp/same-stat-snapshot.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.advanceTimersByTimeAsync(50);

        expect(refresh_snapshots(panel)).toMatchObject([{
            meta: { sheets: [{ rowCount: 3 }] },
        }]);
        vi.useRealTimers();
    });

    it('reports initial-load failure and closes the empty viewer after retries', async () => {
        vi.useFakeTimers();
        let mtime = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: ++mtime }));
        let reads = 0;
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return enc.encode('h\na\n');
        });
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        const error_dismissed = deferred<undefined>();
        const error_spy = vi.spyOn(vscode_mock.window, 'showErrorMessage')
            .mockReturnValue(error_dismissed.promise);
        open_csv_table(uri('/tmp/stale-initial-retry.csv'));
        const panel = vscode_mock.__getPanels()[0];
        const panel_close = vi.spyOn(panel, 'dispose');

        await panel.__receive({ type: 'ready' });
        // A file whose stat changes on every look is still being written, so
        // the load waits for it to settle, up to the limit, before reporting.
        await vi.advanceTimersByTimeAsync(FILE_SETTLE_LIMIT_MS);
        await vi.waitFor(() => expect(error_spy).toHaveBeenCalledOnce());

        expect(initial_snapshots(panel)).toHaveLength(0);
        // Every candidate built along the way was closed.
        expect(close_spy).toHaveBeenCalledTimes(reads);
        expect(error_spy).toHaveBeenCalledWith(
            'The file changed while it was being refreshed.',
        );
        expect(panel_close).not.toHaveBeenCalled();
        error_dismissed.resolve(undefined);
        await flush_promises();
        expect(panel_close).toHaveBeenCalledOnce();
        vi.useRealTimers();
    });

    it('does not close a recovered viewer when a stale load error is dismissed', async () => {
        vi.useFakeTimers();
        let unstable = true;
        let mtime = 0;
        vscode_mock.__setStatImplementation(async () => ({
            size: 100,
            mtime: unstable ? ++mtime : 10_000,
        }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        const error_dismissed = deferred<undefined>();
        const error_spy = vi.spyOn(vscode_mock.window, 'showErrorMessage')
            .mockReturnValue(error_dismissed.promise);
        const panel = open_csv_table(uri('/tmp/recovered-during-error.csv'));
        const panel_close = vi.spyOn(panel, 'dispose');

        await panel.__receive({ type: 'ready' });
        await vi.advanceTimersByTimeAsync(FILE_SETTLE_LIMIT_MS);
        await vi.waitFor(() => expect(error_spy).toHaveBeenCalledOnce());
        unstable = false;
        await panel.__receive({ type: 'ready' });
        expect(initial_snapshots(panel)).toHaveLength(1);

        error_dismissed.resolve(undefined);
        await flush_promises();
        expect(panel_close).not.toHaveBeenCalled();
        panel.dispose();
        vi.useRealTimers();
    });

    it('closes a source-less viewer when a failing watcher supersedes initial loading', async () => {
        vi.useFakeTimers();
        let mtime = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: ++mtime }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        const initial_error_dismissed = deferred<undefined>();
        const watcher_error_dismissed = deferred<undefined>();
        const error_spy = vi.spyOn(vscode_mock.window, 'showErrorMessage')
            .mockReturnValueOnce(initial_error_dismissed.promise)
            .mockReturnValueOnce(watcher_error_dismissed.promise);
        const panel = open_csv_table(uri('/tmp/source-less-watcher-failure.csv'));
        const panel_close = vi.spyOn(panel, 'dispose');

        await panel.__receive({ type: 'ready' });
        await vi.advanceTimersByTimeAsync(FILE_SETTLE_LIMIT_MS);
        await vi.waitFor(() => expect(error_spy).toHaveBeenCalledOnce());
        const watcher_refresh = vscode_mock.__getWatchers()[0].__fireChange();
        await vi.advanceTimersByTimeAsync(FILE_SETTLE_LIMIT_MS);
        await vi.waitFor(() => expect(error_spy).toHaveBeenCalledTimes(2));

        initial_error_dismissed.resolve(undefined);
        await flush_promises();
        expect(panel_close).not.toHaveBeenCalled();
        watcher_error_dismissed.resolve(undefined);
        await watcher_refresh;
        await vi.waitFor(() => expect(panel_close).toHaveBeenCalledOnce());
        vi.useRealTimers();
    });

    it('reports initial-load failure after authority conflicts exhaust local retries', async () => {
        vi.useFakeTimers();
        const base = state_store();
        let conflicts = 0;
        const store: AuthorityFileStateStore = {
            ...base,
            async stage_authority_transaction(path, input) {
                conflicts += 1;
                const external_id = `external-${conflicts}`;
                await base.stage_authority_transaction(path, {
                    id: external_id,
                    kind: 'physical',
                    ordinal: 1_000 + conflicts,
                    expectedStateRevision: input.expectedStateRevision,
                    expectedCommitSequence: input.expectedCommitSequence,
                    physicalDigest: `external-${conflicts}`,
                });
                await base.finalize_authority_transaction(path, external_id);
                return base.stage_authority_transaction(path, input);
            },
        };
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        const error_spy = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        open_csv_table(uri('/tmp/authority-initial-retry.csv'), store);
        const panel = vscode_mock.__getPanels()[0];

        await panel.__receive({ type: 'ready' });
        await vi.advanceTimersByTimeAsync(200);

        expect(conflicts).toBe(4);
        expect(initial_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(4);
        expect(error_spy).toHaveBeenCalledOnce();
        expect(error_spy).toHaveBeenCalledWith(
            'The file authority changed while it was refreshed.',
        );
        vi.useRealTimers();
    });

    it('bounds a reload through locked and unstable failures', async () => {
        vi.useFakeTimers();
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        open_csv_table(uri('/tmp/mixed-retry.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        const error_spy = vi.spyOn(vscode_mock.window, 'showErrorMessage');

        let stat_calls = 0;
        vscode_mock.__setStatImplementation(async () => {
            stat_calls += 1;
            if (stat_calls === 1) {
                throw Object.assign(new Error('busy'), { code: 'EBUSY' });
            }
            if (stat_calls === 4) {
                throw Object.assign(new Error('denied'), { code: 'EPERM' });
            }
            return { size: 100, mtime: stat_calls };
        });

        await vscode_mock.__getWatchers()[0].__fireChange();
        // A stat that changes on every look is a file still being written:
        // the reload waits for it rather than reporting it after three tries.
        await vi.advanceTimersByTimeAsync(500);
        expect(error_spy).not.toHaveBeenCalled();
        // But not forever.
        await vi.advanceTimersByTimeAsync(FILE_SETTLE_LIMIT_MS);
        expect(error_spy).toHaveBeenCalledOnce();
        expect(error_spy).toHaveBeenCalledWith(
            'Failed to reload: The file changed while it was being refreshed.',
        );
        const calls_at_report = stat_calls;
        await vi.advanceTimersByTimeAsync(FILE_SETTLE_LIMIT_MS);
        expect(stat_calls).toBe(calls_at_report);
        expect(refresh_snapshots(panel)).toHaveLength(0);
        vi.useRealTimers();
    });

    it('closes a parsed candidate when final snapshot verification throws', async () => {
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            if (reads <= 2) return enc.encode('h\na\n');
            if (reads === 3) return enc.encode('h\nb\n');
            throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        });
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        open_csv_table(uri('/tmp/verification-cleanup.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        await vscode_mock.__getWatchers()[0].__fireChange();

        expect(close_spy).toHaveBeenCalledTimes(1);
        expect(refresh_snapshots(panel)).toHaveLength(0);
    });

    it('retries transient locked-file reload failures', async () => {
        vi.useFakeTimers();
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        open_csv_table(uri('/tmp/locked-retry.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        let attempts = 0;
        vscode_mock.__setStatImplementation(async () => {
            attempts += 1;
            if (attempts <= 2) {
                throw Object.assign(new Error('locked'), { code: 'EBUSY' });
            }
            return { size: 100, mtime: 2 };
        });
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\nb\nc\n'));

        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.advanceTimersByTimeAsync(50);
        await vi.advanceTimersByTimeAsync(50);

        expect(attempts).toBeGreaterThanOrEqual(3);
        expect(refresh_snapshots(panel).at(-1)?.meta.sheets[0].rowCount).toBe(2);
        vi.useRealTimers();
    });

    it('bounds retries for continuously unstable file snapshots', async () => {
        vi.useFakeTimers();
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return enc.encode('h\na\n');
        });
        open_csv_table(uri('/tmp/unstable-retry.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });

        let mtime = 1;
        vscode_mock.__setStatImplementation(async () => ({
            size: 100,
            mtime: ++mtime,
        }));
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.advanceTimersByTimeAsync(FILE_SETTLE_LIMIT_MS + 1_000);
        const reads_at_limit = reads;
        await vi.advanceTimersByTimeAsync(FILE_SETTLE_LIMIT_MS);
        vi.useRealTimers();

        // The reload waits for the file to settle, a retry at a time, until
        // the limit; then it stops reading.
        expect(reads).toBe(reads_at_limit);
        expect(refresh_snapshots(panel)).toHaveLength(0);
    });

    it('CSV table sends an initial snapshot when a watcher reload wins before initial ready completes', async () => {
        const initial = deferred<Uint8Array>();
        const reload = deferred<Uint8Array>();
        const reads = [initial, reload, reload, initial];
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        let mtime = 0;

        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: Math.min(++mtime, 2) }));
        vscode_mock.__setReadFileImplementation(async () => reads.shift()!.promise);

        open_csv_table(uri('/tmp/race.csv'));
        const panel = vscode_mock.__getPanels()[0];
        const initial_ready = panel.__receive({ type: 'ready' });
        const reload_done = vscode_mock.__getWatchers()[0].__fireChange();

        reload.resolve(enc.encode('h\nn\n1\n2\n'));
        await reload_done;
        initial.resolve(enc.encode('h\nold\n'));
        await initial_ready;

        const metas = initial_snapshots(panel);
        expect(metas).toHaveLength(1);
        expect(metas[0].meta.sheets[0].rowCount).toBe(3);
        expect(refresh_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
    });

    it('CSV table still sends an initial snapshot for a post-ready reload after a pre-ready reload completed', async () => {
        const pre_ready_reload = deferred<Uint8Array>();
        const post_ready_reload = deferred<Uint8Array>();
        const reads = [
            pre_ready_reload,
            pre_ready_reload,
            post_ready_reload,
            post_ready_reload,
        ];

        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => reads.shift()!.promise);

        open_csv_table(uri('/tmp/race.csv'));
        const panel = vscode_mock.__getPanels()[0];
        const watcher = vscode_mock.__getWatchers()[0];
        const pre_ready_done = watcher.__fireChange();

        pre_ready_reload.resolve(enc.encode('h\npre\n'));
        await pre_ready_done;
        panel.__messages.length = 0;

        await panel.__receive({ type: 'ready' });
        await flush_promises();
        const post_ready_done = watcher.__fireChange();

        post_ready_reload.resolve(enc.encode('h\nn\n1\n2\n'));
        await post_ready_done;

        const metas = initial_snapshots(panel);
        expect(metas).toHaveLength(1);
        expect(metas[0].meta.sheets[0].rowCount).toBe(1);
        expect(refresh_snapshots(panel).at(-1)?.meta.sheets[0].rowCount).toBe(3);
    });

    it('CSV table ignores and closes an initial ready load that completes after panel disposal', async () => {
        const initial = deferred<Uint8Array>();
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');

        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => initial.promise);

        open_csv_table(uri('/tmp/race.csv'));
        const panel = vscode_mock.__getPanels()[0];
        const initial_ready = panel.__receive({ type: 'ready' });

        panel.dispose();
        initial.resolve(enc.encode('h\nold\n'));
        await initial_ready;

        expect(initial_snapshots(panel)).toHaveLength(0);
        expect(refresh_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
    });

    it('CSV preview ignores an older reload and sends an initial snapshot when the newer reload is first delivery', async () => {
        const older = deferred<Uint8Array>();
        const newer = deferred<Uint8Array>();
        // Each candidate is read once to parse and once immediately before
        // adoption. The newer candidate completes verification first.
        const reads = [older, newer, newer, older];
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');

        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 0 }));
        vscode_mock.__setReadFileImplementation(async () => reads.shift()!.promise);

        show_csv_preview(uri('/tmp/race.csv'), uri('/ext'), state_store(), view_column(vscode_mock.ViewColumn.Active));
        const watcher = vscode_mock.__getWatchers()[0];
        const first_reload = watcher.__fireChange();
        const second_reload = watcher.__fireChange();

        newer.resolve(enc.encode('h\nn\n1\n2\n'));
        await second_reload;
        older.resolve(enc.encode('h\nold\n'));
        await first_reload;

        const panel = vscode_mock.__getPanels()[0];
        expect(workbook_snapshots(panel)).toHaveLength(0);
        await panel.__receive({ type: 'ready' });
        const metas = initial_snapshots(panel);
        expect(metas).toHaveLength(1);
        expect(metas[0].meta.sheets[0].rowCount).toBe(3);
        expect(metas[0].previewMode).toBe(true);
        expect(refresh_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
    });

    it('CSV preview sends an initial snapshot with previewMode when a watcher reload wins before initial ready completes', async () => {
        const initial = deferred<Uint8Array>();
        const reload = deferred<Uint8Array>();
        const reads = [initial, reload, reload, initial];
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');

        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 0 }));
        vscode_mock.__setReadFileImplementation(async () => reads.shift()!.promise);

        show_csv_preview(uri('/tmp/race.csv'), uri('/ext'), state_store(), view_column(vscode_mock.ViewColumn.Active));
        const panel = vscode_mock.__getPanels()[0];
        void panel.__receive({ type: 'ready' });
        const reload_done = vscode_mock.__getWatchers()[0].__fireChange();

        reload.resolve(enc.encode('h\nn\n1\n2\n'));
        await reload_done;
        initial.resolve(enc.encode('h\nold\n'));
        await flush_promises();

        const metas = initial_snapshots(panel);
        expect(metas).toHaveLength(1);
        expect(metas[0].meta.sheets[0].rowCount).toBe(3);
        expect(metas[0].previewMode).toBe(true);
        expect(refresh_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
    });

    it('CSV preview still sends an initial snapshot for a post-ready reload after a pre-ready reload completed', async () => {
        const pre_ready_reload = deferred<Uint8Array>();
        const post_ready_reload = deferred<Uint8Array>();
        const reads = [
            pre_ready_reload,
            pre_ready_reload,
            post_ready_reload,
            post_ready_reload,
        ];

        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 0 }));
        vscode_mock.__setReadFileImplementation(async () => reads.shift()!.promise);

        show_csv_preview(uri('/tmp/race.csv'), uri('/ext'), state_store(), view_column(vscode_mock.ViewColumn.Active));
        const panel = vscode_mock.__getPanels()[0];
        const watcher = vscode_mock.__getWatchers()[0];
        const pre_ready_done = watcher.__fireChange();

        pre_ready_reload.resolve(enc.encode('h\npre\n'));
        await pre_ready_done;
        panel.__messages.length = 0;

        await panel.__receive({ type: 'ready' });
        await flush_promises();
        const post_ready_done = watcher.__fireChange();

        post_ready_reload.resolve(enc.encode('h\nn\n1\n2\n'));
        await post_ready_done;
        await flush_promises();

        const metas = initial_snapshots(panel);
        expect(metas).toHaveLength(1);
        expect(metas[0].meta.sheets[0].rowCount).toBe(1);
        expect(metas[0].previewMode).toBe(true);
        expect(refresh_snapshots(panel).at(-1)?.meta.sheets[0].rowCount).toBe(3);
    });

    it('CSV preview reuse ignores an old initial load that completes after the panel is reused', async () => {
        const old_load = deferred<Uint8Array>();
        const new_load = deferred<Uint8Array>();
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');

        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 0 }));
        vscode_mock.__setReadFileImplementation(async (request_uri) => (
            request_uri.fsPath === '/tmp/old.csv' ? old_load.promise : new_load.promise
        ));

        show_csv_preview(uri('/tmp/old.csv'), uri('/ext'), state_store(), view_column(vscode_mock.ViewColumn.Active));
        const panel = vscode_mock.__getPanels()[0];
        const old_ready = panel.__receive({ type: 'ready' });

        show_csv_preview(uri('/tmp/new.csv'), uri('/ext'), state_store(), view_column(vscode_mock.ViewColumn.Active));
        const new_ready = panel.__receive({ type: 'ready' });

        new_load.resolve(enc.encode('h\nn\n1\n2\n'));
        await new_ready;
        old_load.resolve(enc.encode('h\nold\n'));
        await old_ready;

        const metas = initial_snapshots(panel);
        expect(metas).toHaveLength(1);
        expect(metas[0].meta.sheets[0].rowCount).toBe(3);
        expect(close_spy).toHaveBeenCalledTimes(1);
    });

    it('a save is not rolled back by an in-flight stale reload', async () => {
        // A watcher reload is in flight (awaiting its parse) when the user saves.
        // The high-priority postSave episode refreshes the just-written file; when
        // the older reload finally resolves it must be discarded, not allowed to
        // overwrite the saved source with stale content.
        const stale = deferred<Uint8Array>();
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        let call = 0;

        // Two data rows from the start, and the save edits a row that exists.
        // Previously this file had one row and the save was keyed at row 1, relying
        // on serialize_csv appending a row to reach rowCount 2 — a policy that is
        // gone (an edit past the last source row is now rejected before the write,
        // see validate_dirty_bases), and which was never what this test is about.
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            call++;
            if (call <= 2) return enc.encode('h\na\nb\n'); // initial parse + verification
            if (call === 3) return stale.promise; // in-flight watcher parse
            if (call === 4) return enc.encode('h\na\nb\n'); // save conflict check
            // The postSave candidate and stale candidate verification see the
            // written bytes, so the older candidate must be rejected.
            return enc.encode('h\nA\nb\n');
        });

        open_csv_table(uri('/tmp/save.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });

        const watcher = vscode_mock.__getWatchers()[0];
        const reload_done = watcher.__fireChange();      // starts the in-flight reload
        await flush_promises();

        // Row 0, whose on-disk text is 'a' — which is also the base the mock's
        // legacy `edits` shorthand synthesizes, so this save validates.
        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'A' } });

        // The older reload resolves only after the save has adopted its result.
        stale.resolve(enc.encode('h\nx\ny\nz\n'));                  // rowCount 3
        await reload_done;
        await flush_promises();

        const reloads = refresh_snapshots(panel);
        // The postSave snapshot (rowCount 2) must stand; the stale reload's
        // rowCount-3 result must never be adopted.
        expect(reloads.some((r) => r.meta.sheets[0].rowCount === 3)).toBe(false);
        expect(reloads.some((r) => r.meta.sheets[0].rowCount === 2)).toBe(true);
        expect(close_spy).toHaveBeenCalled();
    });

    it('does not drop an external edit that lands right after a save', async () => {
        // A real external change immediately after a save must still reload —
        // ordering, not a wall-clock suppression window, decides which bytes win.
        let current_mtime = 1;
        let bytes = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({
            size: bytes.byteLength,
            mtime: current_mtime,
        }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });

        open_csv_table(uri('/tmp/save.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });

        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });

        // An external edit changes the file immediately after disk success.
        bytes = enc.encode('h\np\nq\nr\ns\nt\n');
        current_mtime = 2;
        await vscode_mock.__getWatchers()[0].__fireChange();
        await flush_promises();

        const reloads = refresh_snapshots(panel);
        expect(reloads.some((r) => r.meta.sheets[0].rowCount === 5)).toBe(true);
    });

    it('retries failed post-save metadata delivery and then deduplicates safely', async () => {
        vi.useFakeTimers();
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return reads <= 3
                ? enc.encode('h\na\n')
                : enc.encode('h\nb\n');
        });
        open_csv_table(uri('/tmp/save-delivery.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        const original_post = panel.webview.postMessage.bind(panel.webview);
        let reload_attempts = 0;
        vi.spyOn(panel.webview, 'postMessage').mockImplementation(async (message: unknown) => {
            if (
                typeof message === 'object'
                && message !== null
                && 'type' in message
                && message.type === 'workbookSnapshot'
                && 'snapshot' in message
                && (message.snapshot as { reason?: string }).reason !== 'other'
            ) {
                reload_attempts += 1;
                if (reload_attempts === 1) return false;
            }
            return original_post(message);
        });

        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'b' } });
        await vi.advanceTimersByTimeAsync(50);

        expect(reload_attempts).toBe(2);
        expect(source_refresh_snapshots(panel)).toMatchObject([{
            sourceGeneration: 2,
            generation: 2,
        }]);
        await vscode_mock.__getWatchers()[0].__fireChange();
        expect(reload_attempts).toBe(2);
        expect(close_spy).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
    });

    it('publishes one postSave episode to table and preview panels', async () => {
        vi.useFakeTimers();
        const file_path = '/tmp/shared-post-save.csv';
        let bytes = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });

        const shared_store = state_store();
        const owner = open_csv_table(uri(file_path), shared_store);
        const peer = open_csv_table(uri(file_path), shared_store);
        show_csv_preview(uri(file_path), uri('/ext'), shared_store, view_column(vscode_mock.ViewColumn.Beside));
        const preview = vscode_mock.__getPanels()[2];
        await owner.__receive({ type: 'ready' });
        await peer.__receive({ type: 'ready' });
        await preview.__receive({ type: 'ready' });
        await owner.__receive({ type: 'requestEditSession' });

        const save = owner.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await vi.advanceTimersByTimeAsync(500);
        await save;
        await flush_promises();

        expect(vscode_mock.__getActiveWatchers()).toHaveLength(1);
        expect([owner, peer, preview].map((panel) => source_refresh_snapshots(panel).length))
            .toEqual([1, 1, 1]);
        for (const panel of [owner, peer, preview]) {
            expect(source_refresh_snapshots(panel)[0].meta.sheets[0].rowCount).toBe(1);
        }
        expect(owner.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: true }));
        expect(peer.__messages.some((message: any) => message?.type === 'saveResult')).toBe(false);
        expect(preview.__messages.some((message: any) => message?.type === 'saveResult')).toBe(false);
        vi.useRealTimers();
    });

    it('keeps a compare peer on fileReload semantics after a save changes alignment', async () => {
        const file_path = '/tmp/compare-post-save.csv';
        const original_path = '/tmp/compare-post-save-original.csv';
        let modified = enc.encode('h\na\nc\n');
        const original = enc.encode('h\na\nb\nc\n');
        vscode_mock.__setStatImplementation(async (resource) => {
            const content = resource.fsPath === original_path ? original : modified;
            return { size: content.byteLength, mtime: 1 };
        });
        vscode_mock.__setReadFileImplementation(async (resource) => (
            resource.fsPath === original_path ? original : modified
        ));
        vscode_mock.__setWriteFileImplementation(async (_resource, content) => {
            modified = new Uint8Array(content);
        });

        const shared_store = state_store();
        const owner = open_csv_table(uri(file_path), shared_store);
        const compare = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'compare');
        const compare_controller = attach_viewer(
            compare as unknown as Parameters<typeof attach_viewer>[0],
            uri(file_path),
            shared_store,
            csv_table_profile(),
            fake_viewer_host,
            { compare: { originalUri: uri(original_path) } },
        );
        compare.onDidDispose(() => compare_controller.dispose());
        await owner.__receive({ type: 'ready' });
        await compare.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(initial_snapshots(compare)).toHaveLength(1));
        const initial_compare = initial_snapshots(compare)[0];
        expect(initial_compare.meta.sheets[0].rowCount).toBe(3);
        await compare.__receive({
            type: 'requestRows',
            sheetIndex: 0,
            startRow: 0,
            count: 3,
            requestId: 'alignment-before-save',
            generation: initial_compare.generation,
            sourceGeneration: initial_compare.sourceGeneration,
        });
        await vi.waitFor(() => expect(compare.__messages).toContainEqual(
            expect.objectContaining({
                type: 'compareDiff',
                requestId: 'alignment-before-save',
                rowStatus: ['same', 'deleted', 'same'],
            }),
        ));
        await owner.__receive({ type: 'requestEditSession' });

        await owner.__receive({ type: 'saveCsv', edits: { '0:0': 'b' } });
        await vi.waitFor(() => {
            expect(source_refresh_snapshots(owner)).toHaveLength(1);
            expect(source_refresh_snapshots(compare)).toHaveLength(1);
        });

        expect(source_refresh_snapshots(owner)).toMatchObject([{ reason: 'save' }]);
        expect(source_refresh_snapshots(compare)).toMatchObject([{
            reason: 'fileReload',
            meta: { sheets: [{ rowCount: 3 }] },
        }]);
        const refreshed_compare = source_refresh_snapshots(compare)[0];
        await compare.__receive({
            type: 'requestRows',
            sheetIndex: 0,
            startRow: 0,
            count: 3,
            requestId: 'alignment-after-save',
            generation: refreshed_compare.generation,
            sourceGeneration: refreshed_compare.sourceGeneration,
        });
        await vi.waitFor(() => expect(compare.__messages).toContainEqual(
            expect.objectContaining({
                type: 'compareDiff',
                requestId: 'alignment-after-save',
                rowStatus: ['deleted', 'same', 'same'],
            }),
        ));
    });

    it('absorbs a watcher queued synchronously by writeFile into postSave', async () => {
        const file_path = '/tmp/synchronous-own-watcher.csv';
        let bytes = enc.encode('h\na\n');
        let builds = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        const panel = open_csv_table(uri(file_path), state_store(), {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw, path) {
                builds += 1;
                return build_csv_source(raw, path);
            },
        });
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
            void vscode_mock.__getActiveWatchers()[0].__fireChange();
        });

        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await flush_promises();

        expect(builds).toBe(2);
        expect(source_refresh_snapshots(panel)).toMatchObject([{
            reason: 'save',
        }]);
        expect(panel.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: true }));
    });

    it('keeps save semantics when a late report of the save supersedes postSave', async () => {
        const file_path = '/tmp/late-own-watcher.csv';
        let bytes = enc.encode('h\na\n');
        let builds = 0;
        const post_save_build = deferred<void>();
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
        const panel = open_csv_table(uri(file_path), state_store(), {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw, path) {
                builds += 1;
                if (builds === 2) await post_save_build.promise;
                return build_csv_source(raw, path);
            },
        });
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });

        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await vi.waitFor(() => expect(builds).toBe(2));
        // The watcher reports the save only after its own checked-write window
        // has closed, while the postSave build is still parsing the saved bytes.
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        post_save_build.resolve();
        await vi.waitFor(() => expect(source_refresh_snapshots(panel)).toHaveLength(1));
        await flush_promises();

        expect(source_refresh_snapshots(panel)).toMatchObject([{ reason: 'save' }]);
    });

    it('keeps absorbed external bytes on fileReload semantics', async () => {
        const file_path = '/tmp/absorbed-external-write.csv';
        let bytes = enc.encode('h\na\n');
        let mtime = 1;
        vscode_mock.__setStatImplementation(async () => ({
            size: bytes.byteLength,
            mtime,
        }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        const panel = open_csv_table(uri(file_path));
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
            void vscode_mock.__getActiveWatchers()[0].__fireChange();
            bytes = enc.encode('h\nexternal\n');
            mtime = 2;
        });

        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await vi.waitFor(() => expect(source_refresh_snapshots(panel)).toHaveLength(1));

        expect(source_refresh_snapshots(panel)).toMatchObject([{
            reason: 'fileReload',
        }]);
        const latest = workbook_snapshots(panel).at(-1)!;
        await panel.__receive({
            type: 'requestRows',
            sheetIndex: 0,
            startRow: 0,
            count: 1,
            requestId: 'absorbed-external-wins',
            generation: latest.generation,
            sourceGeneration: latest.sourceGeneration,
        });
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'absorbed-external-wins',
            rows: [[expect.objectContaining({ raw: 'external' })]],
        }));
    });

    it('deduplicates a delayed own watcher only for panels that ACKed postSave', async () => {
        vi.useFakeTimers();
        const file_path = '/tmp/delayed-own-watcher.csv';
        let bytes = enc.encode('h\na\n');
        let owner_builds = 0;
        let peer_builds = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
        const shared_store = state_store();
        const owner = open_csv_table(uri(file_path), shared_store, {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw, path) {
                owner_builds += 1;
                return build_csv_source(raw, path);
            },
        });
        const peer = open_csv_table(uri(file_path), shared_store, {
            editing: false,
            async build_source(raw, path) {
                peer_builds += 1;
                return build_csv_source(raw, path);
            },
        });
        await owner.__receive({ type: 'ready' });
        await peer.__receive({ type: 'ready' });
        peer.__autoAckSnapshots = false;
        await owner.__receive({ type: 'requestEditSession' });

        const save = owner.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await vi.advanceTimersByTimeAsync(500);
        await save;
        expect(source_refresh_snapshots(owner)).toHaveLength(1);
        expect(source_refresh_snapshots(peer)).toHaveLength(1);

        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await vi.advanceTimersByTimeAsync(500);

        // The owner shows these bytes, so it does not parse them again.
        expect(owner_builds).toBe(2);
        expect(peer_builds).toBeGreaterThanOrEqual(3);
        expect(source_refresh_snapshots(owner)).toHaveLength(1);
        expect(source_refresh_snapshots(peer).length).toBeGreaterThanOrEqual(2);
        vi.useRealTimers();
    });

    it('keeps the saved rows when the watcher arrives as a menu acquires an edit session', async () => {
        let bytes = enc.encode('h\na\n');
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return bytes;
        });
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
        const panel = open_csv_table(uri('/tmp/watcher-during-grant.csv'));
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await vi.waitFor(() => expect(source_refresh_snapshots(panel)).toHaveLength(1));
        const saved = source_refresh_snapshots(panel)[0];
        expect(saved.reason).toBe('save');

        // Opening a menu acquires a session. The viewer applied the save,
        // but has not yet acknowledged the new editing capabilities.
        panel.__autoAckSnapshots = false;
        await panel.__receive({ type: 'requestEditSession' });
        const grant = workbook_snapshots(panel).at(-1)!;
        expect(grant.reason).toBe('other');
        expect(grant.capabilities.csvEditSessionId).toBeDefined();

        // The refresh reads the file, finds the saved bytes and keeps their
        // source: a reload would close it.
        const close = vi.spyOn(CsvDataSource.prototype, 'close');
        reads = 0;
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(reads).toBe(1));
        await flush_promises();
        expect(close).not.toHaveBeenCalled();
        expect(source_refresh_snapshots(panel).map((snapshot) => snapshot.reason)).toEqual(['save']);
    });

    it('does not await another panel whose postSave parser hangs', async () => {
        const file_path = '/tmp/post-save-hanging-peer.csv';
        let bytes = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
        const owner = open_csv_table(uri(file_path));
        let builds = 0;
        const peer_started = deferred<void>();
        const peer_profile: ViewerProfile = {
            editing: false,
            async build_source(raw: Uint8Array, path: string) {
                builds += 1;
                if (builds > 1) {
                    peer_started.resolve();
                    return new Promise<DataSource>(() => {});
                }
                return build_csv_source(raw, path);
            },
        };
        const peer = open_csv_table(uri(file_path), state_store(), peer_profile);
        await owner.__receive({ type: 'ready' });
        await peer.__receive({ type: 'ready' });
        await owner.__receive({ type: 'requestEditSession' });

        const save = owner.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await peer_started.promise;
        await save;
        await flush_promises();

        expect(owner.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: true }));
        expect(source_refresh_snapshots(owner)).toHaveLength(1);
        peer.dispose();
    });

    it('reports exactly one save success when the owner postSave refresh fails', async () => {
        vi.useFakeTimers();
        const file_path = '/tmp/post-save-owner-failure.csv';
        let bytes = enc.encode('h\na\n');
        let builds = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const profile: ViewerProfile = {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw: Uint8Array, path: string) {
                builds += 1;
                if (builds > 1) throw new Error('owner parser failed');
                return build_csv_source(raw, path);
            },
        };
        const owner = open_csv_table(uri(file_path), state_store(), profile);
        await owner.__receive({ type: 'ready' });
        await owner.__receive({ type: 'requestEditSession' });

        const save = owner.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await vi.advanceTimersByTimeAsync(500);
        await save;

        const results = owner.__messages.filter((message: any) => message?.type === 'saveResult');
        expect(results).toEqual([expect.objectContaining({ type: 'saveResult', success: true })]);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('file was saved'));
        vi.useRealTimers();
    });

    it('keeps save success and the prior view when the file is deleted after write', async () => {
        vi.useFakeTimers();
        const file_path = '/tmp/post-save-delete.csv';
        let bytes = enc.encode('h\na\n');
        let deleted = false;
        vscode_mock.__setStatImplementation(async () => {
            if (deleted) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            return { size: bytes.byteLength, mtime: 1 };
        });
        vscode_mock.__setReadFileImplementation(async () => {
            if (deleted) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            return bytes;
        });
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
            deleted = true;
        });
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const panel = open_csv_table(uri(file_path));
        await panel.__receive({ type: 'ready' });
        const initial = initial_snapshots(panel)[0];
        await panel.__receive({ type: 'requestEditSession' });

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await vi.advanceTimersByTimeAsync(500);
        await save;

        expect(panel.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: true }));
        expect(source_refresh_snapshots(panel)).toHaveLength(0);
        expect(warning).toHaveBeenCalledTimes(1);
        expect(initial.meta.sheets[0].rowCount).toBe(1);

        deleted = false;
        await vscode_mock.__getActiveWatchers()[0].__fireCreate();
        expect(source_refresh_snapshots(panel)).toHaveLength(1);
        vi.useRealTimers();
    });

    /**
     * A CSV panel whose postSave build returns and then stalls at its next
     * file read, the currency check, until released: the point at which a
     * synchronous XLSX parse lets the watcher's report of the save through.
     * `gate_check` holds the next read after that, the watcher's byte check,
     * and can answer it with chosen bytes.
     */
    function post_save_stalled_after_build(file_path: string) {
        let bytes = enc.encode('h\na\n');
        let builds = 0;
        let stall_next_read = false;
        let check_gate: { answer?: Uint8Array; release: Promise<void>; started: () => void } | undefined;
        const post_save_stalled = deferred<void>();
        const release_post_save = deferred<void>();
        const after_write = { replace_with: undefined as Uint8Array | undefined };
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            if (stall_next_read) {
                stall_next_read = false;
                post_save_stalled.resolve();
                await release_post_save.promise;
                return bytes;
            }
            if (check_gate) {
                const gate = check_gate;
                check_gate = undefined;
                const held = gate.answer ?? bytes;
                gate.started();
                await gate.release;
                return held;
            }
            return bytes;
        });
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
            if (after_write.replace_with) bytes = new Uint8Array(after_write.replace_with);
        });
        const base = csv_table_profile(fake_viewer_host.config);
        const profile: ViewerProfile = {
            ...base,
            async build_source(...args: Parameters<ViewerProfile['build_source']>) {
                builds += 1;
                const source = await base.build_source(...args);
                if (builds === 2) stall_next_read = true;
                return source;
            },
        };
        const panel = open_csv_table(uri(file_path), state_store(), profile);
        return {
            panel,
            after_write,
            post_save_stalled: post_save_stalled.promise,
            release_post_save: () => release_post_save.resolve(),
            builds: () => builds,
            set_bytes: (next: Uint8Array) => { bytes = new Uint8Array(next); },
            gate_check(answer?: Uint8Array) {
                const started = deferred<void>();
                const release = deferred<void>();
                check_gate = { answer, release: release.promise, started: () => started.resolve() };
                return { started: started.promise, release: () => release.resolve() };
            },
        };
    }

    async function first_row(panel: ReturnType<typeof open_csv_table>, request_id: string): Promise<void> {
        const latest = workbook_snapshots(panel).at(-1)!;
        await panel.__receive({
            type: 'requestRows',
            sheetIndex: 0,
            startRow: 0,
            count: 1,
            requestId: request_id,
            generation: latest.generation,
            sourceGeneration: latest.sourceGeneration,
        });
    }

    it.each(['change', 'create'] as const)('lets a postSave build finish when the watcher reports the save’s own bytes as a %s', async (kind) => {
        // A large workbook parses synchronously, so the watcher's report of the
        // save's own write is delivered only once the postSave parse returns.
        // Superseding that refresh to read the same bytes again doubled the
        // time the grid waited for the saved file.
        const harness = post_save_stalled_after_build(`/tmp/post-save-own-watcher-${kind}.csv`);
        const { panel } = harness;
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await harness.post_save_stalled;
        const active = vscode_mock.__getActiveWatchers()[0];
        const watcher = kind === 'change' ? active.__fireChange() : active.__fireCreate();
        await flush_promises();
        harness.release_post_save();
        await Promise.all([save, watcher]);
        await flush_promises();

        expect(harness.builds()).toBe(2);
        await first_row(panel, 'saved-bytes');
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'saved-bytes',
            rows: [[expect.objectContaining({ raw: 'saved' })]],
        }));
        expect(panel.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: true }));
    });

    it('needs no rebuild for an own watcher whose check ends after postSave adopted', async () => {
        // The check reads the file, so the postSave refresh can adopt the
        // saved bytes first. Rebuilding them then would block the host for a
        // parse the user is waiting behind.
        const harness = post_save_stalled_after_build('/tmp/post-save-own-watcher-late-check.csv');
        const { panel } = harness;
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        const before = workbook_snapshots(panel).at(-1)!.sourceGeneration;

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await harness.post_save_stalled;
        const check = harness.gate_check();
        const watcher = vscode_mock.__getActiveWatchers()[0].__fireCreate();
        await check.started;
        harness.release_post_save();
        await save;
        // The postSave refresh has adopted before the check answers.
        await vi.waitFor(() => {
            expect(workbook_snapshots(panel).at(-1)!.sourceGeneration).toBeGreaterThan(before);
        });
        check.release();
        await watcher;
        await flush_promises();

        expect(harness.builds()).toBe(2);
        expect(panel.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: true }));
    });

    it('does not let a late own-watcher check cancel Load all rows', async () => {
        // The postSave installs bytes past the row limit; the user asks for
        // every row while the watcher's check is still reading. The watcher's
        // report is older than that request and must not cancel it.
        vscode_mock.__setConfigurationValue('tableViewer.csvMaxRows', 2);
        const harness = post_save_stalled_after_build('/tmp/post-save-own-watcher-load-all.csv');
        const { panel } = harness;
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        harness.after_write.replace_with = enc.encode('h\nsaved\nb\nc\n');

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await harness.post_save_stalled;
        const check = harness.gate_check();
        const watcher = vscode_mock.__getActiveWatchers()[0].__fireChange();
        await check.started;
        harness.release_post_save();
        await save;
        await vi.waitFor(() => {
            expect(refresh_snapshots(panel).at(-1)).toMatchObject({ truncationMessage: 'Showing 2 of 3 rows' });
        });
        // Hold Load all rows at its read, so it is still running when the
        // check answers.
        const load_all_read = harness.gate_check();
        const load_all = panel.__receive({ type: 'loadAllCsvRows' });
        await load_all_read.started;
        check.release();
        await flush_promises();
        load_all_read.release();
        await Promise.all([load_all, watcher]);
        await flush_promises();

        expect(refresh_snapshots(panel).at(-1)).toMatchObject({
            truncationMessage: null,
            meta: { sheets: [{ rowCount: 3 }] },
        });
        // The request still stands for the next reload: a cancelled one would
        // have been withdrawn, and the next change would truncate again.
        harness.set_bytes(enc.encode('h\nsaved\nb\nc\nd\n'));
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await vi.waitFor(() => {
            expect(refresh_snapshots(panel).at(-1)).toMatchObject({
                truncationMessage: null,
                meta: { sheets: [{ rowCount: 4 }] },
            });
        });
    });

    it('refreshes after an own watcher joined a postSave that stalls after its build', async () => {
        // The postSave's own currency read never returns; the watcher's read
        // does. The watcher's refresh is a separate read, so it recovers.
        vi.useFakeTimers();
        const harness = post_save_stalled_after_build('/tmp/post-save-own-watcher-stalled-tail.csv');
        const { panel } = harness;
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        const before = workbook_snapshots(panel).at(-1)!.sourceGeneration;

        void panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await harness.post_save_stalled;
        void vscode_mock.__getActiveWatchers()[0].__fireChange();
        // Short of the limit, the event is still waiting with the postSave.
        await vi.advanceTimersByTimeAsync(900);
        expect(harness.builds()).toBe(2);
        await vi.advanceTimersByTimeAsync(200);
        await vi.waitFor(() => {
            expect(workbook_snapshots(panel).at(-1)!.sourceGeneration).toBeGreaterThan(before);
        });

        expect(harness.builds()).toBe(3);
        await first_row(panel, 'recovered-tail');
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'recovered-tail',
            rows: [[expect.objectContaining({ raw: 'saved' })]],
        }));
        vi.useRealTimers();
    });

    it('refreshes after an own watcher joined a postSave that installed other bytes', async () => {
        // Another writer replaced the saved bytes before the postSave read
        // them, so it installs those; the watcher's check still saw the saved
        // bytes. The postSave's completion is not an answer for them, so the
        // watcher's own refresh reads the file again.
        const harness = post_save_stalled_after_build('/tmp/post-save-own-watcher-other-bytes.csv');
        const { panel } = harness;
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        harness.after_write.replace_with = enc.encode('h\nother\n');

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await harness.post_save_stalled;
        const check = harness.gate_check(enc.encode('h\nsaved\n'));
        const watcher = vscode_mock.__getActiveWatchers()[0].__fireChange();
        await check.started;
        check.release();
        await flush_promises();
        const own_refresh = harness.gate_check();
        harness.release_post_save();
        await own_refresh.started;
        own_refresh.release();
        await Promise.all([save, watcher]);
        await flush_promises();

        // The ready build and the postSave build of the other bytes, which
        // the watcher's refresh finds on screen.
        expect(harness.builds()).toBe(2);
        await first_row(panel, 'other-bytes');
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'other-bytes',
            rows: [[expect.objectContaining({ raw: 'other' })]],
        }));
    });

    it('lets an own watcher supersede a postSave retry whose build has not returned', async () => {
        // The postSave's first attempt builds, then finds the file changed
        // under it and retries; the retry's build never returns. That the
        // first attempt built says nothing about the retry.
        const file_path = '/tmp/post-save-own-watcher-hung-retry.csv';
        let bytes = enc.encode('h\na\n');
        let saved: Uint8Array | undefined;
        let builds = 0;
        let answer_next_read: Uint8Array | undefined;
        const retry_started = deferred<void>();
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            if (answer_next_read) {
                const answer = answer_next_read;
                answer_next_read = undefined;
                return answer;
            }
            return bytes;
        });
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
            saved = bytes;
        });
        const profile: ViewerProfile = {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw: Uint8Array, path: string) {
                builds += 1;
                if (builds === 2) {
                    // The currency check's read sees other bytes of the same
                    // size and stamp, so this attempt retries.
                    const source = await build_csv_source(raw, path);
                    answer_next_read = enc.encode('h\nsavex\n');
                    return source;
                }
                if (builds === 3) {
                    retry_started.resolve();
                    return new Promise<DataSource>(() => {});
                }
                return build_csv_source(raw, path);
            },
        };
        const panel = open_csv_table(uri(file_path), state_store(), profile);
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        const before = workbook_snapshots(panel).at(-1)!.sourceGeneration;

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await retry_started.promise;
        expect(bytes).toBe(saved);
        void vscode_mock.__getActiveWatchers()[0].__fireChange();
        await save;
        await vi.waitFor(() => {
            expect(workbook_snapshots(panel).at(-1)!.sourceGeneration).toBeGreaterThan(before);
        });

        expect(builds).toBe(4);
        await first_row(panel, 'recovered-retry');
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'recovered-retry',
            rows: [[expect.objectContaining({ raw: 'saved' })]],
        }));
    });

    it('ends an own watcher’s join when the postSave retries and the retry hangs', async () => {
        // The watcher joins while the first attempt's build has returned, and
        // that attempt then retries; the retry's build never returns.
        const file_path = '/tmp/post-save-own-watcher-joined-retry.csv';
        let bytes = enc.encode('h\na\n');
        let builds = 0;
        let answer_next_read: Uint8Array | undefined;
        const currency_failed = deferred<void>();
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            if (answer_next_read) {
                const answer = answer_next_read;
                answer_next_read = undefined;
                currency_failed.resolve();
                return answer;
            }
            return bytes;
        });
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
        const profile: ViewerProfile = {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw: Uint8Array, path: string) {
                builds += 1;
                if (builds === 2) {
                    const source = await build_csv_source(raw, path);
                    answer_next_read = enc.encode('h\nsavex\n');
                    return source;
                }
                if (builds === 3) return new Promise<DataSource>(() => {});
                return build_csv_source(raw, path);
            },
        };
        const panel = open_csv_table(uri(file_path), state_store(), profile);
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        const before = workbook_snapshots(panel).at(-1)!.sourceGeneration;

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await currency_failed.promise;
        void vscode_mock.__getActiveWatchers()[0].__fireChange();
        await save;
        await vi.waitFor(() => {
            expect(workbook_snapshots(panel).at(-1)!.sourceGeneration).toBeGreaterThan(before);
        });

        expect(builds).toBe(4);
        await first_row(panel, 'recovered-joined-retry');
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'recovered-joined-retry',
            rows: [[expect.objectContaining({ raw: 'saved' })]],
        }));
    });

    it('lets an own watcher supersede a postSave whose build has not returned', async () => {
        // A build still running may never return. The watcher's refresh of the
        // same bytes is then the one that shows them.
        const file_path = '/tmp/post-save-own-watcher-hung-build.csv';
        let bytes = enc.encode('h\na\n');
        let builds = 0;
        const post_save_started = deferred<void>();
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
        const profile: ViewerProfile = {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw: Uint8Array, path: string) {
                builds += 1;
                if (builds === 2) {
                    post_save_started.resolve();
                    return new Promise<DataSource>(() => {});
                }
                return build_csv_source(raw, path);
            },
        };
        const panel = open_csv_table(uri(file_path), state_store(), profile);
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        const before = workbook_snapshots(panel).at(-1)!.sourceGeneration;

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await post_save_started.promise;
        void vscode_mock.__getActiveWatchers()[0].__fireChange();
        await save;
        await vi.waitFor(() => {
            expect(workbook_snapshots(panel).at(-1)!.sourceGeneration).toBeGreaterThan(before);
        });

        expect(builds).toBe(3);
        await first_row(panel, 'recovered');
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'recovered',
            rows: [[expect.objectContaining({ raw: 'saved' })]],
        }));
    });

    it('does not let an own watcher whose check ends late supersede a newer event', async () => {
        // W1 reports the save; while its check reads the file, another writer
        // changes it and W2 starts the refresh that reads those bytes. W1 must
        // not then start an older refresh over W2's.
        const file_path = '/tmp/post-save-own-watcher-overtaken.csv';
        let bytes = enc.encode('h\na\n');
        let builds = 0;
        let gate_next_read = false;
        const check_read_started = deferred<void>();
        const release_check_read = deferred<void>();
        const post_save_started = deferred<void>();
        const release_post_save = deferred<void>();
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            if (gate_next_read) {
                gate_next_read = false;
                const held = bytes;
                check_read_started.resolve();
                await release_check_read.promise;
                return held;
            }
            return bytes;
        });
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
        const profile: ViewerProfile = {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw: Uint8Array, path: string) {
                builds += 1;
                if (builds === 2) {
                    post_save_started.resolve();
                    await release_post_save.promise;
                }
                return build_csv_source(raw, path);
            },
        };
        const panel = open_csv_table(uri(file_path), state_store(), profile);
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await post_save_started.promise;
        const active = vscode_mock.__getActiveWatchers()[0];
        gate_next_read = true;
        const first = active.__fireChange();
        await check_read_started.promise;
        bytes = enc.encode('h\nother\n');
        const second = active.__fireChange();
        await flush_promises();
        release_post_save.resolve();
        await flush_promises();
        release_check_read.resolve();
        await Promise.all([save, first, second]);
        await flush_promises();

        // The ready build, the postSave build W2 superseded, and W2's.
        expect(builds).toBe(3);
        const latest = workbook_snapshots(panel).at(-1)!;
        await panel.__receive({
            type: 'requestRows',
            sheetIndex: 0,
            startRow: 0,
            count: 1,
            requestId: 'newer-wins',
            generation: latest.generation,
            sourceGeneration: latest.sourceGeneration,
        });
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'newer-wins',
            rows: [[expect.objectContaining({ raw: 'other' })]],
        }));
    });

    it('lets a same-stat external watcher supersede a stalled postSave candidate', async () => {
        const file_path = '/tmp/post-save-external-supersede.csv';
        // 'a' rather than 'aaaaa': host-side base validation compares the save's
        // base against this text, and the mock's legacy `edits` shorthand
        // synthesizes `base: 'a'`. The external bytes below are still chosen to
        // match the saved bytes in size and mtime, which is the point of the test.
        let bytes = enc.encode('h\na\n');
        let builds = 0;
        const post_save_started = deferred<void>();
        const release_post_save = deferred<void>();
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
        const profile: ViewerProfile = {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw: Uint8Array, path: string) {
                builds += 1;
                if (builds === 2) {
                    post_save_started.resolve();
                    await release_post_save.promise;
                }
                return build_csv_source(raw, path);
            },
        };
        const panel = open_csv_table(uri(file_path), state_store(), profile);
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });

        const save = panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await post_save_started.promise;
        bytes = enc.encode('h\nother\n'); // same size and mtime as the saved bytes
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        release_post_save.resolve();
        await save;
        await flush_promises();

        const latest = workbook_snapshots(panel).at(-1)!;
        await panel.__receive({
            type: 'requestRows',
            sheetIndex: 0,
            startRow: 0,
            count: 1,
            requestId: 'external-wins',
            generation: latest.generation,
            sourceGeneration: latest.sourceGeneration,
        });
        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'rowData',
            requestId: 'external-wins',
            rows: [[expect.objectContaining({ raw: 'other' })]],
        }));
        expect(panel.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: true }));
    });

    it('finishes durable cleanup when disposal makes panel.webview throw', async () => {
        const file_path = '/tmp/save-disposal.csv';
        const pendingEdits = { '0:0': { value: 'saved', base: 'a' } };
        const versioned = versioned_state_store({ pendingEdits: sheet_edits(pendingEdits) });
        const store = with_in_memory_authority_transactions(versioned.store);
        let bytes = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
        const live_webview = panel.webview;
        let getter_disposed = false;
        Object.defineProperty(panel, 'webview', {
            configurable: true,
            get() {
                if (getter_disposed) throw new Error('panel.webview accessed after disposal');
                return live_webview;
            },
        });
        panel.onDidDispose(() => { getter_disposed = true; });
        const controller = attach_viewer(
            panel as unknown as Parameters<typeof attach_viewer>[0],
            uri(file_path),
            store,
            csv_table_profile(),
            fake_viewer_host,
        );
        panel.onDidDispose(() => controller.dispose());
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
            panel.dispose();
        });
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });

        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });

        expect(panel.__messages.filter((message: any) => message?.type === 'saveResult'))
            .toEqual([]);
        await vi.waitFor(() => {
            expect(sheet_cells(versioned.get_state(file_path).pendingEdits)).toBeUndefined();
        });
    });

    it('releases a disposed owner when writeFile rejects', async () => {
        const file_path = '/tmp/rejected-disposed-save.csv';
        const write_started = deferred<void>();
        const write_gate = deferred<void>();
        const bytes = enc.encode('h\na\n');
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async () => {
            write_started.resolve();
            await write_gate.promise;
        });
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const owner = open_csv_table(uri(file_path));
        await owner.__receive({ type: 'ready' });
        await owner.__receive({ type: 'requestEditSession' });

        const save = owner.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
        await write_started.promise;
        owner.dispose();
        write_gate.reject(new Error('write rejected'));
        await save;

        expect(owner.__messages.some((message: any) => (
            message?.type === 'saveResult' && message.success === true
        ))).toBe(false);
        expect(warning).not.toHaveBeenCalledWith(expect.stringContaining('file was saved'));

        vscode_mock.__setWriteFileImplementation(async () => {});
        const replacement = open_csv_table(uri(file_path));
        await replacement.__receive({ type: 'ready' });
        await replacement.__receive({ type: 'requestEditSession' });
        const grant = [...replacement.__messages].reverse().find((message: any) => (
            message?.type === 'editSessionResult'
        ));
        expect(grant).toEqual(expect.objectContaining({
            type: 'editSessionResult',
            granted: true,
        }));
        expect(grant).not.toHaveProperty('pendingEdits');
    });

    it('refuses an external write that lands in the pre-write gap', async () => {
        // The verification block ends with a synchronous sha256 over the whole
        // file, so an external write landing after `verified_stat` but before
        // `write_file` used to be overwritten with no warning at all. Worse, the
        // bytes written are the pre-change source plus every edit key, so a
        // shrinking external write got re-grown with padded blank rows.
        //
        // The injection point is deliberately anchored to the *pre-fix* code's
        // structure, not the fix's, so this test cannot pass vacuously. Stat
        // calls are counted only inside the save (the flag flips immediately
        // before `saveCsv`). The verification block makes two: current_stat and
        // verified_stat. The external write lands immediately after verified_stat
        // returns its clean value -- i.e. in the exact gap that the pre-fix code
        // had no observation left to catch it with. Any extra stat the fix adds
        // must therefore see mtime 99 and refuse.
        let saving = false;
        let stats_during_save = 0;
        let mtime = 1;
        let bytes = enc.encode('h\na\n');
        const writes: string[] = [];

        const observed_mtimes: number[] = [];
        vscode_mock.__setStatImplementation(async () => {
            if (!saving) return { size: bytes.byteLength, mtime };
            stats_during_save += 1;
            const observed = { size: bytes.byteLength, mtime };
            observed_mtimes.push(observed.mtime);
            if (stats_during_save === 2) {
                // verified_stat has just observed a clean file. The external
                // writer replaces it right now, shrinking it.
                bytes = enc.encode('h\n');
                mtime = 99;
            }
            return observed;
        });
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri: unknown, content: Uint8Array) => {
            writes.push(new TextDecoder().decode(content));
        });
        const warning_spy = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const error_spy = vi.spyOn(vscode_mock.window, 'showErrorMessage');

        open_csv_table(uri('/tmp/pre-write-gap.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        saving = true;
        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'b' } });

        // Pin the injection point. The verification block's two stats must both
        // observe the clean file, and the third -- the pre-write stat -- must be
        // the one that sees mtime 99. If anyone later adds a stat inside the save
        // before the verification block, the external write would land early
        // enough for the pre-existing `snapshot_changed` branch to catch it, and
        // this test would stay green while silently no longer exercising the
        // pre-write stat. Assert the shape so that fails loudly instead.
        // (Stats past the third belong to the conflict-recovery refresh.)
        expect(observed_mtimes.slice(0, 3)).toEqual([1, 1, 99]);
        // The external write must survive: we must not have written at all.
        expect(writes).toEqual([]);
        // And the user must be told, not silently clobbered.
        expect(warning_spy).toHaveBeenCalledWith(
            expect.stringContaining('No pending edits were written'),
        );
        // A detected race is a conflict, never a generic save failure.
        expect(error_spy).not.toHaveBeenCalled();
        expect(panel.__messages).toContainEqual(
            expect.objectContaining({ type: 'saveResult', success: false }),
        );
        panel.dispose();
    });

    it('treats a pre-write stat failure as a conflict, not a save error', async () => {
        // If the final pre-write stat throws (file swapped or removed underneath
        // us), refusing is correct -- clobbering blind is worse. It must not fall
        // through to the generic "Failed to save" path.
        let saving = false;
        let stats_during_save = 0;
        const writes: string[] = [];

        // Every stat after the verification block's two throws, so this does not
        // depend on how many the implementation adds -- only that if it adds one,
        // the throw is handled as a conflict.
        vscode_mock.__setStatImplementation(async () => {
            if (saving) {
                stats_during_save += 1;
                if (stats_during_save > 2) throw new Error('ENOENT: vanished');
            }
            return { size: 100, mtime: 1 };
        });
        vscode_mock.__setReadFileImplementation(async () => enc.encode('h\na\n'));
        vscode_mock.__setWriteFileImplementation(async (_uri: unknown, content: Uint8Array) => {
            writes.push(new TextDecoder().decode(content));
        });
        const warning_spy = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const error_spy = vi.spyOn(vscode_mock.window, 'showErrorMessage');

        open_csv_table(uri('/tmp/pre-write-stat-throw.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        saving = true;
        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'b' } });

        expect(writes).toEqual([]);
        expect(warning_spy).toHaveBeenCalledWith(
            expect.stringContaining('No pending edits were written'),
        );
        expect(error_spy).not.toHaveBeenCalled();
        // The refusal's recovery refresh arms a bounded reload retry; dispose
        // here rather than relying on the next test's beforeEach to do it.
        panel.dispose();
    });

    it('refuses a changed source fingerprint before the save verification read', async () => {
        let mtime = 1;
        let reads = 0;
        const warning_spy = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            if (reads > 2) {
                expect(warning_spy).toHaveBeenCalledWith(
                    expect.stringContaining('No pending edits were written'),
                );
            }
            return enc.encode('h\na\n');
        });

        open_csv_table(uri('/tmp/fingerprint-conflict.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        mtime = 2;

        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'b' } });

        expect(panel.__messages).toContainEqual(expect.objectContaining({
            type: 'saveResult',
            success: false,
        }));
        expect(warning_spy).toHaveBeenCalledWith(
            expect.stringContaining('No pending edits were written'),
        );
    });

    it('refuses a same-size same-mtime external edit before saving', async () => {
        let reads = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => {
            reads += 1;
            return reads <= 2
                ? enc.encode('h\na\n')
                : enc.encode('h\nx\n');
        });
        const warning_spy = vi.spyOn(vscode_mock.window, 'showWarningMessage');

        open_csv_table(uri('/tmp/digest-conflict.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'b' } });

        expect(panel.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: false }));
        expect(warning_spy).toHaveBeenCalledWith(
            expect.stringContaining('No pending edits were written'),
        );
    });

    it('uses panel-local conflict recovery without publishing postSave', async () => {
        const file_path = '/tmp/local-conflict-recovery.csv';
        let bytes = enc.encode('h\na\n');
        let owner_builds = 0;
        let peer_builds = 0;
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        const owner_profile: ViewerProfile = {
            editing: true,
            plan_save: plan_csv_save,
            async build_source(raw: Uint8Array, path: string) {
                owner_builds += 1;
                return build_csv_source(raw, path);
            },
        };
        const peer_profile: ViewerProfile = {
            editing: false,
            async build_source(raw: Uint8Array, path: string) {
                peer_builds += 1;
                return build_csv_source(raw, path);
            },
        };
        const owner = open_csv_table(uri(file_path), state_store(), owner_profile);
        const peer = open_csv_table(uri(file_path), state_store(), peer_profile);
        await owner.__receive({ type: 'ready' });
        await peer.__receive({ type: 'ready' });
        await owner.__receive({ type: 'requestEditSession' });
        bytes = enc.encode('h\nx\n');

        await owner.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });

        expect(owner.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: false }));
        expect(owner_builds).toBe(2);
        expect(peer_builds).toBe(1);
        expect(source_refresh_snapshots(owner)).toHaveLength(1);
        expect(source_refresh_snapshots(peer)).toHaveLength(0);
    });

    it('detects an external edit that lands during CSV serialization', async () => {
        let external_changed = false;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => external_changed
            ? enc.encode('h\nx\n')
            : enc.encode('h\na\n'));
        const original_read_rows = CsvDataSource.prototype.read_rows;
        vi.spyOn(CsvDataSource.prototype, 'read_rows').mockImplementation(function (
            this: CsvDataSource,
            ...args: Parameters<CsvDataSource['read_rows']>
        ) {
            external_changed = true;
            return original_read_rows.apply(this, args);
        });

        open_csv_table(uri('/tmp/serialization-conflict.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });
        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'b' } });

        expect(panel.__messages).toContainEqual(expect.objectContaining({ type: 'saveResult', success: false }));
    });

    it('reports a save conflict cleanly even when the post-conflict reload fails', async () => {
        // An external change is detected (mtime differs), so the save is refused.
        // If the follow-up re-parse also throws, the user must see only the
        // conflict result — not a spurious generic "Failed to save" error.
        let call = 0;
        let mtime = 1;
        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime }));
        vscode_mock.__setReadFileImplementation(async () => {
            call++;
            if (call <= 2) return enc.encode('h\na\n'); // initial parse + verification
            if (call === 3) return enc.encode('h\nx\n'); // conflict digest check
            throw new Error('reload boom'); // bounded local recovery attempts fail
        });
        const error_spy = vi.spyOn(vscode_mock.window, 'showErrorMessage');

        open_csv_table(uri('/tmp/save.csv'));
        const panel = vscode_mock.__getPanels()[0];
        await panel.__receive({ type: 'ready' });
        await panel.__receive({ type: 'requestEditSession' });

        // External change bumps the mtime, so handle_save sees a conflict.
        mtime = 2;
        await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'b' } });

        const results = panel.__messages.filter(
            (m): m is { type: string; success: boolean } => (
                typeof m === 'object' && m !== null && 'type' in m
                && (m as { type: string }).type === 'saveResult'
            ),
        );
        expect(results).toEqual([expect.objectContaining({ type: 'saveResult', success: false })]);
        // Only the retry warning — no generic save-failure error.
        expect(error_spy).not.toHaveBeenCalled();
    });

    it('CSV preview reuse ignores an old reload that completes after the panel is reused', async () => {
        const old_reload = deferred<Uint8Array>();
        const old_read_started = deferred<void>();
        const new_load = deferred<Uint8Array>();
        const close_spy = vi.spyOn(CsvDataSource.prototype, 'close');

        vscode_mock.__setStatImplementation(async () => ({ size: 100, mtime: 0 }));
        vscode_mock.__setReadFileImplementation(async (request_uri) => {
            if (request_uri.fsPath === '/tmp/old.csv') {
                old_read_started.resolve();
                return old_reload.promise;
            }
            return new_load.promise;
        });

        show_csv_preview(uri('/tmp/old.csv'), uri('/ext'), state_store(), view_column(vscode_mock.ViewColumn.Active));
        const panel = vscode_mock.__getPanels()[0];
        const old_reload_done = vscode_mock.__getWatchers()[0].__fireChange();
        await old_read_started.promise;
        await old_reload_done;

        show_csv_preview(uri('/tmp/new.csv'), uri('/ext'), state_store(), view_column(vscode_mock.ViewColumn.Active));
        void panel.__receive({ type: 'ready' });

        new_load.resolve(enc.encode('h\nn\n1\n2\n'));
        await flush_promises();
        old_reload.resolve(enc.encode('h\nold\n'));
        await old_reload_done;
        await flush_promises();
        expect(vscode_mock.__getWatcherHistory()).toHaveLength(2);
        expect(vscode_mock.__getWatcherHistory()[0].__disposed).toBe(true);
        expect(vscode_mock.__getActiveWatchers()).toHaveLength(1);

        const metas = initial_snapshots(panel);
        expect(metas).toHaveLength(1);
        expect(metas[0].meta.sheets[0].rowCount).toBe(3);
        expect(refresh_snapshots(panel)).toHaveLength(0);
        expect(close_spy).toHaveBeenCalledTimes(1);
    });
    describe('a Save whose refresh ends without adopting', () => {
        const ended = (panel: { __messages: unknown[] }) => panel.__messages.filter((message) =>
            (message as { type?: string })?.type === 'refreshEndedWithoutAdoption');
        const success_revision = (panel: { __messages: unknown[] }) => (panel.__messages.find((message) =>
            (message as { type?: string; success?: boolean })?.type === 'saveResult'
            && (message as { success?: boolean }).success === true) as {
            lifecycle: { revision: number };
        }).lifecycle.revision;

        it('says nothing when the refresh adopts the saved file', async () => {
            let bytes = enc.encode('h\na\n');
            vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
            vscode_mock.__setReadFileImplementation(async () => bytes);
            vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
                bytes = new Uint8Array(content);
            });
            const panel = open_csv_table(uri('/tmp/presentation-adopted.csv'));
            await panel.__receive({ type: 'ready' });
            await panel.__receive({ type: 'requestEditSession' });
            await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
            await flush_promises();
            expect(refresh_snapshots(panel).length).toBeGreaterThan(0);
            expect(ended(panel)).toEqual([]);
        });

        it('names the Save when the refresh keeps the source because the old bytes came back', async () => {
            // Another program puts the original bytes back before the refresh
            // reads the file: it matches the adopted source, which is kept.
            const original = enc.encode('h\na\n');
            vscode_mock.__setStatImplementation(async () => ({ size: original.byteLength, mtime: 1 }));
            vscode_mock.__setReadFileImplementation(async () => original);
            vscode_mock.__setWriteFileImplementation(async () => {});
            const panel = open_csv_table(uri('/tmp/presentation-kept.csv'));
            await panel.__receive({ type: 'ready' });
            await panel.__receive({ type: 'requestEditSession' });
            await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
            await flush_promises();
            expect(ended(panel)).toEqual([{
                type: 'refreshEndedWithoutAdoption',
                revision: success_revision(panel),
            }]);
            // Another kept refresh, with no Save waiting, says nothing more.
            await vscode_mock.__getWatchers()[0].__fireChange();
            await flush_promises();
            expect(ended(panel)).toHaveLength(1);
        });

        it('names the Save when the refresh fails', async () => {
            vi.useFakeTimers();
            let bytes = enc.encode('h\na\n');
            let saved = false;
            vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
            vscode_mock.__setReadFileImplementation(async () => {
                if (saved) throw new Error('unreadable');
                return bytes;
            });
            vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
                bytes = new Uint8Array(content);
                saved = true;
            });
            vi.spyOn(vscode_mock.window, 'showWarningMessage').mockResolvedValue(undefined as never);
            const panel = open_csv_table(uri('/tmp/presentation-failed.csv'));
            await panel.__receive({ type: 'ready' });
            await panel.__receive({ type: 'requestEditSession' });
            await panel.__receive({ type: 'saveCsv', edits: { '0:0': 'saved' } });
            await vi.advanceTimersByTimeAsync(FILE_SETTLE_LIMIT_MS * 4);
            expect(ended(panel)).toEqual([{
                type: 'refreshEndedWithoutAdoption',
                revision: success_revision(panel),
            }]);
            vi.useRealTimers();
        });
    });
});
