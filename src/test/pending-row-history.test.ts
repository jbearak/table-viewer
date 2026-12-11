import { describe, expect, it } from 'vitest';
import {
    own_pending_structural_changes,
    type PendingAppendedRow,
    type PendingStructuralChanges,
    type PendingTailRemoval,
} from '../pending-changes';
import {
    delete_columns,
    delete_rows,
    insert_columns,
    insert_rows,
    move_columns,
    move_rows,
    type StructureResult,
    type WorksheetStructureContext,
} from '../webview/pending-row-store';
import type { WorksheetTarget } from '../types';
import {
    absent_overlay,
    build_cell_history_delta,
    history_value,
    value_only_overlay,
} from '../webview/history-cell-state-model';
import {
    plan_pending_row_history_replay,
    tail_removals_after_cancellation,
} from '../webview/pending-row-history';
import {
    empty_history_stack,
    commit_history_move,
    peek_history,
    record_history_action,
    rekey_committed_tail_removal_history,
    rekey_saved_appended_row_history,
    retained_saved_append_authorities,
    retained_pending_row_authorities,
    measure_history_action,
    type HistoryAction,
    type HistoryChange,
    type HistoryStackState,
} from '../webview/history-stack-model';
import { plan_history_replay } from '../webview/history-replay-model';

const worksheet: WorksheetTarget = {
    sheetIndex: 0,
    sheetName: 'Data',
    worksheetId: 'rId1',
};
const template = { id: 'plain', format: { kind: 'none' as const } };

function row(id: string, createdOrder: number, value = ''): PendingAppendedRow {
    return {
        id,
        cells: value === '' ? {} : { 0: { value, valueEditOrder: createdOrder } },
        formatTemplateId: template.id,
        createdOrder,
    };
}

function state(
    rows: readonly PendingAppendedRow[],
    removals: readonly PendingTailRemoval[] = [],
): PendingStructuralChanges {
    return {
        formatTemplates: rows.length === 0 ? [] : [template],
        appendedRows: rows,
        tailRemovals: removals,
        conflicts: [],
    };
}

function row_change(
    pendingRowId: string,
    before: PendingAppendedRow | null,
    after: PendingAppendedRow | null,
    beforeIndex: number | null,
    afterIndex: number | null,
): HistoryChange {
    return {
        kind: 'rowAppend',
        delta: {
            worksheet,
            pendingRowId,
            before,
            after,
            beforeIndex,
            afterIndex,
            formatTemplates: [template],
        },
    };
}

function replay(
    action: HistoryAction,
    direction: 'undo' | 'redo',
    current: PendingStructuralChanges,
): PendingStructuralChanges {
    const result = plan_pending_row_history_replay(action, direction, () => current);
    if (result.kind !== 'plan') throw new Error(`Expected a plan, got ${result.kind}`);
    expect(result.plans).toHaveLength(1);
    return result.plans[0].next;
}

function pending_rows_of(changes: PendingStructuralChanges): readonly PendingAppendedRow[] {
    return changes.appendedRows ?? [];
}

function record_actions(actions: readonly HistoryAction[]): HistoryStackState {
    return actions.reduce((current, action) => {
        const outcome = record_history_action(current, action);
        if (outcome.kind !== 'recorded') throw new Error('Fixture action was not recorded');
        return outcome.state;
    }, empty_history_stack());
}

