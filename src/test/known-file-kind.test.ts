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
    worksheet_identity_key,
    type CsvDirtyEntry,
    type CsvObservedFileBase,
    type HostMessage,
} from '../types';
import { ZipPackage } from '../zip-package';
import * as vscode_mock from './mocks/vscode';
import { fake_viewer_host } from './mocks/host-ports';
import { use_editing } from '../webview/use-editing';
import { create_edit_session_store, type EditSessionStore } from '../webview/edit-session-store';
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
    return (message as { snapshot: { identity: unknown; sourceGeneration: number } }).snapshot;
}

describe('a cell\'s known stored kind across a removed entry', () => {
    let file_path: string;
    let case_index = 0;
    let bytes: Uint8Array;

    beforeEach(() => {
        vscode_mock.__reset();
        file_path = `/tmp/known-file-kind-${process.pid}-${++case_index}.xlsx`;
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
            with_in_memory_authority_transactions(versioned_state_store({}).store),
            profile_for(file_path),
            fake_viewer_host,
        );
        panel.onDidDispose(() => controller.dispose());
        onTestFinished(() => panel.dispose());
        await panel.__receive({ type: 'ready' });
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
    async function save_appended_row(panel: Panel, value: string) {
        const session = await edit_session(panel, 'append-edit');
        const before = panel.__messages.length;
        await panel.__receive({
            type: 'requestAppendRows',
            requestId: 'append',
            editSessionId: session,
            worksheet: people,
            sourceGeneration: latest_snapshot(panel).sourceGeneration,
            count: 1,
        });
        const admission = reply(panel, before, 'appendRowsResult')!;
        expect(admission.granted, admission.reason).toBe(true);
        await panel.__receive({ type: 'settleRowAdmission', requestId: 'append', editSessionId: session, accepted: true });
        const result = await save(panel, session, 'save-append', {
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
        return result.receipt!.appendedRows[0];
    }

    /** Another program re-saves A4: `from` becomes `to`. */
    async function rewrite_a4(panel: Panel, from: string, to: string): Promise<void> {
        const zip = ZipPackage.open(bytes);
        const sheet = Buffer.from(zip.read(SHEET_PART)!).toString('utf8');
        const row = sheet.slice(sheet.lastIndexOf('<row '));
        expect(row).toContain(from);
        zip.replace(SHEET_PART, Buffer.from(sheet.slice(0, sheet.lastIndexOf('<row ')) + row.replace(from, to), 'utf8'));
        const before = latest_snapshot(panel).sourceGeneration;
        bytes = zip.write();
        await vscode_mock.__getActiveWatchers()[0].__fireChange();
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== before);
    }

    function tail(): string {
        const sheet = Buffer.from(ZipPackage.open(bytes).read(SHEET_PART)!).toString('utf8');
        return sheet.slice(sheet.lastIndexOf('<row '), sheet.indexOf('</sheetData>'));
    }

    interface Session {
        readonly panel: Panel;
        readonly session: string;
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
    }

    /**
     * Append a row with 42 in A4, Save, let `before_undo` change the file, then
     * Undo the typing through the replay coordinator. The store then holds the
     * Undo's entry, which knows the receipt's numeric kind.
     */
    async function undo_saved_typing(before_undo?: (panel: Panel) => Promise<void>): Promise<Session> {
        const panel = await open_ready();
        const opened = latest_snapshot(panel).sourceGeneration;
        const assignment = await save_appended_row(panel, '42');
        await wait_for_observable(() => latest_snapshot(panel).sourceGeneration !== opened);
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

        const session = await edit_session(panel, 'undo-typing');
        const store = create_edit_session_store({ session_id: session });
        let ids = 0;
        const routes: Promise<void>[] = [];
        const coordinator: HistoryReplayCoordinator = create_history_replay_coordinator({
            history: () => history.snapshot(),
            ensure_session: async () => true,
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
            session,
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
});
