// @vitest-environment jsdom
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRoot } from 'react-dom/client';
import React, { act } from 'react';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type * as vscode from 'vscode';
import { attach_viewer, profile_for } from '../viewer-controller';
import { with_in_memory_authority_transactions } from '../state-authority';
import { versioned_state_store } from './helpers/versioned-state-store';
import {
    UNCONFIRMED_STORED_KIND_DETAIL,
    unconfirmed_stored_kind_detail,
    worksheet_identity_key,
    type CsvDirtyEntry,
    type CsvObservedFileBase,
    type HostMessage,
} from '../types';
import { ZipPackage } from '../zip-package';
import { run_xlsx_workbook_write_job } from '../xlsx-workbook-write-job';
import * as vscode_mock from './mocks/vscode';
import { fake_viewer_host } from './mocks/host-ports';
import { use_editing } from '../webview/use-editing';
import { KNOWN_FILE_SIDE_LIMIT, type EditSessionStore } from '../webview/edit-session-store';
import {
    create_edit_session_registry,
    forget_known_file_sides_of_receipt_rows,
    distrust_known_file_sides_of_reshaped_sheets,
    own_save_deltas_for_refresh,
    receipt_row_deltas,
    refresh_may_move_every_sheet,
    type EditSessionRegistry,
    type OwnSaveReceipt,
    type WorksheetSourceShape,
} from '../webview/edit-session-registry';
import { run_discard_transaction } from '../webview/discard-transaction-model';
import { collect_save_payload } from '../webview/csv-save-model';
import { create_history_store, type HistoryStore } from '../webview/history-store';
import { create_history_replay_coordinator, type HistoryReplayCoordinator } from '../webview/history-replay-coordinator';
import { replayed_store_entry } from '../webview/history-replay-request-model';
import { absent_overlay, overlay_state_from_dirty_entry } from '../webview/history-cell-state-model';
import { commit_staged_transaction } from '../webview/staged-mutation';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * A cell's stored kind (how the file stores its value: the number 42 or the
 * text "42") outlives the pending entry that knew it.
 *
 * A saved appended row's receipt, or a Save conflict the user acknowledged,
 * records the kind on the cell's entry. Reverting the cell to the file value,
 * or a Redo that clears it, removes that entry; the edit-session store keeps
 * the file side it knew, and the next edit or replay that brings an entry back
 * over the same file text takes the kind from there. Without it, Save compares
 * text alone and writes over another program's change of the kind.
 *
 * Everything below runs through the real host (writer, watcher, replay
 * prepare and commit), the real edit-session store, `use_editing` and the
 * replay coordinator, landing each replay as app.tsx does.
 */

const FIXTURES = path.join(__dirname, 'fixtures');
const SHEET_PART = '/xl/worksheets/sheet1.xml';
const TEXT_42 = '<c r="A4" t="inlineStr"><is><t>42</t></is></c>';
const NUMBER_42 = '<c r="A4"><v>42</v></c>';

type Panel = ReturnType<typeof vscode_mock.window.createWebviewPanel> & {
    __messages: unknown[];
    __receive(message: unknown): Promise<void>;
};

async function wait_for_observable(predicate: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (predicate()) return;
        await new Promise((done) => { setImmediate(done); });
    }
    throw new Error('Observable result did not arrive.');
}

function typed(message: unknown): string | undefined {
    return typeof message === 'object' && message !== null
        ? (message as { type?: string }).type
        : undefined;
}

function latest_snapshot(panel: Panel) {
    const message = [...panel.__messages].reverse().find((candidate) => typed(candidate) === 'workbookSnapshot');
    return (message as { snapshot: {
        identity: { deliveryId: number; sourceBasis: { physicalRevision: number } };
        generation: number;
        sourceGeneration: number;
        presentation: 'initial' | 'refresh';
        reason: string;
        savedRequest?: string;
        foreignSave?: true;
        meta: { sheets: WorksheetSourceShape[] };
    } }).snapshot;
}

/** What App compares a refresh with: the generation and file revision it last applied. */
function applied_basis(snapshot: ReturnType<typeof latest_snapshot>) {
    return { sourceGeneration: snapshot.sourceGeneration, physicalRevision: snapshot.identity.sourceBasis.physicalRevision };
}