describe('pending-row history planning', () => {
    it('cascades cancellation through a selected later tail removal', () => {
        const removals: PendingTailRemoval[] = [8, 9, 10].map((sourceRow) => ({
            appendHistoryId: `saved-${sourceRow}`,
            sourceRow,
            savedFingerprint: `fingerprint-${sourceRow}`,
            savedRow: { cells: {}, format: template.format },
        }));
        expect(tail_removals_after_cancellation(removals, new Set(['saved-9'])))
            .toEqual([removals[2]]);
        expect(tail_removals_after_cancellation(removals, new Set(['saved-8'])))
            .toEqual([removals[1], removals[2]]);
    });
    it('undoes and redoes a multi-row append in stable index order', () => {
        const a = row('a', 1);
        const b = row('b', 2);
        const action: HistoryAction = {
            label: 'Paste 2 cells',
            changes: [
                row_change('a', null, a, null, 0),
                row_change('b', null, b, null, 1),
            ],
        };
        const undone = replay(action, 'undo', state([a, b]));
        expect(undone.appendedRows).toEqual([]);
        expect(undone.formatTemplates).toEqual([]);
        expect(replay(action, 'redo', undone).appendedRows).toEqual([a, b]);
    });

    it('restores the append basis with a structural redo', () => {
        const a = row('a', 1);
        const basis = {
            sourceRowCount: 3,
            provisionalStartRow: 3,
            provisionalRowCount: 1,
            columnCount: 2,
            schemaFingerprint: 'schema-v1',
        };
        const after = { ...state([a]), appendBasis: basis };
        const action: HistoryAction = {
            label: 'Append row',
            changes: [
                row_change('a', null, a, null, 0),
                {
                    kind: 'pendingRows',
                    delta: {
                        worksheet,
                        before: { ...after, appendBasis: undefined },
                        after,
                    },
                },
            ],
        };

        const undone = replay(action, 'undo', after);
        expect(undone.appendedRows).toEqual([]);
        expect(undone.appendBasis).toBeUndefined();
        const redone = replay(action, 'redo', undone);
        expect(redone.appendedRows).toEqual([a]);
        expect(redone.appendBasis).toEqual(basis);
    });

    it('undoes two appended rows one after the other though the host advanced the basis under the first', () => {
        // The append basis counts every row the host ever admitted, so undoing
        // the second row leaves the count where it was. The first row's entry
        // recorded a count of 1; the store now holds 2.
        const a = row('a', 1);
        const b = row('b', 2);
        const basis = (provisionalRowCount: number) => ({
            sourceRowCount: 3,
            provisionalStartRow: 3,
            provisionalRowCount,
            columnCount: 2,
            schemaFingerprint: 'schema-v1',
        });
        const one = { ...state([a]), appendBasis: basis(1) };
        const two = { ...state([a, b]), appendBasis: basis(2) };
        const first: HistoryAction = {
            label: 'Append row',
            changes: [
                row_change('a', null, a, null, 0),
                // The basis arm: the same rows, before and after the host's admission.
                { kind: 'pendingRows', delta: { worksheet, before: { ...one, appendBasis: undefined }, after: one } },
            ],
        };
        const second: HistoryAction = {
            label: 'Append row',
            changes: [
                row_change('b', null, b, null, 1),
                { kind: 'pendingRows', delta: { worksheet, before: { ...two, appendBasis: basis(1) }, after: two } },
            ],
        };

        const second_undone = replay(second, 'undo', two);
        expect(second_undone.appendedRows).toEqual([a]);
        // What the host holds after that undo: one row, the count still 2.
        const host_filled = { ...second_undone, appendBasis: basis(2) };
        const first_undone = replay(first, 'undo', host_filled);
        expect(first_undone.appendedRows).toEqual([]);
        expect(first_undone.appendBasis).toBeUndefined();

        // And back, again over a basis that is not the recorded one.
        const first_redone = replay(first, 'redo', first_undone);
        expect(replay(second, 'redo', { ...first_redone, appendBasis: basis(7) }).appendedRows)
            .toEqual([a, b]);
        // A row that differs is still a conflict.
        expect(plan_pending_row_history_replay(first, 'undo', () => ({
            ...host_filled,
            appendedRows: [{ ...a, cells: { 0: { value: 'typed', valueEditOrder: 9 } } }],
        }))).toEqual({ kind: 'refused', reason: 'conflict' });
    });

    it('restores rows removed together with their contents and positions', () => {
        const a = row('a', 1);
        const b = row('b', 2, 'B');
        const c = row('c', 3, 'C');
        const action: HistoryAction = {
            label: 'Remove pending rows',
            // Application order removes the high index first.
            changes: [
                row_change('c', c, null, 2, null),
                row_change('b', b, null, 1, null),
            ],
        };
        const restored = replay(action, 'undo', state([a]));
        expect(restored.appendedRows).toEqual([a, b, c]);
        expect(replay(action, 'redo', restored).appendedRows).toEqual([a]);
    });

    it('refuses without a partial plan when a pending row changed', () => {
        const recorded = row('a', 1, 'old');
        const current = row('a', 1, 'new');
        const result = plan_pending_row_history_replay({
            label: 'Edit cell',
            changes: [row_change('a', row('a', 1), recorded, 0, 0)],
        }, 'undo', () => state([current]));
        expect(result).toEqual({ kind: 'refused', reason: 'conflict' });
    });

    it('turns an invalid desired structural row into a replay conflict', () => {
        const invalid = {
            ...row('a', 1),
            formatTemplateId: '',
        } as PendingAppendedRow;
        const result = plan_pending_row_history_replay({
            label: 'Invalid row',
            changes: [row_change('a', null, invalid, null, 0)],
        }, 'redo', () => state([]));

        expect(result).toEqual({ kind: 'refused', reason: 'conflict' });
    });

    it('replays cancellation of a saved tail removal', () => {
        const removal: PendingTailRemoval = {
            appendHistoryId: 'history-a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: {}, format: { kind: 'none' } },
        };
        const action: HistoryAction = {
            label: 'Cancel row removal',
            changes: [{
                kind: 'tailRemoval',
                delta: {
                    worksheet,
                    appendHistoryId: removal.appendHistoryId,
                    before: removal,
                    after: null,
                    beforeIndex: 0,
                    afterIndex: null,
                },
            }],
        };
        const undone = replay(action, 'undo', state([]));
        expect(undone.tailRemovals).toEqual([removal]);
        expect(replay(action, 'redo', undone).tailRemovals).toEqual([]);
    });

    it('plans the structural arm of a mixed gesture for coordinated replay', () => {
        const a = row('a', 1);
        const result = plan_pending_row_history_replay({
            label: 'Mixed',
            changes: [
                row_change('a', null, a, null, 0),
                { kind: 'highlight', delta: {
                    worksheet,
                    sourceRow: 0,
                    sourceColumn: 0,
                    before: null,
                    after: 'yellow',
                } },
            ],
        }, 'undo', () => state([a]));
        expect(result.kind).toBe('plan');
        if (result.kind === 'plan') {
            expect(result.plans[0].next.appendedRows).toEqual([]);
        }
    });

    it('rekeys an append and later row edit across a successful save', () => {
        const blank = row('a', 1);
        const filled = row('a', 1, 'saved');
        const history = record_actions([
            {
                label: 'Append row',
                changes: [row_change('a', null, blank, null, 0)],
            },
            {
                label: 'Edit cell',
                changes: [row_change('a', blank, filled, 0, 0)],
            },
        ]);
        const rekeyed = rekey_saved_appended_row_history(history, [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: filled.cells, format: template.format },
        }]);

        expect(rekeyed.undoStack.map((entry) => entry.action.label))
            .toEqual(['Append row', 'Edit cell']);
        expect(rekeyed.undoStack[1].action.changes).toHaveLength(1);
        expect(rekeyed.undoStack[1].action.changes[0]).toMatchObject({
            kind: 'cell',
            delta: {
                sourceRow: 8,
                sourceColumn: 0,
                beforeOverlay: { kind: 'present' },
                afterOverlay: { kind: 'absent' },
            },
        });
        expect(rekeyed.undoStack[0].action.changes[0]).toMatchObject({
            kind: 'tailRemoval',
            delta: {
                before: { sourceRow: 8, savedFingerprint: 'fingerprint' },
                after: null,
            },
        });
    });

    describe('a formula typed into an added row, then overwritten, saved with a cut or rename', () => {
        // The save rewrote formulas that read the cut source (or the renamed
        // column), but the added row's recorded formula is text from before it.
        const blank = row('a', 1);
        const formula: PendingAppendedRow = { ...blank, cells: { 0: { value: '=Rates!B2*2', valueEditOrder: 2 } } };
        const overwritten: PendingAppendedRow = { ...blank, cells: { 0: { value: '99', valueEditOrder: 3 } } };
        const recorded = () => record_actions([
            { label: 'Append row', changes: [row_change('a', null, blank, null, 0)] },
            { label: 'Edit cell', changes: [row_change('a', blank, formula, 0, 0)] },
            { label: 'Edit cell', changes: [row_change('a', formula, overwritten, 0, 0)] },
        ]);
        const saved = (rewroteFormulas: boolean) => [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 2,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: overwritten.cells, format: template.format },
            ...(rewroteFormulas ? { rewroteFormulas: true as const } : {}),
        }];

        it('refuses to undo back to the formula, and everything before it', () => {
            const history = rekey_saved_appended_row_history(recorded(), saved(true));
            expect(history.undoStack).toEqual([]);
            expect(peek_history(history, 'undo')).toMatchObject({
                kind: 'blocked',
                barrier: { reason: 'formula-rewrite-save' },
            });
        });

        it('still undoes back to a formula the save\'s rewrite leaves alone', () => {
            const history = rekey_saved_appended_row_history(recorded(), [{
                ...saved(true)[0],
                rewriteFormula: (text: string) => text,
            }]);
            expect(history.undoStack).toHaveLength(3);
            expect(history.barrier).toBeUndefined();
        });

        it('refuses a formula the save\'s rewrite cannot place', () => {
            const history = rekey_saved_appended_row_history(recorded(), [{
                ...saved(true)[0],
                rewriteFormula: () => undefined,
            }]);
            expect(history.undoStack).toEqual([]);
        });

        it('still undoes back to the formula when the save rewrote none', () => {
            const history = rekey_saved_appended_row_history(recorded(), saved(false));
            const top = history.undoStack.at(-1);
            expect(history.undoStack).toHaveLength(3);
            expect(plan_history_replay(top!.action, 'undo', () => ({
                overlay: absent_overlay(),
                persisted: history_value('99'),
            }))).toMatchObject({
                kind: 'plan',
                writes: [{ entry: expect.objectContaining({ value: '=Rates!B2*2', base: '99' }) }],
            });
        });

        it('drops a redo that would type the formula again', () => {
            const six: PendingAppendedRow = { ...blank, cells: { 0: { value: '6', valueEditOrder: 2 } } };
            const typed = record_actions([
                { label: 'Append row', changes: [row_change('a', null, blank, null, 0)] },
                { label: 'Edit cell', changes: [row_change('a', blank, six, 0, 0)] },
                { label: 'Type formula', changes: [row_change('a', six, formula, 0, 0)] },
            ]);
            const undone = commit_history_move(typed, 'undo', typed.undoStack.at(-1)!);
            if (undone.kind !== 'moved') throw new Error('not moved');
            // The undo left the row showing 6, and that is what was saved.
            const history = rekey_saved_appended_row_history(undone.state, [{
                ...saved(true)[0],
                savedRow: { cells: six.cells, format: template.format },
            }]);
            expect(history.redoStack).toEqual([]);
            // What the undo stack holds restores no formula, and stays.
            expect(history.undoStack.map((entry) => entry.action.label)).toEqual(['Append row', 'Edit cell']);
            expect(history.barrier).toBeUndefined();
        });

        it('keeps an overwrite of the formula that brings back only plain text', () => {
            // Undoing the formula's own typing brings back the empty cell.
            const history = rekey_saved_appended_row_history(record_actions([
                { label: 'Append row', changes: [row_change('a', null, blank, null, 0)] },
                { label: 'Type formula', changes: [row_change('a', blank, formula, 0, 0)] },
            ]), [{ ...saved(true)[0], savedRow: { cells: formula.cells, format: template.format } }]);
            expect(history.undoStack.map((entry) => entry.action.label)).toEqual(['Append row', 'Type formula']);
        });
    });

    it('rekeys cut provenance through save, undo, save, redo, and save', () => {
        const appended = row('pending-a', 1, 'cut me');
        const destination = build_cell_history_delta({
            worksheet,
            sourceRow: 2,
            sourceColumn: 0,
            before: absent_overlay(),
            after: value_only_overlay(
                history_value('cut me'),
                history_value(''),
                false,
                undefined,
                undefined,
                true,
                {
                    row: 8,
                    col: 0,
                    order: 3,
                    rowIdentity: { kind: 'pending', pendingRowId: 'pending-a' },
                    previous: [{
                        sourceRow: 8,
                        sourceCol: 1,
                        destinationRow: 2,
                        destinationCol: 0,
                        order: 2,
                        sourceRowIdentity: {
                            kind: 'pending',
                            pendingRowId: 'pending-a',
                        },
                        destinationRowIdentity: {
                            kind: 'pending',
                            pendingRowId: 'pending-a',
                        },
                    }],
                },
            ),
            persistedValue: history_value(''),
            persistedHyperlink: null,
        });
        if (destination === undefined) throw new Error('Expected destination history');
        let history = record_actions([{
            label: 'Append row',
            changes: [row_change('pending-a', null, appended, null, 0)],
        }, {
            label: 'Cut cell',
            changes: [{ kind: 'cell', delta: destination }],
        }]);
        const saved = [{
            worksheet,
            pendingRowId: 'pending-a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: appended.cells, format: template.format },
        }];
        history = rekey_saved_appended_row_history(history, saved);
        const assert_rekeyed = (state: HistoryStackState) => {
            const actions = [...state.undoStack, ...state.redoStack]
                .filter((entry) => entry.action.label === 'Cut cell');
            expect(actions).toHaveLength(1);
            const change = actions[0].action.changes[0];
            if (change.kind !== 'cell') throw new Error('Expected cell history');
            const overlay = change.delta.afterOverlay;
            if (overlay.kind !== 'present' || overlay.value.kind !== 'present') {
                throw new Error('Expected moved destination overlay');
            }
            expect(overlay.value.movedFrom).toMatchObject({
                row: 8,
                rowIdentity: { kind: 'source', sourceRow: 8 },
                previous: [{
                    sourceRow: 8,
                    destinationRow: 8,
                    sourceRowIdentity: { kind: 'source', sourceRow: 8 },
                    destinationRowIdentity: { kind: 'source', sourceRow: 8 },
                }],
            });
        };
        assert_rekeyed(history);

        const undo = peek_history(history, 'undo');
        if (undo.kind !== 'available') throw new Error('Expected cut undo');
        const undone = commit_history_move(history, 'undo', undo.entry);
        if (undone.kind !== 'moved') throw new Error('Expected cut undo move');
        history = rekey_saved_appended_row_history(undone.state, saved);
        assert_rekeyed(history);

        const redo = peek_history(history, 'redo');
        if (redo.kind !== 'available') throw new Error('Expected cut redo');
        const redone = commit_history_move(history, 'redo', redo.entry);
        if (redone.kind !== 'moved') throw new Error('Expected cut redo move');
        history = rekey_saved_appended_row_history(redone.state, saved);
        assert_rekeyed(history);
    });

    it('refuses to undo a saved cut into an appended row', () => {
        // Undo would put the value back without reversing the move, so a
        // formula Save retargeted onto the appended row would keep reading it.
        const blank = row('a', 1);
        const movedFrom = {
            row: 1,
            col: 0,
            order: 2,
            rowIdentity: { kind: 'source' as const, sourceRow: 1 },
        };
        const filled: PendingAppendedRow = {
            ...blank,
            cells: { 0: { value: '10', valueEditOrder: 2, movedFrom } },
        };
        const history = rekey_saved_appended_row_history(record_actions([
            { label: 'Append row', changes: [row_change('a', null, blank, null, 0)] },
            { label: 'Move cell', changes: [row_change('a', blank, filled, 0, 0)] },
        ]), [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 2,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: filled.cells, format: template.format },
        }]);
        const cut = history.undoStack.at(-1);
        expect(cut?.action.label).toBe('Move cell');
        const result = plan_history_replay(cut!.action, 'undo', () => ({
            overlay: absent_overlay(),
            persisted: history_value('10'),
        }));
        expect(result).toMatchObject({
            kind: 'refused',
            reason: 'conflict',
            sourceRow: 2,
            sourceColumn: 0,
        });
    });

    it('keeps a saved cut only in the gesture that made it', () => {
        const blank = row('a', 1);
        const movedFrom = {
            row: 1,
            col: 0,
            order: 2,
            rowIdentity: { kind: 'source' as const, sourceRow: 1 },
        };
        const cut: PendingAppendedRow = {
            ...blank,
            cells: { 0: { value: '10', valueEditOrder: 2, movedFrom } },
        };
        const typed: PendingAppendedRow = {
            ...cut,
            cells: { ...cut.cells, 1: { value: 'note', valueEditOrder: 3 } },
        };
        const recorded = record_actions([
            { label: 'Append row', changes: [row_change('a', null, blank, null, 0)] },
            { label: 'Move cell', changes: [row_change('a', blank, cut, 0, 0)] },
            { label: 'Edit cell', changes: [row_change('a', cut, typed, 0, 0)] },
        ]);
        const saved = (savedRow: PendingAppendedRow) => [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 2,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: savedRow.cells, format: template.format },
        }];
        const read = () => ({ overlay: absent_overlay(), persisted: history_value('') });
        const columns = (entry: { action: HistoryAction } | undefined) =>
            entry?.action.changes.map((change) =>
                change.kind === 'cell' ? change.delta.sourceColumn : change.kind);

        // Typed, then saved: undoing the typing is still allowed.
        const typed_saved = rekey_saved_appended_row_history(recorded, saved(typed));
        const edit = typed_saved.undoStack.at(-1);
        expect(edit?.action.label).toBe('Edit cell');
        expect(columns(edit)).toEqual([1]);
        expect(plan_history_replay(edit!.action, 'undo', read).kind).toBe('plan');

        // Typing undone before the save: redoing it carries no move.
        const undo = peek_history(recorded, 'undo');
        if (undo.kind !== 'available') throw new Error('Expected an undo');
        const undone = commit_history_move(recorded, 'undo', undo.entry);
        if (undone.kind !== 'moved') throw new Error('Expected the undo to move');
        const cut_saved = rekey_saved_appended_row_history(undone.state, saved(cut));
        expect(columns(cut_saved.redoStack.at(-1))).toEqual([1]);
    });

    it('refuses to undo an edit to a saved cut destination in an appended row', () => {
        // Undoing the edit would restore the move as live, and then undoing
        // the cut would pass the saved-cut check.
        const blank = row('a', 1);
        const movedFrom = {
            row: 1,
            col: 0,
            order: 2,
            rowIdentity: { kind: 'source' as const, sourceRow: 1 },
        };
        const cut: PendingAppendedRow = {
            ...blank,
            cells: { 0: { value: '10', valueEditOrder: 2, movedFrom } },
        };
        const edited: PendingAppendedRow = {
            ...blank,
            cells: { 0: { value: '11', valueEditOrder: 3, movedFrom } },
        };
        const history = rekey_saved_appended_row_history(record_actions([
            { label: 'Append row', changes: [row_change('a', null, blank, null, 0)] },
            { label: 'Move cell', changes: [row_change('a', blank, cut, 0, 0)] },
            { label: 'Edit cell', changes: [row_change('a', cut, edited, 0, 0)] },
        ]), [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 2,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: edited.cells, format: template.format },
        }]);
        const edit = history.undoStack.at(-1);
        expect(edit?.action.label).toBe('Edit cell');
        expect(plan_history_replay(edit!.action, 'undo', () => ({
            overlay: absent_overlay(),
            persisted: history_value('11'),
        }))).toMatchObject({ kind: 'refused', reason: 'conflict', sourceRow: 2, sourceColumn: 0 });
    });

    it('moves a template that goes unused and comes back to the end', () => {
        const first = { id: 'first', format: { kind: 'none' as const } };
        const second = { id: 'second', format: { kind: 'none' as const } };
        const using = (id: string, createdOrder: number, template_id: string): PendingAppendedRow => ({
            id,
            cells: {},
            formatTemplateId: template_id,
            createdOrder,
        });
        const a = using('a', 1, first.id);
        const b = using('b', 2, second.id);
        const c = using('c', 3, first.id);
        const change = (
            id: string,
            before: PendingAppendedRow | null,
            after: PendingAppendedRow | null,
            beforeIndex: number | null,
            afterIndex: number | null,
        ): HistoryChange => ({
            kind: 'rowAppend',
            delta: { worksheet, pendingRowId: id, before, after, beforeIndex, afterIndex, formatTemplates: [first, second] },
        });
        const current = own_pending_structural_changes({
            formatTemplates: [first, second],
            appendedRows: [a, b],
        });
        const result = plan_pending_row_history_replay({
            label: 'Swap rows',
            changes: [change('a', a, null, 0, null), change('c', null, c, null, 1)],
        }, 'redo', () => current);
        if (result.kind !== 'plan') throw new Error(`Expected a plan, got ${result.kind}`);
        expect(result.plans[0].next.formatTemplates.map((template) => template.id))
            .toEqual(['second', 'first']);

        const edited = { ...a, cells: { 0: { value: 'x', valueEditOrder: 4 } } };
        const in_place = plan_pending_row_history_replay({
            label: 'Edit cell',
            changes: [change('a', a, edited, 0, 0)],
        }, 'redo', () => current);
        if (in_place.kind !== 'plan') throw new Error(`Expected a plan, got ${in_place.kind}`);
        expect(in_place.plans[0].next.formatTemplates.map((template) => template.id))
            .toEqual(['first', 'second']);
    });

    it('replays one row changed twice in one gesture', () => {
        const a = row('a', 1, 'one');
        const b = row('a', 1, 'two');
        const c = row('a', 1, 'three');
        const action: HistoryAction = {
            label: 'Edit twice',
            changes: [row_change('a', a, b, 0, 0), row_change('a', b, c, 0, 0)],
        };
        expect(pending_rows_of(replay(action, 'undo', state([c])))).toEqual([a]);
        expect(pending_rows_of(replay(action, 'redo', state([a])))).toEqual([c]);
        const removal = (sourceRow: number): PendingTailRemoval => ({
            appendHistoryId: 'saved-a',
            sourceRow,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: {}, format: template.format },
        });
        const removals: HistoryAction = {
            label: 'Remove twice',
            changes: [0, 1].map((step) => ({
                kind: 'tailRemoval' as const,
                delta: {
                    worksheet,
                    appendHistoryId: 'saved-a',
                    before: step === 0 ? null : removal(8),
                    after: step === 0 ? removal(8) : null,
                    beforeIndex: step === 0 ? null : 0,
                    afterIndex: step === 0 ? 0 : null,
                },
            })),
        };
        expect(replay(removals, 'undo', state([])).tailRemovals).toEqual([]);
        expect(replay(removals, 'redo', state([])).tailRemovals).toEqual([]);
    });

    it('rekeys a pending-row highlight edit onto the saved physical row', () => {
        const blank = row('a', 1);
        const highlighted = { ...blank, highlights: { 2: 'yellow' as const } };
        const history = record_actions([{
            label: 'Highlight cells',
            changes: [row_change('a', blank, highlighted, 0, 0)],
        }]);
        const rekeyed = rekey_saved_appended_row_history(history, [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: {
                cells: highlighted.cells,
                format: template.format,
                highlights: highlighted.highlights,
            },
        }]);

        expect(rekeyed.undoStack[0].action.changes).toEqual([{
            kind: 'highlight',
            delta: {
                worksheet,
                sourceRow: 8,
                sourceColumn: 2,
                before: null,
                after: 'yellow',
            },
        }]);
    });

    it('keeps saved cell and highlight changes in one mixed gesture', () => {
        const blank = row('a', 1);
        const mixed = {
            ...row('a', 1, 'saved'),
            highlights: { 0: 'green' as const },
        };
        const history = record_actions([{
            label: 'Mixed edit',
            changes: [row_change('a', blank, mixed, 0, 0)],
        }]);
        const rekeyed = rekey_saved_appended_row_history(history, [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: {
                cells: mixed.cells,
                format: template.format,
                highlights: mixed.highlights,
            },
        }]);

        expect(rekeyed.undoStack[0].action.changes.map((change) => change.kind))
            .toEqual(['cell', 'highlight']);
    });

    it('rekeys exact discard snapshots when their pending rows are saved', () => {
        const appended = row('a', 1, 'saved');
        const history = record_actions([{
            label: 'Discard changes',
            changes: [{
                kind: 'pendingRows',
                delta: {
                    worksheet,
                    before: state([appended]),
                    after: state([]),
                },
            }],
        }]);
        const rekeyed = rekey_saved_appended_row_history(history, [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: appended.cells, format: template.format },
        }]);
        expect(rekeyed.undoStack[0].action.changes).toEqual([
            expect.objectContaining({
                kind: 'tailRemoval',
                delta: expect.objectContaining({
                    appendHistoryId: 'a',
                    before: null,
                    after: expect.objectContaining({ sourceRow: 8 }),
                }),
            }),
        ]);
    });

    it('orders saved multi-row removal transitions from the high row down', () => {
        const a = row('a', 1);
        const b = row('b', 2);
        const history = record_actions([{
            label: 'Append 2 rows',
            changes: [
                row_change('a', null, a, null, 0),
                row_change('b', null, b, null, 1),
            ],
        }]);
        const rekeyed = rekey_saved_appended_row_history(history, [
            {
                worksheet,
                pendingRowId: 'a',
                sourceRow: 8,
                savedFingerprint: 'a-fingerprint',
                savedRow: { cells: {}, format: template.format },
            },
            {
                worksheet,
                pendingRowId: 'b',
                sourceRow: 9,
                savedFingerprint: 'b-fingerprint',
                savedRow: { cells: {}, format: template.format },
            },
        ]);
        expect(rekeyed.undoStack[0].action.changes.map((change) => (
            change.kind === 'tailRemoval' ? change.delta.before?.sourceRow : undefined
        ))).toEqual([9, 8]);
    });

    it('advances append history to an admitted restoration after saving its undo', () => {
        const appended = row('a', 1, 'saved');
        const recorded = record_actions([{
            label: 'Append row',
            changes: [row_change('a', null, appended, null, 0)],
        }]);
        const saved = rekey_saved_appended_row_history(recorded, [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: appended.cells, format: template.format },
        }]);
        const available = peek_history(saved, 'undo');
        if (available.kind !== 'available') throw new Error('Expected saved append history');
        const removal = replay(available.entry.action, 'undo', state([])).tailRemovals[0];
        const moved = commit_history_move(saved, 'undo', available.entry);
        if (moved.kind !== 'moved') throw new Error('Expected history move');
        const committed = rekey_committed_tail_removal_history(moved.state, [{
            worksheet,
            removal,
        }]);
        const redo = peek_history(committed, 'redo');
        if (redo.kind !== 'available') throw new Error('Expected restoration redo');
        expect(redo.entry.action.changes[0]).toMatchObject({
            kind: 'rowAppend',
            delta: {
                pendingRowId: 'a',
                before: null,
                after: { cells: appended.cells },
                restoredFromSavedRemoval: true,
            },
        });
        expect(replay(redo.entry.action, 'redo', state([])).appendedRows[0].cells)
            .toEqual(appended.cells);
    });

    it('advances a saved cancellation undo to the same restoration form', () => {
        const removal: PendingTailRemoval = {
            appendHistoryId: 'history-a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: { 0: { value: 'saved' } }, format: template.format },
        };
        const recorded = record_actions([{
            label: 'Cancel row removal',
            changes: [{
                kind: 'tailRemoval',
                delta: {
                    worksheet,
                    appendHistoryId: removal.appendHistoryId,
                    before: removal,
                    after: null,
                    beforeIndex: 0,
                    afterIndex: null,
                },
            }],
        }]);
        const available = peek_history(recorded, 'undo');
        if (available.kind !== 'available') throw new Error('Expected cancellation history');
        const moved = commit_history_move(recorded, 'undo', available.entry);
        if (moved.kind !== 'moved') throw new Error('Expected history move');
        const committed = rekey_committed_tail_removal_history(moved.state, [{
            worksheet,
            removal,
        }]);
        const redo = peek_history(committed, 'redo');
        if (redo.kind !== 'available') throw new Error('Expected cancellation redo');
        expect(replay(redo.entry.action, 'redo', state([])).appendedRows[0].cells)
            .toEqual(removal.savedRow.cells);
    });

    it('advances exact discard snapshots after their tail removal is committed', () => {
        const removal: PendingTailRemoval = {
            appendHistoryId: 'history-a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: { 0: { value: 'saved' } }, format: template.format },
        };
        const history = record_actions([{
            label: 'Discard changes',
            changes: [{
                kind: 'pendingRows',
                delta: {
                    worksheet,
                    before: state([], [removal]),
                    after: state([]),
                },
            }],
        }]);
        const committed = rekey_committed_tail_removal_history(history, [{
            worksheet,
            removal,
        }]);
        expect(committed.undoStack[0].action.changes).toEqual([
            expect.objectContaining({
                kind: 'rowAppend',
                delta: expect.objectContaining({
                    pendingRowId: 'history-a',
                    restoredFromSavedRemoval: true,
                }),
            }),
        ]);
    });

    it('replays every saved row edit after the physical row was removed', () => {
        const blank = row('a', 1);
        const with_a = { ...row('a', 1, 'A'), cells: { 0: { value: 'A', valueEditOrder: 2 } } };
        const with_ab = {
            ...with_a,
            cells: {
                ...with_a.cells,
                1: { value: 'B', valueEditOrder: 3 },
            },
        };
        let history = rekey_saved_appended_row_history(record_actions([
            { label: 'Append row', changes: [row_change('a', null, blank, null, 0)] },
            { label: 'Edit A', changes: [row_change('a', blank, with_a, 0, 0)] },
            { label: 'Edit B', changes: [row_change('a', with_a, with_ab, 0, 0)] },
        ]), [{
            worksheet,
            pendingRowId: 'a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: with_ab.cells, format: template.format },
        }]);
        let removal: PendingTailRemoval | undefined;
        for (let index = 0; index < 3; index += 1) {
            const available = peek_history(history, 'undo');
            if (available.kind !== 'available') throw new Error('Expected undo');
            if (available.entry.action.changes.some((change) => change.kind === 'tailRemoval')) {
                removal = replay(available.entry.action, 'undo', state([])).tailRemovals[0];
            }
            const moved = commit_history_move(history, 'undo', available.entry);
            if (moved.kind !== 'moved') throw new Error('Expected undo move');
            history = moved.state;
        }
        if (removal === undefined) throw new Error('Expected a saved tail removal');

        history = rekey_committed_tail_removal_history(history, [{ worksheet, removal }]);
        expect([...history.redoStack].flatMap((entry) => entry.action.changes)
            .some((change) => change.kind === 'cell' && change.delta.sourceRow === 8))
            .toBe(false);
        let structural = state([]);
        for (let index = 0; index < 3; index += 1) {
            const available = peek_history(history, 'redo');
            if (available.kind !== 'available') throw new Error('Expected redo');
            structural = replay(available.entry.action, 'redo', structural);
            const moved = commit_history_move(history, 'redo', available.entry);
            if (moved.kind !== 'moved') throw new Error('Expected redo move');
            history = moved.state;
        }
        expect(structural.appendedRows[0].cells).toEqual(with_ab.cells);
    });

    it('orders rows restored by separate actions from their creation order', () => {
        const later = row('later', 20, 'later');
        const earlier = row('earlier', 10, 'earlier');
        const restored_change = (value: PendingAppendedRow): HistoryChange => {
            const change = row_change(value.id, null, value, null, null);
            if (change.kind !== 'rowAppend') throw new Error('Expected row change');
            return {
                kind: 'rowAppend',
                delta: {
                    ...change.delta,
                restoredFromSavedRemoval: true,
                },
            };
        };
        let current = replay({ label: 'Restore later', changes: [restored_change(later)] }, 'redo', state([]));
        current = replay({ label: 'Restore earlier', changes: [restored_change(earlier)] }, 'redo', current);
        expect(current.appendedRows.map((candidate) => candidate.id)).toEqual(['earlier', 'later']);
    });

    it('retains saved-row authority while either history stack can reach it', () => {
        const removal: PendingTailRemoval = {
            appendHistoryId: 'saved-a',
            sourceRow: 8,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: {}, format: template.format },
        };
        const outcome = record_history_action(empty_history_stack(), {
            label: 'Remove saved row',
            changes: [{
                kind: 'tailRemoval',
                delta: {
                    worksheet,
                    appendHistoryId: removal.appendHistoryId,
                    before: null,
                    after: removal,
                    beforeIndex: null,
                    afterIndex: 0,
                },
            }],
        });
        if (outcome.kind !== 'recorded') throw new Error('Expected history record');
        expect(retained_saved_append_authorities(outcome.state)).toEqual([{
            ...worksheet,
            appendHistoryIds: ['saved-a'],
        }]);
        const available = peek_history(outcome.state, 'undo');
        if (available.kind !== 'available') throw new Error('Expected undo');
        const moved = commit_history_move(outcome.state, 'undo', available.entry);
        if (moved.kind !== 'moved') throw new Error('Expected history move');
        expect(retained_saved_append_authorities(moved.state)[0].appendHistoryIds)
            .toEqual(['saved-a']);
    });
});

