import * as fs from 'node:fs';
import { pack_row_page } from '../row-page-codec';
import { page_cells } from './helpers/row-page';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeParquet } from 'dta-parser-1.1';
import type * as vscode from 'vscode';
import { attach_viewer, profile_for, type ViewerProfile } from '../viewer-controller';
import { CsvDataSource } from '../data-source/csv-source';
import { SourceFileChangedError } from '../data-source/source-file';
import { with_in_memory_authority_transactions } from '../state-authority';
import type { HostMessage } from '../types';
import { versioned_state_store } from './helpers/versioned-state-store';
import { ViewerPanelCore } from '../panel-core';
import { transform_schema_for_sheet } from '../types';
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
    async function open_changing(hold_forced: boolean, digest_of = (_build: number) => 'same-bytes') {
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
                // Rewritten with the same bytes, unless a test says otherwise.
                return { source, digest: digest_of(builds), size: bytes.byteLength, mtime: 1 };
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
                rows: page_cells(reply.rows).map((row) => row.map((cell) => cell?.raw)),
                unavailable: reply.unavailable === true,
            };
        };

        await panel.__receive({ type: 'ready' });
        await vi.waitFor(() => expect(snapshots(panel)).toHaveLength(1));
        await ack();
        expect(await request('before', 10)).toEqual({ rows: [['a'], ['b']], unavailable: false });

        const refuse = () => { throw new SourceFileChangedError('Parquet'); };
        /** Make the first source refuse every read, as one whose file changed does. */
        const change = () => {
            vi.spyOn(sources[0], 'read_rows').mockImplementation(refuse);
            vi.spyOn(sources[0], 'read_rows_indexed').mockImplementation(refuse);
            vi.spyOn(sources[0], 'read_columns').mockImplementation(refuse);
        };
        return { panel, ack, request, forced, builds: () => builds, change, warning, sources };
    }

    async function open_changed_by_rows(hold_forced: boolean) {
        const opened = await open_changing(hold_forced);
        opened.change();
        expect(await opened.request('changed', 11)).toEqual({ rows: [], unavailable: true });
        await vi.waitFor(() => expect(opened.builds()).toBe(2));
        // Rows scrolled over the change load again after the reload, without a word.
        expect(opened.warning).not.toHaveBeenCalled();
        return opened;
    }

    it('is replaced by the reload it asks for', async () => {
        const { panel, ack, request } = await open_changed_by_rows(false);
        await vi.waitFor(() => expect(snapshots(panel).length).toBeGreaterThan(1));
        await ack();
        // The source that refused is gone: these rows come from a new one.
        expect(await request('after', 12)).toEqual({ rows: [['a'], ['b']], unavailable: false });
    });

    it('is replaced even when a later ordinary reload finds the same bytes', async () => {
        const { panel, ack, request, forced, builds } = await open_changed_by_rows(true);
        // A watcher's unforced reload supersedes the forced one.
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(builds()).toBe(3));
        forced.resolve();
        await vi.waitFor(() => expect(snapshots(panel).length).toBeGreaterThan(1));
        await ack();
        expect(await request('after', 12)).toEqual({ rows: [['a'], ['b']], unavailable: false });
    });

    it('is replaced when a sort finds the change, and not on a report for an older source', async () => {
        let core: ViewerPanelCore | undefined;
        const handle = ViewerPanelCore.prototype.handle_message;
        vi.spyOn(ViewerPanelCore.prototype, 'handle_message').mockImplementation(function (
            this: ViewerPanelCore,
            ...args: Parameters<ViewerPanelCore['handle_message']>
        ) {
            core = this;
            return handle.apply(this, args);
        });
        // The third build finds other bytes, so a watcher reload replaces the source.
        const { panel, ack, request, builds, change, sources } = await open_changing(
            false, (build) => build >= 3 ? 'other-bytes' : 'same-bytes',
        );
        const stale_generation = core!.source_generation;
        change();
        const snapshot = snapshots(panel).at(-1)!;
        await panel.__receive({
            type: 'setTransform',
            sheetIndex: 0,
            requestId: 'sort',
            generation: snapshot.generation,
            sourceGeneration: core!.source_generation,
            intent: 'user',
            state: {
                sort: [{ colIndex: 0, direction: 'desc' }],
                filters: [],
                schema: transform_schema_for_sheet(sources[0].meta().sheets[0]),
            },
        });
        await vi.waitFor(() => expect(builds()).toBe(2));
        await vi.waitFor(() => expect(core!.source_generation).toBeGreaterThan(stale_generation));
        await vi.waitFor(() => expect(snapshots(panel).length).toBeGreaterThan(1));
        await ack();
        expect(await request('after-sort', 12)).toEqual({ rows: [['a'], ['b']], unavailable: false });

        // An ordinary reload of other bytes replaces that source in turn.
        const replaced_generation = core!.source_generation;
        await vscode_mock.__getWatchers()[0].__fireChange();
        await vi.waitFor(() => expect(core!.source_generation).toBeGreaterThan(replaced_generation));
        expect(builds()).toBe(3);
        // A late report naming a source already replaced asks for nothing.
        const report = (core as unknown as { on_source_changed(generation: number): void }).on_source_changed;
        report(replaced_generation);
        report(stale_generation);
        await new Promise((resolve) => setImmediate(resolve));
        expect(builds()).toBe(3);
    });

    it.each<[string, (file: string) => void | Promise<void>]>([
        ['whose timestamp alone changed', (file) => {
            const later = new Date(Date.now() + 5_000);
            fs.utimesSync(file, later, later);
        }],
        // The source's descriptor is then of the unlinked file. The watcher's
        // refresh finds the same bytes at the path and keeps that source, so
        // it is the next read that has the file loaded again.
        ['replaced by a copy of itself, which the watcher reports', async (file) => {
            fs.copyFileSync(file, `${file}.tmp`);
            fs.renameSync(`${file}.tmp`, file);
            await vscode_mock.__getActiveWatchers()[0].__fireCreate();
        }],
    ])('reloads a Parquet file %s, without a warning', async (_what, touch) => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-touched-'));
        const file = path.join(directory, 'touched.parquet');
        fs.writeFileSync(file, writeParquet({
            variables: [{ name: 'id', type: 'long', values: Array.from({ length: 4096 }, (_, row) => row) }],
        }, { rowGroupSize: 256 }));
        vscode_mock.__setStatImplementation(async () => {
            const stat = fs.statSync(file);
            return { mtime: stat.mtime.getTime(), size: stat.size };
        });
        // The source hashes its own descriptor: the file is never held whole.
        const read_file = vi.fn(async () => new Uint8Array(fs.readFileSync(file)));
        vscode_mock.__setReadFileImplementation(read_file);
        const warning = vi.spyOn(fake_viewer_host.ui, 'show_warning');
        const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table');
        const controller = attach_viewer(
            panel as unknown as Parameters<typeof attach_viewer>[0],
            vscode_mock.Uri.file(file) as unknown as vscode.Uri,
            with_in_memory_authority_transactions(versioned_state_store().store),
            profile_for(file),
            fake_viewer_host,
        );
        try {
            await panel.__receive({ type: 'ready' });
            await vi.waitFor(() => expect(snapshots(panel)).toHaveLength(1));
            const first = snapshots(panel)[0];
            await panel.__receive({ type: 'snapshotApplied', identity: first.identity, disposition: 'applied' });
            await touch(file);
            await panel.__receive({
                type: 'requestRows', sheetIndex: 0, startRow: 2500, count: 2,
                requestId: 'touched', generation: first.generation,
            });
            expect(row_data(panel, 'touched')).toMatchObject({ rows: pack_row_page([]), unavailable: true });
            await vi.waitFor(() => expect(snapshots(panel)).toHaveLength(2));
            const reloaded = snapshots(panel)[1];
            await panel.__receive({ type: 'snapshotApplied', identity: reloaded.identity, disposition: 'applied' });
            await panel.__receive({
                type: 'requestRows', sheetIndex: 0, startRow: 2500, count: 2,
                requestId: 'reloaded', generation: reloaded.generation,
            });
            await vi.waitFor(() => expect(row_data(panel, 'reloaded')).toBeDefined());
            expect(page_cells(row_data(panel, 'reloaded')!.rows).map((row) => row[0]?.raw)).toEqual(['2500', '2501']);
            expect(warning).not.toHaveBeenCalled();
            expect(read_file).not.toHaveBeenCalled();
        } finally {
            controller.dispose();
            panel.dispose();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});
