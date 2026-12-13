import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { attach_viewer, type ViewerProfile } from '../viewer-controller';
import { CsvDataSource } from '../data-source/csv-source';
import { SourceFileChangedError } from '../data-source/source-file';
import { with_in_memory_authority_transactions } from '../state-authority';
import type { HostMessage } from '../types';
import { versioned_state_store } from './helpers/versioned-state-store';
import * as vscode_mock from './mocks/vscode';
import { fake_viewer_host } from './mocks/host-ports';

const enc = new TextEncoder();

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
}

type Snapshot = { identity: unknown; generation: number };

function snapshots(panel: { __messages: unknown[] }): Snapshot[] {
    return (panel.__messages as { type?: string; snapshot?: Snapshot }[])
        .filter((message) => message.type === 'workbookSnapshot')
        .map((message) => message.snapshot!);
}

function row_data(panel: { __messages: unknown[] }, request_id: string) {
    return (panel.__messages as Extract<HostMessage, { type: 'rowData' }>[])
        .find((message) => message.type === 'rowData' && message.requestId === request_id);
}

beforeEach(() => {
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
});

describe('a file-backed source whose file changed under it', () => {
    /**
     * A viewer over a file-backed source rewritten with the same bytes. With
     * `hold_forced`, the reload the change asks for waits until released.
     */
    async function open_changing(hold_forced: boolean) {
        const bytes = enc.encode('h\na\nb\n');
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        const sources: CsvDataSource[] = [];
        const forced = deferred<void>();
        let builds = 0;
        const profile: ViewerProfile = {
            editing: false,
            prefer_file_source: true,
            async build_source() {
                throw new Error('whole-file builder should not run');
            },
            async build_file_source() {
                builds += 1;
                if (builds === 2 && hold_forced) await forced.promise;
                const source = await CsvDataSource.create(bytes, ',', 10, { firstRowIsHeader: true });
                sources.push(source);
                // Rewritten with the same bytes: the digest does not change.
                return { source, digest: 'same-bytes', size: bytes.byteLength, mtime: 1 };
            },
        };
        const warning = vi.spyOn(fake_viewer_host.ui, 'show_warning');
        const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
        const controller = attach_viewer(
            panel as unknown as Parameters<typeof attach_viewer>[0],
            vscode_mock.Uri.file('/tmp/changed-under-source.parquet') as unknown as vscode.Uri,
            with_in_memory_authority_transactions(versioned_state_store().store),
            profile,
            fake_viewer_host,
            { requestClose: () => panel.dispose() },
        );
        panel.onDidDispose(() => controller.dispose());
        const ack = async () => {
            await panel.__receive({
                type: 'snapshotApplied', identity: snapshots(panel).at(-1)!.identity, disposition: 'applied',
            });
        };
        // A count of its own per request, so none is answered from the core's cache.
        const request = async (request_id: string, count: number) => {
            await panel.__receive({
                type: 'requestRows', sheetIndex: 0, startRow: 0, count,
                requestId: request_id, generation: snapshots(panel).at(-1)!.generation,
            });
            await vi.waitFor(() => expect(row_data(panel, request_id)).toBeDefined());
            const reply = row_data(panel, request_id)!;
            return {
                rows: reply.rows.map((row) => row.map((cell) => cell?.raw)),
                unavailable: reply.unavailable === true,
            };
        };

        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(snapshots(panel)).toHaveLength(1));
        await ack();
        expect(await request('before', 10)).toEqual({ rows: [['a'], ['b']], unavailable: false });

        const refuse = () => { throw new SourceFileChangedError('Parquet'); };
        vi.spyOn(sources[0], 'read_rows').mockImplementation(refuse);
        vi.spyOn(sources[0], 'read_rows_indexed').mockImplementation(refuse);
        expect(await request('changed', 11)).toEqual({ rows: [], unavailable: true });
        await vi.waitFor(() => expect(builds).toBe(2));
        expect(warning).toHaveBeenCalledOnce();
        expect(warning.mock.calls[0][0]).toMatch(/changed on disk while Table Viewer was reading it/u);
        return { panel, ack, request, forced, builds: () => builds };
    }

    it('is replaced by the reload it asks for', async () => {
        const { panel, ack, request } = await open_changing(false);
        await vi.waitFor(() => expect(snapshots(panel).length).toBeGreaterThan(1));
        await ack();
        // The source that refused is gone: these rows come from a new one.
        expect(await request('after', 12)).toEqual({ rows: [['a'], ['b']], unavailable: false });
    });

    it('is replaced even when a later ordinary reload finds the same bytes', async () => {
        const { panel, ack, request, forced, builds } = await open_changing(true);
        // A watcher's unforced reload supersedes the forced one.
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(builds()).toBe(3));
        forced.resolve();
        await vi.waitFor(() => expect(snapshots(panel).length).toBeGreaterThan(1));
        await ack();
        expect(await request('after', 12)).toEqual({ rows: [['a'], ['b']], unavailable: false });
    });
});