describe('layout history arms', () => {
    const structure_context = (overrides: Partial<WorksheetStructureContext> = {}): WorksheetStructureContext => ({
        worksheet,
        bodyStart: 0,
        sourceRowCount: 4,
        sourceColumnCount: 2,
        bodyViewTransformed: false,
        structuralBasis: {
            kind: 'delimited',
            byteLength: 8,
            digest: 'sha256:x',
            sourceRowCount: 4,
            sourceColumnCount: 2,
        },
        ...overrides,
    });
    const planned = (result: StructureResult) => {
        if (!result.ok) throw new Error(result.refusal.message);
        return result.outcome;
    };
    const recorded = (action: HistoryAction): HistoryAction => {
        const outcome = record_history_action(empty_history_stack(), action);
        if (outcome.kind !== 'recorded') throw new Error('not recorded');
        return outcome.state.undoStack[0].action;
    };

    it('undoes and redoes a delete, restoring layout and discarded content atomically', () => {
        const inserted = planned(insert_rows(
            state([row('x', 1, 'appended')]),
            structure_context(),
            { kind: 'source', sourceRow: 1 },
            'after',
            ['ins'],
            template,
            2,
        )).next;
        const typed: PendingStructuralChanges = {
            ...inserted,
            appendedRows: inserted.appendedRows.map((candidate) => candidate.id === 'ins'
                ? { ...candidate, cells: { 0: { value: 'typed', valueEditOrder: 3 } } }
                : candidate),
        };
        const deleted = planned(delete_rows(typed, structure_context(), [
            { kind: 'source', sourceRow: 0 },
            { kind: 'pending', pendingRowId: 'ins' },
            { kind: 'pending', pendingRowId: 'x' },
        ]));
        const action = recorded({ label: 'Delete 3 rows', changes: [deleted.change] });
        expect(action.changes[0].kind).toBe('rowLayout');

        const undone = replay(action, 'undo', deleted.next);
        expect(undone).toEqual(own_pending_structural_changes(typed));
        expect(replay(action, 'redo', undone)).toEqual(deleted.next);
    });

    it('replays an insert whose recorded append basis the host has since advanced', () => {
        const basis = (provisionalRowCount: number) => ({
            sourceRowCount: 4,
            provisionalStartRow: 4,
            provisionalRowCount,
            columnCount: 2,
            schemaFingerprint: 'schema-v1',
        });
        const inserted = planned(insert_rows(state([]), structure_context(), { kind: 'source', sourceRow: 1 },
            'after', ['ins'], template, 1));
        if (inserted.change.kind !== 'rowLayout') throw new Error('not a row change');
        const action = recorded({
            label: 'Insert row',
            changes: [{
                kind: 'rowLayout',
                delta: { ...inserted.change.delta, appendBasis: { before: null, after: basis(1) } },
            }],
        });
        // The host admitted more rows since: the store's count is past the recorded one.
        const current = own_pending_structural_changes({ ...inserted.next, appendBasis: basis(4) });
        const undone = replay(action, 'undo', current);
        expect(undone.appendedRows).toEqual([]);
        expect(undone.appendBasis).toBeUndefined();
        // Redo asks for a basis; which one is the host's to say.
        const redone = replay(action, 'redo', undone);
        expect(redone.appendedRows.map((candidate) => candidate.id)).toEqual(['ins']);
        expect(redone.appendBasis).toEqual(basis(1));
        // The Structural Basis is still compared.
        expect(plan_pending_row_history_replay(action, 'undo', () => ({
            ...current,
            structuralBasis: { ...structure_context().structuralBasis!, digest: 'sha256:other' },
        }))).toEqual({ kind: 'refused', reason: 'conflict' });
    });

    it('refuses a replay when the store moved since the action (compare-and-swap)', () => {
        const deleted = planned(delete_rows(state([]), structure_context(), [{ kind: 'source', sourceRow: 2 }]));
        const action = recorded({ label: 'Delete row', changes: [deleted.change] });
        // The layout changed under the action.
        const moved_on = planned(delete_rows(deleted.next, structure_context(), [{ kind: 'source', sourceRow: 3 }])).next;
        expect(plan_pending_row_history_replay(action, 'undo', () => moved_on))
            .toEqual({ kind: 'refused', reason: 'conflict' });
        // A Pending Row the action brings back is already present.
        const inserted = planned(insert_rows(state([]), structure_context(), { kind: 'source', sourceRow: 0 },
            'before', ['ins'], template, 1));
        const insert_action = recorded({ label: 'Insert row', changes: [inserted.change] });
        expect(plan_pending_row_history_replay(insert_action, 'redo', () => inserted.next))
            .toEqual({ kind: 'refused', reason: 'conflict' });
        expect(replay(insert_action, 'undo', inserted.next)).toEqual(own_pending_structural_changes(state([])));
    });

    it.each([
        {
            reason: 'unsupportedStructure' as const,
            pendingRowIds: [],
            tailRemovalIds: [],
            message: "Can't insert, delete, or move rows on this sheet: it contains an Excel table.",
        },
        { reason: 'structuralBasisChanged' as const, pendingRowIds: [], tailRemovalIds: [] },
    ])('keeps a worksheet-level $reason while a live layout change remains, the host replay rule', (refusal) => {
        const refused = (changes: PendingStructuralChanges) => ({ ...changes, conflicts: [refusal] });
        const first = planned(delete_rows(state([]), structure_context(), [{ kind: 'source', sourceRow: 2 }]));
        const second = planned(delete_rows(first.next, structure_context(), [{ kind: 'source', sourceRow: 3 }]));
        const first_action = recorded({ label: 'Delete row', changes: [first.change] });
        const second_action = recorded({ label: 'Delete row', changes: [second.change] });
        // Row 2's delete is still pending, so the refusal stands.
        expect(replay(second_action, 'undo', refused(second.next))?.conflicts).toEqual([refusal]);
        // Undoing the only layout change answers it.
        expect(replay(first_action, 'undo', refused(first.next))?.conflicts).toEqual([]);
    });

    it.each([
        {
            reason: 'unsupportedStructure' as const,
            pendingRowIds: [],
            tailRemovalIds: [],
            message: "Can't insert, delete, or move columns on this sheet: it contains an Excel table.",
        },
        { reason: 'structuralBasisChanged' as const, pendingRowIds: [], tailRemovalIds: [] },
    ])('keeps a worksheet-level $reason while only a column layout change remains', (refusal) => {
        const refused = (changes: PendingStructuralChanges) => ({ ...changes, conflicts: [refusal] });
        const first = planned(move_columns(state([]), structure_context(), [{ kind: 'source', sourceColumn: 1 }], { kind: 'source', sourceColumn: 0 }));
        const second = planned(delete_columns(first.next, structure_context(), [{ kind: 'source', sourceColumn: 0 }]));
        const first_action = recorded({ label: 'Move column', changes: [first.change] });
        const second_action = recorded({ label: 'Delete column', changes: [second.change] });
        // The column move is still pending, so the refusal stands.
        expect(replay(second_action, 'undo', refused(second.next))?.conflicts).toEqual([refusal]);
        // Undoing the only layout change answers it.
        expect(replay(first_action, 'undo', refused(first.next))?.conflicts).toEqual([]);
    });

    it('undoes a column delete with the Pending Row cells it dropped and its cell deltas', () => {
        const start = state([row('x', 1, 'kept')]);
        const with_cells: PendingStructuralChanges = {
            ...start,
            appendedRows: [{ ...start.appendedRows[0], cells: {
                0: { value: 'kept', valueEditOrder: 1 },
                1: { value: 'gone', valueEditOrder: 2 },
            } }],
        };
        const deleted = planned(delete_columns(with_cells, structure_context(), [{ kind: 'source', sourceColumn: 1 }]));
        const cell_delta: HistoryChange = {
            kind: 'cell',
            delta: build_cell_history_delta({
                worksheet,
                sourceRow: 0,
                sourceColumn: 1,
                before: value_only_overlay(history_value('edited'), history_value('base')),
                after: absent_overlay(),
                persistedValue: history_value('base'),
                persistedHyperlink: null,
            })!,
        };
        const action = recorded({ label: 'Delete column', changes: [deleted.change, cell_delta] });
        const result = plan_pending_row_history_replay(action, 'undo', () => deleted.next);
        if (result.kind !== 'plan') throw new Error(result.kind);
        expect(result.plans[0].next).toEqual(own_pending_structural_changes(with_cells));
        expect(replay(action, 'redo', result.plans[0].next)).toEqual(deleted.next);
    });

    it('counts layout arms against the history byte budget', () => {
        const removals = Array.from({ length: 500 }, (_, index) => ({ kind: 'source' as const, sourceRow: index * 2 }));
        const big = planned(delete_rows(state([]), structure_context({
            sourceRowCount: 1_000,
            structuralBasis: {
                kind: 'delimited', byteLength: 8, digest: 'sha256:x', sourceRowCount: 1_000, sourceColumnCount: 2,
            },
        }), removals));
        const small = planned(delete_rows(state([]), structure_context(), [{ kind: 'source', sourceRow: 1 }]));
        const big_cost = measure_history_action({ label: 'Delete', changes: [big.change] }).byteCost;
        const small_cost = measure_history_action({ label: 'Delete', changes: [small.change] }).byteCost;
        expect(big_cost - small_cost).toBeGreaterThan(500 * 2 * 20);
        const outcome = record_history_action(empty_history_stack(), { label: 'Delete', changes: [big.change] }, {
            maxActions: 10, maxCells: 1_000, softMaxBytes: small_cost * 2, hardMaxBytes: small_cost * 2,
        });
        expect(outcome.kind).toBe('refused');
    });

    describe('a Pending Row whose height was dragged since the action', () => {
        // A row's height is view state, stored on the row with no history
        // entry of its own, as a Pending Column's width is.
        const tall = (changes: PendingStructuralChanges, id: string, height: number): PendingStructuralChanges => ({
            ...changes,
            appendedRows: changes.appendedRows.map((candidate) => candidate.id === id
                ? { ...candidate, viewerRowHeight: height }
                : candidate),
        });
        const height_of = (changes: PendingStructuralChanges, id: string) =>
            changes.appendedRows.find((candidate) => candidate.id === id)?.viewerRowHeight;

        it('undoes an insert, and redoes it without the height', () => {
            const inserted = planned(insert_rows(state([]), structure_context(), { kind: 'source', sourceRow: 0 },
                'before', ['ins'], template, 1));
            const action = recorded({ label: 'Insert row', changes: [inserted.change] });
            const undone = replay(action, 'undo', tall(inserted.next, 'ins', 60));
            expect(undone).toEqual(own_pending_structural_changes(state([])));
            expect(replay(action, 'redo', undone)).toEqual(inserted.next);
        });

        it('undoes and redoes an append', () => {
            const a = row('a', 1);
            const action: HistoryAction = { label: 'Add row', changes: [row_change('a', null, a, null, 0)] };
            const undone = replay(action, 'undo', tall(state([a]), 'a', 60));
            expect(undone.appendedRows).toEqual([]);
            expect(replay(action, 'redo', undone).appendedRows).toEqual([a]);
        });

        it('keeps the height a row has now through an edit of the row', () => {
            const before = row('a', 1, 'old');
            const after = row('a', 1, 'new');
            const action: HistoryAction = { label: 'Edit cell', changes: [row_change('a', before, after, 0, 0)] };
            const undone = replay(action, 'undo', tall(state([after]), 'a', 60));
            expect(undone.appendedRows).toEqual([{ ...before, viewerRowHeight: 60 }]);
            const redone = replay(action, 'redo', tall(undone, 'a', 44));
            expect(redone.appendedRows).toEqual([{ ...after, viewerRowHeight: 44 }]);
        });

        it('undoes and redoes a move, the row keeping the height it has now', () => {
            const inserted = planned(insert_rows(state([]), structure_context(), { kind: 'source', sourceRow: 0 },
                'before', ['ins'], template, 1)).next;
            const moved = planned(move_rows(inserted, structure_context(),
                [{ kind: 'pending', pendingRowId: 'ins' }], 'end'));
            const action = recorded({ label: 'Move row', changes: [moved.change] });
            const undone = replay(action, 'undo', tall(moved.next, 'ins', 60));
            expect(undone).toEqual(own_pending_structural_changes(tall(inserted, 'ins', 60)));
            expect(replay(action, 'redo', tall(undone, 'ins', 44)))
                .toEqual(own_pending_structural_changes(tall(moved.next, 'ins', 44)));
        });

        it('redoes a delete of a row made taller after the delete was undone', () => {
            const inserted = planned(insert_rows(state([]), structure_context(), { kind: 'source', sourceRow: 0 },
                'before', ['ins'], template, 1)).next;
            const deleted = planned(delete_rows(tall(inserted, 'ins', 30), structure_context(),
                [{ kind: 'pending', pendingRowId: 'ins' }]));
            const action = recorded({ label: 'Delete row', changes: [deleted.change] });
            // Brought back, the row has the height it was deleted with.
            const undone = replay(action, 'undo', deleted.next);
            expect(height_of(undone, 'ins')).toBe(30);
            expect(replay(action, 'redo', tall(undone, 'ins', 60))).toEqual(deleted.next);
        });

        it('replays a whole-slot change, a row both sides hold keeping the height it has now', () => {
            const a = row('a', 1, 'kept');
            const b = row('b', 2, 'dropped');
            const before = state([a, b]);
            const after = state([a]);
            const action: HistoryAction = {
                label: 'Discard rows',
                changes: [{ kind: 'pendingRows', delta: { worksheet, before, after } }],
            };
            const undone = replay(action, 'undo', tall(after, 'a', 60));
            expect(undone.appendedRows).toEqual([{ ...a, viewerRowHeight: 60 }, b]);
            expect(replay(action, 'redo', tall(undone, 'b', 44)).appendedRows)
                .toEqual([{ ...a, viewerRowHeight: 60 }]);
        });

        it('undoes and redoes an inserted Pending Column made wider since, as it does a row', () => {
            const column = { id: 'wide', header: 'wide', cells: {}, format: { kind: 'none' as const }, createdOrder: 1 };
            const inserted = planned(insert_columns(state([]), structure_context(), { kind: 'source', sourceColumn: 0 },
                'after', [column]));
            const action = recorded({ label: 'Insert column', changes: [inserted.change] });
            const widened: PendingStructuralChanges = {
                ...inserted.next,
                pendingColumns: inserted.next.pendingColumns!.map((entry) => ({ ...entry, viewerWidth: 240 })),
            };
            const undone = replay(action, 'undo', widened);
            expect(undone).toEqual(own_pending_structural_changes(state([])));
            expect(replay(action, 'redo', undone)).toEqual(inserted.next);
        });

        it('still refuses a row whose content changed', () => {
            const inserted = planned(insert_rows(state([]), structure_context(), { kind: 'source', sourceRow: 0 },
                'before', ['ins'], template, 1));
            const action = recorded({ label: 'Insert row', changes: [inserted.change] });
            const typed: PendingStructuralChanges = {
                ...tall(inserted.next, 'ins', 60),
                appendedRows: inserted.next.appendedRows.map((candidate) => ({
                    ...candidate,
                    viewerRowHeight: 60,
                    cells: { 0: { value: 'typed', valueEditOrder: 9 } },
                })),
            };
            expect(plan_pending_row_history_replay(action, 'undo', () => typed))
                .toEqual({ kind: 'refused', reason: 'conflict' });
        });
    });

    it('keeps admissions alive for rows a layout arm created, discarded, or tombstoned', () => {
        const inserted = planned(insert_rows(state([]), structure_context(), { kind: 'source', sourceRow: 0 },
            'before', ['ins', 'kept'], template, 1));
        const deleted = planned(delete_rows(inserted.next, structure_context({ isRowReferenced: (id) => id === 'kept' }),
            [{ kind: 'pending', pendingRowId: 'ins' }, { kind: 'pending', pendingRowId: 'kept' }]));
        const history = record_actions([
            { label: 'Insert 2 rows', changes: [inserted.change] },
            { label: 'Delete 2 rows', changes: [deleted.change] },
        ]);
        expect(new Set(retained_pending_row_authorities(history)[0].pendingRowIds))
            .toEqual(new Set(['ins', 'kept']));
    });

    it('keeps admissions alive for Pending Columns a layout arm created, discarded, or tombstoned', () => {
        const column = (id: string, order: number) =>
            ({ id, header: id, cells: {}, format: { kind: 'none' as const }, createdOrder: order });
        const inserted = planned(insert_columns(state([]), structure_context(), { kind: 'source', sourceColumn: 0 },
            'after', [column('gone', 1), column('kept', 2)]));
        const deleted = planned(delete_columns(inserted.next, structure_context({ isColumnReferenced: (id) => id === 'kept' }),
            [{ kind: 'pending', pendingColumnId: 'gone' }, { kind: 'pending', pendingColumnId: 'kept' }]));
        const history = record_actions([
            { label: 'Insert 2 columns', changes: [inserted.change] },
            { label: 'Delete 2 columns', changes: [deleted.change] },
        ]);
        const [retained] = retained_pending_row_authorities(history);
        expect(new Set(retained!.pendingColumnIds)).toEqual(new Set(['gone', 'kept']));
        expect(retained!.pendingRowIds).toEqual([]);
    });
});