describe('a cell\'s known stored kind across a removed entry', () => {
    let file_path: string;
    let case_index = 0;
    let bytes: Uint8Array;
    let authority: ReturnType<typeof with_in_memory_authority_transactions>;

    beforeEach(() => {
        vscode_mock.__reset();
        file_path = `/tmp/known-file-kind-${process.pid}-${++case_index}.xlsx`;
        authority = with_in_memory_authority_transactions(versioned_state_store({}).store);
        bytes = fs.readFileSync(path.join(FIXTURES, 'basic.xlsx'));
        vscode_mock.__setStatImplementation(async () => ({ size: bytes.byteLength, mtime: 1 }));
        vscode_mock.__setReadFileImplementation(async () => bytes);
        vscode_mock.__setWriteFileImplementation(async (_uri, content) => {
            bytes = new Uint8Array(content);
        });
    });

    const people = { sheetIndex: 0, sheetName: 'People', worksheetId: worksheet_identity_key('1', 'People') };

    async function open_ready(): Promise<Panel> {
        const panel = vscode_mock.window.createWebviewPanel('tableViewer.editor', 'table') as Panel;
        const controller = attach_viewer(
            panel as unknown as Parameters<typeof attach_viewer>[0],
            vscode_mock.Uri.file(file_path) as unknown as vscode.Uri,
            // One per file, shared by its panels, as the extension holds it.
            authority,
            profile_for(file_path),
            {
                ...fake_viewer_host,
                xlsxWorkbookWriter: { write: async (request) => run_xlsx_workbook_write_job(request) },
            },
            { structuralEditingEnabled: true },
        );
        panel.onDidDispose(() => controller.dispose());
        onTestFinished(() => panel.dispose());
        await panel.__receive({ type: 'ready', structuralLayout: 1 });
        await wait_for_observable(() => panel.__messages.some((message) => typed(message) === 'workbookSnapshot'));
        await panel.__receive({ type: 'snapshotApplied', identity: latest_snapshot(panel).identity, disposition: 'applied' });
        return panel;
    }

    function reply<T extends HostMessage['type']>(panel: Panel, from: number, ...types: T[]) {
        return panel.__messages.slice(from).find((message) => types.includes(typed(message) as T)) as
            Extract<HostMessage, { type: T }> | undefined;
    }

    async function edit_session(panel: Panel, prefix: string): Promise<string> {
        for (let attempt = 0; attempt < 100; attempt += 1) {
            const requestId = `${prefix}-${attempt}`;
            const before = panel.__messages.length;
            await panel.__receive({ type: 'requestEditSession', requestId, sheetIndex: 0 });
            const result = reply(panel, before, 'editSessionResult');
            if (result?.granted && result.editSessionId !== undefined) return result.editSessionId;
            await new Promise((done) => { setImmediate(done); });
        }
        throw new Error('Edit session did not become available.');
    }

    function worksheet_request(session: string, id: string, overrides: Record<string, unknown>) {
        return {
            editSessionId: session,
            saveRequestId: id,
            worksheets: [{ ...people, edits: {}, dirtyEdits: {}, ...overrides }],
        };
    }

    async function save(panel: Panel, session: string, id: string, overrides: Record<string, unknown>) {
        await panel.__receive({ type: 'saveCsv', operation: worksheet_request(session, id, overrides) });
        let result: Extract<HostMessage, { type: 'saveResult' }> | undefined;
        await wait_for_observable(() => {
            result = panel.__messages.find((message) => typed(message) === 'saveResult'
                && (message as { lifecycle: { operation: { saveRequestId: string } } })
                    .lifecycle.operation.saveRequestId === id) as typeof result;
            return result !== undefined;
        });
        return result!;
    }

    /** Append a row to People with `value` in A4 and save it, returning the receipt's row. */
    async function save_appended_row(panel: Panel, value: string, prefix: string, held?: string) {
        const session = held ?? await edit_session(panel, `${prefix}-append-edit`);
        const before = panel.__messages.length;
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: `${prefix}-append`,
            editSessionId: session,
            worksheet: people,
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            count: 1,
        });
        const admission = reply(panel, before, 'appendRowsResult')!;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({ type: 'settleRowAdmission', requestId: `${prefix}-append`, editSessionId: session, accepted: true });
        const result = await save(panel, session, `${prefix}-save-append`, {
            structuralChanges: {
                formatTemplates: [admission.formatTemplate!],
                appendedRows: [{
                    id: admission.rowIds![0],
                    cells: { 0: { value, valueEditOrder: 1 } },
                    formatTemplateId: admission.formatTemplate!.id,
                    createdOrder: 1,
                }],
                tailRemovals: [],
                appendBasis: admission.appendBasis!,
                conflicts: [],
            },
        });
        expect(result.success).toBe(true);
        return result.receipt!;
    }

    /**
     * Another program re-saves the last row: `mutate` rewrites its XML. The
     * refreshed snapshot reaches `registry` as App delivers one.
     */
    async function rewrite_last_row(
        panel: Panel,
        mutate: (row_xml: string) => string,
        registry?: EditSessionRegistry,
    ): Promise<void> {
        const zip = ZipPackage.open(bytes);
        const sheet = Buffer.from(zip.read(SHEET_PART)!).toString('utf8');
        const start = sheet.lastIndexOf('<row ');
        zip.replace(SHEET_PART, Buffer.from(sheet.slice(0, start) + mutate(sheet.slice(start)), 'utf8'));
        const before = latest_snapshot(panel);
        bytes = zip.write();
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before.sourceGeneration);
        if (registry !== undefined) {
            const after = latest_snapshot(panel);
            distrust_known_file_sides_of_reshaped_sheets(
                registry, before.meta.sheets, after.meta.sheets, undefined,
                refresh_may_move_every_sheet(after, applied_basis(before)),
            );
        }
    }

    /** What App holds from this window's own Save receipt (`own_save_receipt_ref`). */
    function own_receipt(
        opened: ReturnType<typeof latest_snapshot>,
        receipt: Awaited<ReturnType<typeof save_appended_row>>,
        save_request_id: string,
    ): OwnSaveReceipt {
        return {
            saveRequestId: save_request_id,
            sourceGeneration: opened.sourceGeneration,
            deltas: receipt_row_deltas(opened.meta.sheets, receipt),
        };
    }

    /**
     * App's shape rule on a refresh: a sheet whose row change the held own
     * Save receipt exactly explains, on a delivery the host says is that
     * Save's bytes (`savedRequest`), keeps its known kinds. Returns what App
     * holds afterwards.
     */
    function deliver_refresh(
        registry: EditSessionRegistry,
        before: ReturnType<typeof latest_snapshot>,
        held: OwnSaveReceipt | undefined,
    ): OwnSaveReceipt | undefined {
        const refreshed = latest_snapshot(panel_of(registry));
        const own = own_save_deltas_for_refresh(held, refreshed);
        distrust_known_file_sides_of_reshaped_sheets(
            registry, before.meta.sheets, refreshed.meta.sheets, own.deltas,
            refresh_may_move_every_sheet(refreshed, applied_basis(before), own.deltas),
        );
        return own.held;
    }
    const panels = new WeakMap<EditSessionRegistry, Panel>();
    const panel_of = (registry: EditSessionRegistry): Panel => panels.get(registry)!;

    /** Another program re-saves the sheet: `from` becomes `to` wherever it is. */
    async function rewrite_sheet(panel: Panel, from: string, to: string, registry?: EditSessionRegistry): Promise<void> {
        const zip = ZipPackage.open(bytes);
        const sheet = Buffer.from(zip.read(SHEET_PART)!).toString('utf8');
        expect(sheet).toContain(from);
        zip.replace(SHEET_PART, Buffer.from(sheet.replace(from, to), 'utf8'));
        const before = latest_snapshot(panel);
        bytes = zip.write();
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before.sourceGeneration);
        if (registry !== undefined) {
            const after = latest_snapshot(panel);
            distrust_known_file_sides_of_reshaped_sheets(
                registry, before.meta.sheets, after.meta.sheets, undefined,
                refresh_may_move_every_sheet(after, applied_basis(before)),
            );
        }
    }

    /** Another program re-saves A4: `from` becomes `to`. */
    async function rewrite_a4(panel: Panel, from: string, to: string, registry?: EditSessionRegistry): Promise<void> {
        await rewrite_last_row(panel, (row) => {
            expect(row).toContain(from);
            return row.replace(from, to);
        }, registry);
    }

    function tail(): string {
        const sheet = Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8');
        return sheet.slice(sheet.lastIndexOf('<row '), sheet.indexOf('</sheetData>'));
    }

    interface Session {
        readonly panel: Panel;
        readonly session: string;
        readonly registry: EditSessionRegistry;
        readonly store: EditSessionStore;
        readonly history: HistoryStore;
        readonly coordinator: HistoryReplayCoordinator;
        replay(direction: 'undo' | 'redo'): Promise<void>;
        /** Type into A4 through `use_editing`, recording history, and publish the store. */
        type(value: string): Promise<void>;
        /** Publish the store as the renderer does after any change. */
        publish(): Promise<void>;
        /** Save what the store holds for A4. */
        save(id: string): Promise<Extract<HostMessage, { type: 'saveResult' }>>;
        /** A file change seen by the hook, as a reload delivers it. */
        reload(): Promise<void>;
        /** Discard every edit as App does, ending the session (Undo acquires another). */
        discard(): Promise<void>;
        /** A successful Save ended the session: the next replay acquires another. */
        saved(): void;
    }

    /**
     * Append a row with 42 in A4, Save, let `before_undo` change the file, then
     * Undo the typing through the replay coordinator. The store then holds the
     * Undo's entry, which knows the receipt's numeric kind.
     */
    async function undo_saved_typing(
        before_undo?: (panel: Panel) => Promise<void>,
        /** A session of the same window whose store this one keeps, as App does. */
        previous?: { readonly session: Session; readonly receipt: boolean },
    ): Promise<Session> {
        const panel = previous?.session.panel ?? await open_ready();
        const prefix = previous === undefined ? 'first' : 'second';
        const opened = latest_snapshot(panel);
        const receipt = await save_appended_row(panel, '42', prefix);
        const assignment = receipt.appendedRows[0];
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== opened.sourceGeneration);
        if (previous !== undefined) {
            // What App does with the Save's answer and the refresh after it.
            if (previous.receipt) {
                forget_known_file_sides_of_receipt_rows(previous.session.registry, opened.meta.sheets, receipt);
            }
            deliver_refresh(previous.session.registry, opened, own_receipt(opened, receipt, `${prefix}-save-append`));
        }
        await before_undo?.(panel);

        const history = create_history_store();
        const blank = { id: assignment.pendingRowId, cells: {}, formatTemplateId: 'format', createdOrder: 1 };
        const filled = { ...blank, cells: { 0: { value: '42', valueEditOrder: 1 } } };
        for (const [label, before, after] of [['Append row', null, blank], ['Edit cell', blank, filled]] as const) {
            history.stage_record({
                label,
                changes: [{
                    kind: 'rowAppend',
                    delta: {
                        worksheet: people,
                        pendingRowId: blank.id,
                        before,
                        after,
                        beforeIndex: before === null ? null : 0,
                        afterIndex: 0,
                        formatTemplates: [{ id: 'format', format: assignment.savedRow!.format }],
                    },
                }],
            } as never)!.commit();
        }
        history.rekey_saved_rows([{ ...assignment, worksheet: people } as never]);

        let session = await edit_session(panel, `${prefix}-undo-typing`);
        let held = true;
        const registry = previous?.session.registry ?? create_edit_session_registry(() => session);
        panels.set(registry, panel);
        const store = registry.for_sheet(0);
        if (previous !== undefined) store.install({ session_id: session }, {});
        let ids = 0;
        const routes: Promise<void>[] = [];
        const coordinator: HistoryReplayCoordinator = create_history_replay_coordinator({
            history: () => history.snapshot(),
            // As App's: undoing a Discard acquires a new session, installed
            // into the same worksheet store.
            ensure_session: async () => {
                if (held) return true;
                session = await edit_session(panel, 'regrant');
                store.install({ session_id: session });
                held = true;
                await act(async () => root.render(React.createElement(Harness)));
                return true;
            },
            read_overlay: (_worksheet, row, column) => {
                const entry = store.get(`${row}:${column}`);
                return entry === undefined ? absent_overlay() : overlay_state_from_dirty_entry(entry);
            },
            read_known_file_side: (_worksheet, row, column) => store.known_file_side(`${row}:${column}`),
            post: (message) => {
                routes.push((async () => {
                    const before = panel.__messages.length;
                    await panel.__receive(message);
                    if (message.type === 'abandonHistoryReplay') return;
                    const answer = () => reply(
                        panel,
                        before,
                        'historyReplayPrepared',
                        'historyReplayPrepareRefused',
                        'historyReplayCommitted',
                        'historyReplayCommitRefused',
                    );
                    await wait_for_observable(() => answer() !== undefined);
                    const received = answer()!;
                    if (received.type === 'historyReplayPrepared') coordinator.on_prepared(received.prepared);
                    else if (received.type === 'historyReplayPrepareRefused') coordinator.on_prepare_refused(received.refusal);
                    else if (received.type === 'historyReplayCommitRefused') coordinator.on_commit_refused(received.refusal);
                    else {
                        // Land it as app.tsx does: the store and history move together.
                        const accepted = coordinator.on_committed(received.committed)!;
                        const writes = accepted.committed.cells.map((cell) => ({
                            key: cell.key,
                            entry: replayed_store_entry(cell.entry),
                        }));
                        expect(commit_staged_transaction([
                            store.stage_writes(session, writes, true)!,
                            history.stage_move(accepted.direction, accepted.entry),
                        ])).toBe(true);
                    }
                })());
            },
            next_id: (prefix) => `${prefix}-${++ids}`,
        });
        const replay = async (direction: 'undo' | 'redo') => {
            const outcome = await coordinator.begin(direction);
            await Promise.all(routes);
            expect(outcome.kind, JSON.stringify(outcome)).toBe('committed');
        };

        let hook: ReturnType<typeof use_editing> | undefined;
        let reload_token = 1;
        const Harness = () => {
            hook = use_editing(() => '42', reload_token, session, store, {
                syntax: 'markdown',
                get_cell: () => ({ raw: '42', formatted: '42', rawType: 'string', bold: false, italic: false }),
                next_value_edit_order: () => 2,
                capture: { worksheet: people, history },
            });
            return null;
        };
        const root = createRoot(document.createElement('div'));
        onTestFinished(() => act(() => root.unmount()));
        await act(async () => root.render(React.createElement(Harness)));

        let sequence = 0;
        const publish = async () => {
            const before = panel.__messages.length;
            await panel.__receive({
                type: 'pendingEditsChanged',
                editSessionId: session,
                sequence: ++sequence,
                ...people,
                edits: Object.fromEntries(store.snapshot()),
            });
            await wait_for_observable(() => reply(panel, before, 'pendingEditsAcknowledged') !== undefined);
        };

        await replay('undo');
        expect(store.get('3:0')).toMatchObject({ value: '', base: '42', baseKind: 'n' });
        return {
            panel,
            get session() { return session; },
            registry,
            store,
            history,
            coordinator,
            replay,
            publish,
            type: async (value) => {
                await act(async () => hook!.commit_edit(3, 0, value));
                await publish();
            },
            save: (id) => {
                const payload = collect_save_payload(store.snapshot());
                if (payload.status !== 'ready') throw new Error('Save blocked');
                const dirty = payload.dirtyEdits['3:0'];
                return save(panel, session, id, {
                    edits: { '3:0': (dirty as CsvDirtyEntry).value },
                    dirtyEdits: { '3:0': dirty },
                });
            },
            reload: async () => {
                reload_token += 1;
                await act(async () => root.render(React.createElement(Harness)));
            },
            saved: () => { held = false; },
            discard: async () => {
                const outcome = run_discard_transaction({
                    registry,
                    history,
                    sessionId: session,
                    sheets: latest_snapshot(panel).meta.sheets,
                });
                expect(outcome.kind).toBe('recorded');
                const before = panel.__messages.length;
                await panel.__receive({ type: 'discardEditSession', editSessionId: session });
                await wait_for_observable(() => reply(panel, before, 'discardEditSessionResult') !== undefined);
                expect(reply(panel, before, 'discardEditSessionResult')!.cleared).toBe(true);
                held = false;
                expect(store.get('3:0')).toBeUndefined();
            },
        };
    }

    /** Save, see the number-to-text conflict, and accept it as the renderer does. */
    async function acknowledge_text_kind(cell: Session): Promise<void> {
        const refused = await cell.save('acknowledge');
        expect(refused).toMatchObject({
            success: false,
            rejection: { reason: 'baseMismatch', observedBases: { '3:0': { value: '42', kind: 't' } } },
        });
        const observed = (refused as unknown as { rejection: { observedBases: Record<string, CsvObservedFileBase> } })
            .rejection.observedBases['3:0'];
        cell.store.observe_file_bases(cell.session, new Map([['3:0', observed]]));
        await cell.publish();
        expect(cell.store.get('3:0')!.observedBase).toEqual({ value: '42', kind: 't' });
    }

    describe('Undo of a revert to the acknowledged file value (Astra A1)', () => {
        async function acknowledged_then_retyped(last: string): Promise<Session> {
            const cell = await undo_saved_typing((panel) => rewrite_a4(panel, '><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'));
            await acknowledge_text_kind(cell);
            await cell.type('81');
            await cell.type(last);
            await cell.replay('undo');
            expect(cell.store.get('3:0')).toMatchObject({ value: '81', base: '42', baseKind: 'n' });
            return cell;
        }

        it('refuses Save when another program stores the number again', async () => {
            const cell = await acknowledged_then_retyped('42');
            // The revert removed the entry; Undo brought 81 back.
            await rewrite_a4(cell.panel, TEXT_42, NUMBER_42);
            await cell.reload();
            const result = await cell.save('after-revert-undo');
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 'n' } } },
            });
            expect(tail()).toContain(NUMBER_42);
        });

        it('saves over the unchanged acknowledged text without another conflict', async () => {
            const cell = await acknowledged_then_retyped('42');
            const result = await cell.save('after-revert-undo-unchanged');
            expect(result.success).toBe(true);
            expect(tail()).toContain('<c r="A4"><v>81</v></c>');
        });

        it('control: Undo of 82 (no revert) refuses Save when the number comes back', async () => {
            const cell = await acknowledged_then_retyped('82');
            await rewrite_a4(cell.panel, TEXT_42, NUMBER_42);
            await cell.reload();
            const result = await cell.save('after-82-undo');
            expect(result).toMatchObject({ success: false, rejection: { reason: 'baseMismatch', keys: ['3:0'] } });
            expect(tail()).toContain(NUMBER_42);
        });
    });

    describe('retyping after a revert to the saved value (Sol S1)', () => {
        it.each([
            ['after a revert', true],
            ['control: straight after Undo', false],
        ])('refuses Save when another program stores the number as text, %s', async (_name, revert) => {
            const cell = await undo_saved_typing();
            await cell.publish();
            if (revert) {
                await cell.type('42');
                expect(cell.store.get('3:0')).toBeUndefined();
            }
            await cell.type('81');
            expect(cell.store.get('3:0')).toMatchObject({ value: '81', base: '42', baseKind: 'n' });
            await rewrite_a4(cell.panel, NUMBER_42, TEXT_42);
            await cell.reload();
            const result = await cell.save('retype');
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 't' } } },
            });
            expect(tail()).toContain(TEXT_42);
        });
    });

    describe('Redo then Undo of the typing after an acknowledged kind (Sol S2)', () => {
        async function redone_and_undone(): Promise<Session> {
            const cell = await undo_saved_typing((panel) => rewrite_a4(panel, '><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'));
            await cell.publish();
            await acknowledge_text_kind(cell);
            await cell.replay('redo');
            expect(cell.store.get('3:0')).toBeUndefined();
            await cell.replay('undo');
            expect(cell.store.get('3:0')).toMatchObject({
                value: '', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' },
            });
            return cell;
        }

        it('saves the Undo over the unchanged acknowledged text', async () => {
            const cell = await redone_and_undone();
            const result = await cell.save('redo-undo-unchanged');
            expect(result.success).toBe(true);
            expect(tail()).not.toContain('42');
        });

        it('refuses Save when another program stores the number again', async () => {
            const cell = await redone_and_undone();
            await rewrite_a4(cell.panel, TEXT_42, NUMBER_42);
            await cell.reload();
            const result = await cell.save('redo-undo-changed');
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 'n' } } },
            });
            expect(tail()).toContain(NUMBER_42);
        });
    });

    describe('a kind acknowledged after the revert was recorded (stale history)', () => {
        it('restores the latest acknowledged kind, not the one history recorded', async () => {
            // Revert to 42 (recorded while the file side was the number), type
            // 81, then acknowledge another program's text "42". Undo of 81
            // removes the entry; Undo of the revert brings the cleared value
            // back, and must know the acknowledged text kind.
            const cell = await undo_saved_typing();
            await cell.publish();
            await cell.type('42');
            await cell.type('81');
            await rewrite_a4(cell.panel, NUMBER_42, TEXT_42);
            await cell.reload();
            await acknowledge_text_kind(cell);
            await cell.replay('undo');
            expect(cell.store.get('3:0')).toBeUndefined();
            await cell.replay('undo');
            expect(cell.store.get('3:0')).toMatchObject({
                value: '', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' },
            });
            const unchanged = await cell.save('stale-unchanged');
            expect(unchanged.success).toBe(true);
        });
    });
    describe('Undo of a Discard after an acknowledged kind', () => {
        async function discarded_and_undone(): Promise<Session> {
            const cell = await undo_saved_typing((panel) => rewrite_a4(panel, '><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'));
            await cell.publish();
            await acknowledge_text_kind(cell);
            const ended = cell.session;
            await cell.discard();
            // Undo acquires a new session, then restores the discarded entry.
            await cell.replay('undo');
            expect(cell.session).not.toBe(ended);
            expect(cell.store.get('3:0')).toMatchObject({
                value: '', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' },
            });
            return cell;
        }

        it('saves over the unchanged acknowledged text', async () => {
            const cell = await discarded_and_undone();
            const result = await cell.save('discard-undo-unchanged');
            expect(result.success).toBe(true);
            expect(tail()).not.toContain('42');
        });

        it('refuses Save when another program stores the number again', async () => {
            const cell = await discarded_and_undone();
            await rewrite_a4(cell.panel, TEXT_42, NUMBER_42, cell.registry);
            await cell.reload();
            const result = await cell.save('discard-undo-changed');
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 'n' } } },
            });
            expect(tail()).toContain(NUMBER_42);
        });
    });

    describe('a known kind after the rows shift', () => {
        it.each([
            ['another program inserts a row above it', true],
            ['another program changes the sheet without reshaping it', false],
        ])('is not given to the cell now at its row:col when %s', async (_name, shift) => {
            // The revert to the acknowledged text "42" leaves the kind text.
            const cell = await undo_saved_typing((panel) => rewrite_a4(panel, '><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'));
            await acknowledge_text_kind(cell);
            await cell.type('81');
            await cell.type('42');
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
            if (shift) {
                // A new row 4 holds the text "42": the remembered text kind
                // equals the kind of the cell now at 3:0, which is not the
                // cell it was remembered for.
                await rewrite_last_row(cell.panel, (row) => '<row r="4"><c r="A4" t="inlineStr"><is><t>42</t></is></c></row>'
                    + row.replace('<row r="4"', '<row r="5"').replace(/ r="([A-Z]+)4"/g, ' r="$15"'), cell.registry);
                expect(cell.store.known_file_side('3:0')).toEqual({ unknown: true });
            } else {
                // Same shape, but bytes this window did not write: rows may
                // have been reordered, so the kind is not trusted either.
                await rewrite_a4(cell.panel, TEXT_42, NUMBER_42, cell.registry);
                await rewrite_a4(cell.panel, NUMBER_42, TEXT_42, cell.registry);
                expect(cell.store.known_file_side('3:0')).toEqual({ unknown: true });
            }
            await cell.reload();
            // Undo of the revert brings back 81 over the receipt's number 42.
            await cell.replay('undo');
            const result = await cell.save('after-shift');
            if (shift) {
                // The cell at A4 holds text where the receipt recorded a
                // number: that is a change, and Save says so.
                expect(result).toMatchObject({
                    success: false,
                    rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 't' } } },
                });
                const sheet = Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8');
                expect(sheet).toContain('<row r="4"><c r="A4" t="inlineStr"><is><t>42</t></is></c></row>');
            } else {
                // Shown the file side once; acknowledged, Save goes through.
                expect(result).toMatchObject({
                    success: false,
                    rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 't' } } },
                });
                const observed = (result as unknown as { rejection: { observedBases: Record<string, CsvObservedFileBase> } })
                    .rejection.observedBases['3:0'];
                cell.store.observe_file_bases(cell.session, new Map([['3:0', observed]]), { read_by_host: true });
                // Save again: the person's acknowledgement (App's Save does this).
                cell.store.acknowledge_reported_kinds(cell.session);
                await cell.publish();
                expect((await cell.save('after-acknowledging')).success).toBe(true);
            }
        });
    });
    describe('another program reorders rows without changing the sheet\'s shape (r26)', () => {
        /** Another program swaps rows 3 and 4 (A3 and A4 trade places). */
        async function swap_rows_3_and_4(panel: Panel, registry: EditSessionRegistry): Promise<void> {
            const zip = ZipPackage.open(bytes);
            const sheet = Buffer.from(zip.read(SHEET_PART)!).toString('utf8');
            const row = (n: number) => {
                const start = sheet.indexOf(`<row r="${n}"`);
                return sheet.slice(start, sheet.indexOf('</row>', start) + '</row>'.length);
            };
            const renumber = (xml: string, from: number, to: number) => xml
                .replace(`<row r="${from}"`, `<row r="${to}"`)
                .replace(new RegExp(` r="([A-Z]+)${from}"`, 'g'), ` r="$1${to}"`);
            const third = row(3);
            const fourth = row(4);
            const swapped = sheet.replace(third + fourth, renumber(fourth, 4, 3) + renumber(third, 3, 4));
            expect(swapped).not.toBe(sheet);
            zip.replace(SHEET_PART, Buffer.from(swapped, 'utf8'));
            const before = latest_snapshot(panel);
            bytes = zip.write();
            await vscode_mock.__getActiveWatchers()[0].__fireChange();
            await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before.sourceGeneration);
            const after = latest_snapshot(panel);
            expect(after.meta.sheets[0].sourceRowCount).toBe(before.meta.sheets[0].sourceRowCount);
            distrust_known_file_sides_of_reshaped_sheets(
                registry, before.meta.sheets, after.meta.sheets, undefined,
                refresh_may_move_every_sheet(after, applied_basis(before)),
            );
        }

        it('distrusts the pending entry\'s kind, so Save conflicts with the reason line', async () => {
            // The Undo leaves an entry at A4 knowing the receipt's number 42;
            // A3 holds the number 42 too.
            const cell = await undo_saved_typing((panel) =>
                rewrite_sheet(panel, '<c r="A3" t="s"><v>5</v></c>', NUMBER_42.replace('A4', 'A3')));
            expect(cell.store.get('3:0')).toMatchObject({ base: '42', baseKind: 'n' });
            await swap_rows_3_and_4(cell.panel, cell.registry);
            // A4 is the former A3 now: the same text and kind, another cell.
            expect(cell.store.get('3:0')).toMatchObject({ fileKindUnknown: true });
            await cell.reload();
            await cell.publish();
            const result = await cell.save('after-reorder');
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 'n' } } },
            });
            const observed = (result as unknown as { rejection: { observedBases: Record<string, CsvObservedFileBase> } })
                .rejection.observedBases['3:0'];
            // Nothing the notice could name changed: it gives the reason.
            expect(unconfirmed_stored_kind_detail(cell.store.get('3:0')!, observed)).toBe(UNCONFIRMED_STORED_KIND_DETAIL);
        });

        it('control: this window\'s own proven Save keeps the kind, and Undo + Save goes through', async () => {
            const cell = await undo_saved_typing((panel) => rewrite_a4(panel, NUMBER_42, TEXT_42));
            await acknowledge_text_kind(cell);
            await cell.type('81');
            await cell.type('42');
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
            const opened = latest_snapshot(cell.panel);
            const receipt = await save_appended_row(cell.panel, '7', 'proven', cell.session);
            await wait_for_observable(() => latest_snapshot(cell.panel).sourceGeneration !== opened.sourceGeneration);
            cell.saved();
            expect(latest_snapshot(cell.panel).savedRequest).toBe('proven-save-append');
            forget_known_file_sides_of_receipt_rows(cell.registry, opened.meta.sheets, receipt);
            deliver_refresh(cell.registry, opened, own_receipt(opened, receipt, 'proven-save-append'));
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
            await cell.reload();
            await cell.replay('undo');
            expect(cell.store.get('3:0')!.fileKindUnknown).toBeUndefined();
            expect((await cell.save('after-proven-save')).success).toBe(true);
            expect(Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8'))
                .toContain('<c r="A4"><v>81</v></c>');
        });
    });

    describe('an entry still pending when another program moves rows under it (r26)', () => {
        it('takes the sentinel, so Save conflicts instead of writing over the cell now at its row:col', async () => {
            // The Undo leaves an entry at A4 knowing the receipt's number 42.
            const cell = await undo_saved_typing();
            expect(cell.store.get('3:0')).toMatchObject({ base: '42', baseKind: 'n' });
            // Another program inserts a row 4 holding the number 42: the
            // entry's row:col now names that cell, which matches text and kind.
            await rewrite_last_row(cell.panel, (row) => '<row r="4"><c r="A4"><v>42</v></c></row>'
                + row.replace('<row r="4"', '<row r="5"').replace(/ r="([A-Z]+)4"/g, ' r="$15"'), cell.registry);
            expect(cell.store.get('3:0')).toMatchObject({ base: '42', baseKind: 'n', fileKindUnknown: true });
            await cell.reload();
            await cell.publish();
            const result = await cell.save('after-insert-above');
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 'n' } } },
            });
            expect(Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8')).toContain('<c r="A4"><v>42</v></c>');
        });
    });

    describe('a known kind at a row a later receipt reuses (Sol r1 S1)', () => {
        it.each([
            ['every App rule', true, true],
            ['the receipt rule alone', true, false],
            ['the shape rule alone', false, true],
        ])('checks the new receipt\'s kind, with %s', async (_name, receipt, reshape) => {
            // Old A4: acknowledged text "42", then reverted, which remembers it.
            const old = await undo_saved_typing((panel) => rewrite_a4(panel, '><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'));
            await acknowledge_text_kind(old);
            await old.type('42');
            expect(old.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
            // That row is deleted (the file goes back to three rows)...
            const before = latest_snapshot(old.panel);
            bytes = fs.readFileSync(path.join(FIXTURES, 'basic.xlsx'));
            await vscode_mock.__getActiveWatchers()[0].__fireChange();
            await wait_for_observable(() => latest_snapshot(old.panel).sourceGeneration !== before.sourceGeneration);
            if (reshape) {
                distrust_known_file_sides_of_reshaped_sheets(old.registry, before.meta.sheets, latest_snapshot(old.panel).meta.sheets);
            }
            // ...a new row is appended at A4 with the number 42 and saved,
            // another program stores it as text, and the typing is undone.
            const current = await undo_saved_typing(
                (panel) => rewrite_a4(panel, NUMBER_42, TEXT_42),
                { session: old, receipt },
            );
            expect(current.store.get('3:0')).toMatchObject({ value: '', base: '42', baseKind: 'n' });
            expect(current.store.get('3:0')!.observedBase).toBeUndefined();
            expect(tail()).toContain(TEXT_42);
            const result = await current.save('new-row-undo');
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 't' } } },
            });
            expect(tail()).toContain(TEXT_42);
        });
    });
    describe('this window\'s own append Save below a known kind (Sol r2 S1)', () => {
        it('keeps the kind, so Save refuses when another program stores the number again', async () => {
            const cell = await undo_saved_typing((panel) => rewrite_a4(panel, '><v>42</v></c>', ' t="inlineStr"><is><t>42</t></is></c>'));
            await acknowledge_text_kind(cell);
            await cell.type('81');
            await cell.type('42');
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
            // Append a row below A4 and Save it, as App does with the answer
            // and with the host's refresh after it.
            const opened = latest_snapshot(cell.panel);
            const receipt = await save_appended_row(cell.panel, '7', 'below', cell.session);
            await wait_for_observable(() => latest_snapshot(cell.panel).sourceGeneration !== opened.sourceGeneration);
            cell.saved();
            forget_known_file_sides_of_receipt_rows(cell.registry, opened.meta.sheets, receipt);
            expect(deliver_refresh(cell.registry, opened, own_receipt(opened, receipt, 'below-save-append'))).toBeUndefined();
            const refreshed = latest_snapshot(cell.panel);
            // The host's real labels: a reload, of exactly this Save's bytes.
            expect(refreshed.reason).toBe('fileReload');
            expect(refreshed.savedRequest).toBe('below-save-append');
            expect(refreshed.meta.sheets[0].sourceRowCount).toBe(opened.meta.sheets[0].sourceRowCount + 1);
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
            await rewrite_sheet(cell.panel, TEXT_42, NUMBER_42, cell.registry);
            await cell.reload();
            // Undo of the revert brings 81 back over the acknowledged text.
            await cell.replay('undo');
            const result = await cell.save('after-own-append');
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 'n' } } },
            });
            const sheet = Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8');
            expect(sheet).toContain(NUMBER_42);
        });
    });
    describe('another panel\'s Save after this window\'s own (Sol r3 S1)', () => {
        it('is not taken for this window\'s Save, so a displaced kind is forgotten', async () => {
            // A4 acknowledged as text "42", then reverted; A3 also holds text
            // "42" (written before the kind is remembered: any other
            // program's change after it distrusts it).
            const cell = await undo_saved_typing(async (panel) => {
                await rewrite_a4(panel, NUMBER_42, TEXT_42);
                await rewrite_sheet(panel, '<c r="A3" t="s"><v>5</v></c>', TEXT_42.replace('A4', 'A3'));
            });
            await acknowledge_text_kind(cell);
            await cell.type('81');
            await cell.type('42');
            // This window appends a row and saves it: its own refresh.
            const before_own = latest_snapshot(cell.panel);
            const own = await save_appended_row(cell.panel, '7', 'own-save', cell.session);
            await wait_for_observable(() => latest_snapshot(cell.panel).sourceGeneration !== before_own.sourceGeneration);
            cell.saved();
            forget_known_file_sides_of_receipt_rows(cell.registry, before_own.meta.sheets, own);
            const receipt = own_receipt(before_own, own, 'own-save-save-append');
            let held = deliver_refresh(cell.registry, before_own, receipt);
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });

            // Another panel of the file inserts a row below row 2 and saves:
            // one more row, as this window's Save had, but A4 is now A3's cell.
            const sibling = await open_ready();
            const session = await edit_session(sibling, 'sibling');
            const before = sibling.__messages.length;
            const before_sibling = latest_snapshot(cell.panel);
            const sourceGeneration = latest_snapshot(sibling).sourceGeneration;
            await sibling.__receive({
                type: 'requestStructuralInsert', requestId: 'insert', worksheet: people,
                editSessionId: session, sourceGeneration, axis: 'rows',
                anchor: { row: { kind: 'source', sourceRow: 1 } }, side: 'after', count: 1,
            });
            const admitted = reply(sibling, before, 'structuralInsertResult')!;
            expect(admitted?.granted, admitted?.reason).toBe(true);
            await sibling.__receive({ type: 'settleRowAdmission', requestId: 'insert', editSessionId: session, accepted: true });
            const row_id = admitted.rowIds![0];
            const structuralChanges = {
                ...people,
                cells: {},
                appendedRows: [{
                    id: row_id, origin: 'insert', cells: { 0: { value: 'new' } },
                    formatTemplateId: admitted.formatTemplate!.id, createdOrder: 1,
                }],
                formatTemplates: [admitted.formatTemplate!],
                appendBasis: admitted.appendBasis!,
                structuralBasis: admitted.structuralBasis!,
                rowLayout: {
                    runs: [
                        { kind: 'source', start: 1, count: 1 },
                        { kind: 'pending', ids: [row_id] },
                        { kind: 'source', start: 2, count: 3 },
                    ],
                    removedSourceRows: [],
                    discardedPendingRows: [],
                },
                tailRemovals: [],
                conflicts: [],
            };
            const before_publication = sibling.__messages.length;
            await sibling.__receive({
                type: 'pendingChangesChanged', editSessionId: session, sequence: 1, sourceGeneration, changes: structuralChanges,
            });
            await wait_for_observable(() => !!reply(sibling, before_publication, 'pendingChangesAcknowledged'));
            await sibling.__receive({ type: 'snapshotApplied', identity: latest_snapshot(sibling).identity, disposition: 'applied' });
            const result = await save(sibling, session, 'sibling-insert', { structuralChanges });
            expect(result.success, JSON.stringify(result)).toBe(true);
            await wait_for_observable(() => latest_snapshot(cell.panel).sourceGeneration !== before_sibling.sourceGeneration);
            const incoming = latest_snapshot(cell.panel);
            // The host does not call another panel's Save this window's.
            expect(incoming.savedRequest).toBeUndefined();
            expect(incoming.meta.sheets[0].sourceRowCount - before_sibling.meta.sheets[0].sourceRowCount).toBe(1);
            const sheet = Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8');
            expect(sheet).toContain(TEXT_42);
            expect(sheet).toContain(TEXT_42.replace('A4', 'A5'));
            // Nor would an earlier receipt still held explain it.
            expect(own_save_deltas_for_refresh(receipt, incoming).deltas).toBeUndefined();
            held = deliver_refresh(cell.registry, before_sibling, held);
            expect(cell.store.known_file_side('3:0')).toEqual({ unknown: true });

            // Undo of the revert brings 81 back over the receipt's number:
            // the text now at A4 is a change, and Save says so.
            await cell.reload();
            await cell.replay('undo');
            expect(cell.store.get('3:0')).toMatchObject({ fileKindUnknown: true });
            const next_save = await cell.save('after-sibling-insert');
            expect(next_save).toMatchObject({ success: false, rejection: { reason: 'baseMismatch', keys: ['3:0'] } });
        });
    });

    /**
     * Another panel of the file inserts a row below row 2 and deletes the
     * last source row (`last`, a body row), and saves: every row between
     * moves down one, and the row count is unchanged.
     */
    async function sibling_moves_rows_down(cell: Session, last: number) {
        const sibling = await open_ready();
        const session = await edit_session(sibling, 'sibling');
        const before = sibling.__messages.length;
        const before_sibling = latest_snapshot(cell.panel);
        const sourceGeneration = latest_snapshot(sibling).sourceGeneration;
        await sibling.__receive({
            type: 'requestStructuralInsert', requestId: 'insert', worksheet: people,
            editSessionId: session, sourceGeneration, axis: 'rows',
            anchor: { row: { kind: 'source', sourceRow: 1 } }, side: 'after', count: 1,
        });
        const admitted = reply(sibling, before, 'structuralInsertResult')!;
        expect(admitted?.granted, admitted?.reason).toBe(true);
        await sibling.__receive({ type: 'settleRowAdmission', requestId: 'insert', editSessionId: session, accepted: true });
        const row_id = admitted.rowIds![0];
        const structuralChanges = {
            ...people,
            cells: {},
            appendedRows: [{
                id: row_id, origin: 'insert', cells: { 0: { value: 'new' } },
                formatTemplateId: admitted.formatTemplate!.id, createdOrder: 1,
            }],
            formatTemplates: [admitted.formatTemplate!],
            appendBasis: admitted.appendBasis!,
            structuralBasis: admitted.structuralBasis!,
            rowLayout: {
                runs: [
                    { kind: 'source', start: 1, count: 1 },
                    { kind: 'pending', ids: [row_id] },
                    { kind: 'source', start: 2, count: last - 1 },
                ],
                removedSourceRows: [{ start: last, count: 1 }],
                discardedPendingRows: [],
            },
            tailRemovals: [],
            conflicts: [],
        };
        const before_publication = sibling.__messages.length;
        await sibling.__receive({
            type: 'pendingChangesChanged', editSessionId: session, sequence: 1, sourceGeneration, changes: structuralChanges,
        });
        await wait_for_observable(() => !!reply(sibling, before_publication, 'pendingChangesAcknowledged'));
        await sibling.__receive({ type: 'snapshotApplied', identity: latest_snapshot(sibling).identity, disposition: 'applied' });
        const result = await save(sibling, session, 'sibling-insert', { structuralChanges });
        expect(result.success, JSON.stringify(result)).toBe(true);
        await wait_for_observable(() => latest_snapshot(cell.panel).sourceGeneration !== before_sibling.sourceGeneration);
        return { before_sibling, incoming: latest_snapshot(cell.panel) };
    }

    describe('another panel\'s Save that leaves the row count as it was (Sol r26 S1)', () => {
        it('cannot happen while this window holds pending entries: the other panel gets no edit session', async () => {
            const cell = await undo_saved_typing();
            expect(cell.store.size()).toBe(1);
            const sibling = await open_ready();
            const before = sibling.__messages.length;
            await sibling.__receive({ type: 'requestEditSession', requestId: 'sibling-blocked', sheetIndex: 0 });
            expect(reply(sibling, before, 'editSessionResult')?.granted).toBe(false);
        });

        it('distrusts every remembered kind, so Undo + Save conflicts instead of writing over the moved cell', async () => {
            // A4 acknowledged as text "42", then reverted; A3 also holds text
            // "42" (written before the kind is remembered: any other
            // program's change after it distrusts it).
            const cell = await undo_saved_typing(async (panel) => {
                await rewrite_a4(panel, NUMBER_42, TEXT_42);
                await rewrite_sheet(panel, '<c r="A3" t="s"><v>5</v></c>', TEXT_42.replace('A4', 'A3'));
            });
            await acknowledge_text_kind(cell);
            await cell.type('81');
            await cell.type('42');
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
            // This window's own Save is not another panel's.
            const before_own = latest_snapshot(cell.panel);
            const own = await save_appended_row(cell.panel, '7', 'own-save', cell.session);
            await wait_for_observable(() => latest_snapshot(cell.panel).sourceGeneration !== before_own.sourceGeneration);
            cell.saved();
            expect(latest_snapshot(cell.panel).foreignSave).toBeUndefined();
            forget_known_file_sides_of_receipt_rows(cell.registry, before_own.meta.sheets, own);
            deliver_refresh(cell.registry, before_own, own_receipt(before_own, own, 'own-save-save-append'));
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });

            // Another panel inserts a row below row 2 and deletes the last
            // row: A4 is now A3's cell, and the row count is unchanged.
            const { before_sibling, incoming } = await sibling_moves_rows_down(cell, 4);
            expect(incoming.savedRequest).toBeUndefined();
            expect(incoming.foreignSave).toBe(true);
            expect(incoming.meta.sheets[0].sourceRowCount).toBe(before_sibling.meta.sheets[0].sourceRowCount);
            const moved = Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8');
            expect(moved).toContain(TEXT_42);
            expect(moved).toContain(TEXT_42.replace('A4', 'A5'));
            deliver_refresh(cell.registry, before_sibling, undefined);
            expect(cell.store.known_file_side('3:0')).toEqual({ unknown: true });

            await cell.reload();
            await cell.replay('undo');
            expect(cell.store.get('3:0')).toMatchObject({ fileKindUnknown: true });
            await cell.publish();
            const next_save = await cell.save('after-sibling-insert');
            expect(next_save).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 't' } } },
            });
            expect(Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8')).toContain(TEXT_42);
            // Shown the file side, the person goes on: the host's read settles
            // the kind, and the next Save writes what they confirmed.
            const observed = (next_save as unknown as { rejection: { observedBases: Record<string, CsvObservedFileBase> } })
                .rejection.observedBases['3:0'];
            cell.store.observe_file_bases(cell.session, new Map([['3:0', observed]]), { read_by_host: true });
            // Adopting the read records it; only acknowledging settles it.
            expect(cell.store.get('3:0')!.fileKindUnknown).toBe(true);
            await cell.publish();
            expect(await cell.save('unacknowledged')).toMatchObject({ success: false, rejection: { reason: 'baseMismatch' } });
            cell.store.observe_file_bases(cell.session, new Map([['3:0', observed]]), { read_by_host: true });
            cell.store.acknowledge_reported_kinds(cell.session);
            expect(cell.store.get('3:0')!.fileKindUnknown).toBeUndefined();
            await cell.publish();
            expect((await cell.save('after-acknowledging')).success).toBe(true);

            // Applied, the marker is spent: the next delivery does not repeat it.
            await edit_session(cell.panel, 'after-foreign');
            await wait_for_observable(() => latest_snapshot(cell.panel).identity.deliveryId > incoming.identity.deliveryId);
            expect(latest_snapshot(cell.panel).foreignSave).toBeUndefined();
        });

        it('marks another panel\'s ordinary Save too, and this window\'s own never', async () => {
            const panel = await open_ready();
            const sibling = await open_ready();
            const opened = latest_snapshot(panel);
            await save_appended_row(panel, '1', 'mine');
            await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== opened.sourceGeneration);
            expect(latest_snapshot(panel).foreignSave).toBeUndefined();
            await wait_for_observable(() => latest_snapshot(sibling).sourceGeneration !== opened.sourceGeneration);
            expect(latest_snapshot(sibling).foreignSave).toBe(true);
            const before = latest_snapshot(panel);
            await save_appended_row(sibling, '2', 'theirs');
            await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before.sourceGeneration);
            expect(latest_snapshot(panel).savedRequest).toBeUndefined();
            expect(latest_snapshot(panel).foreignSave).toBe(true);
        });
    });

    it('keeps another panel\'s Save marked when a header-row change re-adopts bytes not yet applied', async () => {
        const panel = await open_ready();
        const sibling = await open_ready();
        sibling.__autoAckSnapshots = false;
        const opened = latest_snapshot(sibling);
        await save_appended_row(panel, '1', 'mine');
        await wait_for_observable(() => latest_snapshot(sibling).sourceGeneration !== opened.sourceGeneration);
        const marked = latest_snapshot(sibling);
        expect(marked.foreignSave).toBe(true);
        const basis = latest_snapshot(panel);
        await panel.__receive({
            type: 'setExcelFirstRowHeader',
            sheetIndex: 0,
            sheetName: 'People',
            enabled: false,
            requestId: 'header',
            generation: basis.generation,
            sourceGeneration: basis.sourceGeneration,
        });
        await wait_for_observable(() => latest_snapshot(sibling).reason === 'excelHeader');
        const readopted = latest_snapshot(sibling);
        expect(readopted.identity.deliveryId).toBeGreaterThan(marked.identity.deliveryId);
        expect(readopted.foreignSave).toBe(true);
        await sibling.__receive({ type: 'snapshotApplied', identity: readopted.identity, disposition: 'applied' });
        sibling.__autoAckSnapshots = true;
    });

    describe('a header-row snapshot that replaces another program\'s unapplied reload (r26 L2)', () => {
        it.each([
            // name, another program's A4 (undefined: none), Save goes through
            ['A4 re-stored as the text "43"', '43', false],
            ['A4 re-stored as the text "42"', '42', false],
            ['control: no other change, only the header row', undefined, true],
        ] as const)('%s', async (_case, file_value, save_succeeds) => {
            const viewer = await open_ready();
            const before_own = latest_snapshot(viewer);
            const receipt = await save_appended_row(viewer, '42', 'review-l2');
            await wait_for_observable(() => latest_snapshot(viewer).sourceGeneration !== before_own.sourceGeneration);
            expect(receipt.appendedRows[0].sourceRow).toBe(3);
            expect(tail()).toContain(NUMBER_42);

            const header_panel = await open_ready();
            const applied = latest_snapshot(viewer);
            let session = 'prior-session';
            const registry = create_edit_session_registry(() => session);
            panels.set(registry, viewer);
            const store = registry.for_sheet(0);
            store.install({ session_id: session }, { '3:0': { value: '81', base: '42', baseKind: 'n' } });
            store.remove(session, '3:0');
            expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 'n' });

            viewer.__autoAckSnapshots = false;
            const external_xml = file_value === undefined ? undefined : TEXT_42.replace('>42<', `>${file_value}<`);
            if (external_xml !== undefined) {
                await rewrite_a4(viewer, NUMBER_42, external_xml);
                expect(latest_snapshot(viewer).reason).toBe('fileReload');
            }
            const pending = latest_snapshot(viewer);
            const basis = latest_snapshot(header_panel);
            await header_panel.__receive({
                type: 'setExcelFirstRowHeader',
                sheetIndex: 0,
                sheetName: 'People',
                enabled: false,
                requestId: 'review-l2-header',
                generation: basis.generation,
                sourceGeneration: basis.sourceGeneration,
            });
            await wait_for_observable(() => latest_snapshot(viewer).reason === 'excelHeader');
            const delivered = latest_snapshot(viewer);
            expect(delivered.identity.deliveryId).toBeGreaterThan(pending.identity.deliveryId);
            expect(delivered.foreignSave).toBeUndefined();
            expect(delivered.meta.sheets[0].sourceRowCount).toBe(applied.meta.sheets[0].sourceRowCount);
            // The reload's bytes ride on the header snapshot, under its label.
            expect(delivered.identity.sourceBasis.physicalRevision !== applied.identity.sourceBasis.physicalRevision)
                .toBe(external_xml !== undefined);
            deliver_refresh(registry, applied, undefined);
            expect(store.known_file_side('3:0')).toEqual(external_xml === undefined
                ? { value: '42', kind: 'n' }
                : { unknown: true });
            await viewer.__receive({ type: 'snapshotApplied', identity: delivered.identity, disposition: 'applied' });
            viewer.__autoAckSnapshots = true;
            session = await edit_session(viewer, 'review-l2-edit');
            store.adopt_session(session);

            const shown = file_value ?? '42';
            let hook: ReturnType<typeof use_editing> | undefined;
            function Harness() {
                hook = use_editing(() => shown, delivered.sourceGeneration, session, store, {
                    syntax: 'markdown',
                    get_cell: () => ({ raw: shown, formatted: shown, rawType: 'string', bold: false, italic: false }),
                    next_value_edit_order: () => 2,
                });
                return null;
            }
            const root = createRoot(document.createElement('div'));
            onTestFinished(() => act(() => root.unmount()));
            await act(async () => root.render(React.createElement(Harness)));
            await act(async () => hook!.commit_edit(3, 0, '81'));
            expect(store.get('3:0')).toMatchObject({ value: '81', base: shown });
            expect(store.get('3:0')?.fileKindUnknown).toBe(external_xml === undefined ? undefined : true);
            const payload = collect_save_payload(store.snapshot());
            if (payload.status !== 'ready') throw new Error('Save blocked');
            const result = await save(viewer, session, 'review-l2-final', {
                edits: payload.edits,
                dirtyEdits: payload.dirtyEdits,
            });
            if (save_succeeds) {
                expect(result.success, JSON.stringify(result)).toBe(true);
                expect(tail()).toContain('<c r="A4"><v>81</v></c>');
            } else {
                expect(result).toMatchObject({ success: false, rejection: {
                    reason: 'baseMismatch',
                    observedBases: { '3:0': { value: shown, kind: 't' } },
                } });
                expect(tail()).toContain(external_xml);
            }
        });
    });

    describe('past the workbook\'s memory of kinds (r26 overflow)', () => {
        /**
         * Kinds remembered on A4's sheet after A4's, past the workbook's
         * limit. Forgetting the oldest would drop A4's.
         */
        const fill = (cell: Session) => {
            for (let row = 0; row < KNOWN_FILE_SIDE_LIMIT; row += 1) {
                cell.store.commit(cell.session, `${1000 + row}:5`, { value: 'x', base: '1', baseKind: 'n' });
                cell.store.remove(cell.session, `${1000 + row}:5`);
            }
        };

        it.each([
            ['Undo of the revert', 'undo'],
            ['a retype of the cell', 'retype'],
        ])('ends %s in a conflict once the file stores the number again', async (_name, path) => {
            const cell = await undo_saved_typing((panel) => rewrite_a4(panel, NUMBER_42, TEXT_42));
            await acknowledge_text_kind(cell);
            await cell.type('81');
            await cell.type('42');
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
            fill(cell);
            // Nothing forgotten silently: the sheet reads every free cell as unknown.
            expect(cell.store.in_unknown_kind_mode()).toBe(true);
            expect(cell.store.known_file_side('3:0')).toEqual({ unknown: true });
            // Another program stores the receipt's number again: history's
            // kind would now pass, and text alone would too.
            await rewrite_sheet(cell.panel, TEXT_42, NUMBER_42, cell.registry);
            await cell.reload();
            if (path === 'undo') await cell.replay('undo');
            else {
                await cell.type('82');
                await cell.type('81');
                // Undo and Redo over an entry that carries it commit and keep it.
                await cell.replay('undo');
                expect(cell.store.get('3:0')).toMatchObject({ value: '82', fileKindUnknown: true });
                await cell.replay('redo');
            }
            expect(cell.store.get('3:0')).toMatchObject({ value: '81', fileKindUnknown: true });
            await cell.publish();
            const result = await cell.save(`overflow-${path}`);
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 'n' } } },
            });
            expect(tail()).toContain(NUMBER_42);
        });
    });

    describe('this window\'s Save claim, spent by the delivery the renderer applies (Sol r26 S2)', () => {
        it('is not repeated on a later delivery once the renderer applied it', async () => {
            const panel = await open_ready();
            const opened = latest_snapshot(panel);
            await save_appended_row(panel, '42', 'repeat');
            await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== opened.sourceGeneration);
            const first = latest_snapshot(panel);
            expect(first.savedRequest).toBe('repeat-save-append');
            await panel.__receive({ type: 'snapshotApplied', identity: first.identity, disposition: 'applied' });
            // A grant re-delivers the same adoption.
            await edit_session(panel, 'echo');
            await wait_for_observable(() => latest_snapshot(panel).identity.deliveryId > first.identity.deliveryId);
            const second = latest_snapshot(panel);
            expect(second.sourceGeneration).toBe(first.sourceGeneration);
            expect(second.savedRequest).toBeUndefined();
        });

        it('reaches the renderer after its Save\'s receipt: the host posts the result first', async () => {
            const panel = await open_ready();
            const opened = latest_snapshot(panel);
            await save_appended_row(panel, '42', 'order');
            await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== opened.sourceGeneration);
            const result_index = panel.__messages.findIndex((message) => typed(message) === 'saveResult'
                && (message as { receipt?: unknown }).receipt !== undefined);
            const claim_index = panel.__messages.findIndex((message) => typed(message) === 'workbookSnapshot'
                && (message as { snapshot: { savedRequest?: string } }).snapshot.savedRequest === 'order-save-append');
            expect(result_index).toBeGreaterThanOrEqual(0);
            expect(claim_index).toBeGreaterThan(result_index);
        });

        it('is carried by the recovery of a delivery the renderer refused as stale, so the kind is kept', async () => {
            const cell = await undo_saved_typing((panel) => rewrite_a4(panel, NUMBER_42, TEXT_42));
            await acknowledge_text_kind(cell);
            await cell.type('81');
            await cell.type('42');
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });

            cell.panel.__autoAckSnapshots = false;
            const opened = latest_snapshot(cell.panel);
            const receipt = await save_appended_row(cell.panel, '7', 'recovery', cell.session);
            await wait_for_observable(() => latest_snapshot(cell.panel).sourceGeneration !== opened.sourceGeneration);
            const first = latest_snapshot(cell.panel);
            expect(first.savedRequest).toBe('recovery-save-append');
            await cell.panel.__receive({ type: 'snapshotApplied', identity: first.identity, disposition: 'stale' });
            await wait_for_observable(() => latest_snapshot(cell.panel).sourceGeneration !== first.sourceGeneration);
            const recovery = latest_snapshot(cell.panel);
            expect(recovery.reason).toBe('recovery');
            expect(recovery.savedRequest).toBe('recovery-save-append');
            expect(recovery.meta.sheets[0].sourceRowCount).toBe(opened.meta.sheets[0].sourceRowCount + 1);
            await cell.panel.__receive({ type: 'snapshotApplied', identity: recovery.identity, disposition: 'applied' });
            cell.panel.__autoAckSnapshots = true;

            cell.saved();
            forget_known_file_sides_of_receipt_rows(cell.registry, opened.meta.sheets, receipt);
            deliver_refresh(cell.registry, opened, own_receipt(opened, receipt, 'recovery-save-append'));
            expect(cell.store.known_file_side('3:0')).toEqual({ value: '42', kind: 't' });
            await rewrite_sheet(cell.panel, TEXT_42, NUMBER_42, cell.registry);
            await cell.reload();
            await cell.replay('undo');
            const result = await cell.save('after-recovery');
            expect(result).toMatchObject({
                success: false,
                rejection: { reason: 'baseMismatch', keys: ['3:0'], observedBases: { '3:0': { value: '42', kind: 'n' } } },
            });
            const saved = Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8');
            expect(saved).toContain(NUMBER_42);
        });
    });
});
