import { describe, expect, it } from 'vitest';
import {
    create_edit_session_registry,
    forget_known_file_sides_of_receipt_rows,
    distrust_known_file_sides_of_reshaped_sheets,
    own_save_deltas_for_refresh,
    receipt_row_deltas,
    refresh_may_move_every_sheet,
    sheets_whose_cells_may_have_moved,
} from '../webview/edit-session-registry';
import { worksheet_identity_key } from '../types';
import { EMPTY_PENDING_STRUCTURAL_CHANGES, type PendingStructuralChanges } from '../pending-changes';
import { with_pending_column_widths } from '../webview/column-structure-model';
import { commit_staged_transaction } from '../webview/staged-mutation';

// Stands in for App's session id ref: one mutable authoritative value the
// registry reads through the injected getter, exactly as production does.
function make_session_ref(initial?: string) {
    const ref = { current: initial as string | undefined };
    return {
        ref,
        registry: create_edit_session_registry(() => ref.current),
    };
}

describe('edit session registry', () => {
    it('publishes mutations from inactive worksheet stores through one revision', () => {
        const { registry } = make_session_ref('session');
        const revisions: number[] = [];
        const unsubscribe = registry.subscribe(() => revisions.push(registry.revision()));

        registry.for_sheet(1).commit('session', '4:2', { value: 'changed', base: 'old' });
        registry.for_sheet(0).commit('session', '0:0', { value: 'front', base: 'back' });
        unsubscribe();

        expect(revisions).toEqual([1, 2]);
    });

    it('projects ordered move provenance across worksheet stores', () => {
        const { registry } = make_session_ref('session');
        registry.for_sheet(1).commit('session', '2:3', {
            value: 'moved',
            base: 'old',
            movedFrom: { row: 0, col: 1, order: 7 },
            valueEditOrder: 7,
        });

        expect(registry.formula_projection().moves).toEqual([{
            sheetIndex: 1,
            sourceRow: 0,
            sourceColumn: 1,
            destinationRow: 2,
            destinationColumn: 3,
            order: 7,
        }]);
        expect(registry.value_edit_order_floor()).toBe(7);
    });

    it('retains a workbook-wide order floor from inactive worksheet edits', () => {
        const { registry } = make_session_ref('session');
        registry.for_sheet(1).commit('session', '2:3', {
            value: 'moved',
            base: 'old',
            movedFrom: { row: 0, col: 1, order: 90 },
            valueEditOrder: 91,
        });
        registry.for_sheet(1).clear('session');

        expect(registry.value_edit_order_floor()).toBe(91);
        expect(registry.for_sheet(0).size()).toBe(0);
    });

    it('caches move projections until a store changes', () => {
        const { registry } = make_session_ref('session');
        const empty = registry.formula_projection().moves;
        expect(registry.formula_projection().moves).toBe(empty);

        registry.for_sheet(0).commit('session', '2:3', {
            value: 'moved',
            base: 'old',
            movedFrom: { row: 0, col: 1, order: 7 },
        });
        const moved = registry.formula_projection().moves;

        expect(moved).not.toBe(empty);
        expect(registry.formula_projection().moves).toBe(moved);
        expect(moved).toHaveLength(1);
    });

    it('does not rescan an unchanged worksheet store when another sheet changes', () => {
        const { registry } = make_session_ref('session');
        const unchanged = Array.from({ length: 64 }, (_unused, sheetIndex) => {
            const store = registry.for_sheet(sheetIndex);
            store.commit('session', '2:3', {
                value: `move ${sheetIndex}`,
                base: 'old',
                movedFrom: { row: 0, col: 1, order: sheetIndex + 1 },
            });
            return store;
        });
        const changed = registry.for_sheet(64);
        changed.commit('session', '4:5', {
            value: 'move 64',
            base: 'old',
            movedFrom: { row: 1, col: 2, order: 65 },
        });

        let unchanged_snapshots = 0;
        for (const store of unchanged) {
            const snapshot = store.snapshot;
            store.snapshot = () => {
                unchanged_snapshots += 1;
                return snapshot();
            };
        }
        changed.commit('session', '6:7', {
            value: 'move 65',
            base: 'old',
            movedFrom: { row: 3, col: 4, order: 66 },
        });

        expect(unchanged_snapshots).toBe(0);
        expect(registry.formula_projection().moves).toHaveLength(66);
        expect(registry.formula_projection().moves.at(-1)?.order).toBe(66);
    });

    it('updates one move contribution without walking a maximum-size dirty store', () => {
        const { registry } = make_session_ref('session');
        const store = registry.for_sheet(0);
        store.install({ session_id: 'session' }, Object.fromEntries(
            Array.from({ length: 10_000 }, (_unused, row) => [
                `${row}:0`,
                {
                    value: `move-${row}`,
                    base: 'old',
                    movedFrom: { row, col: 1, order: row + 1 },
                },
            ]),
        ));
        let visited = 0;
        const snapshot = store.snapshot;
        store.snapshot = () => {
            const entries = snapshot();
            return new Proxy(entries, {
                get: (target, property) => {
                    if (property === Symbol.iterator) {
                        return function* counted_entries() {
                            for (const entry of target) {
                                visited += 1;
                                yield entry;
                            }
                        };
                    }
                    const value = Reflect.get(target, property, target);
                    return typeof value === 'function' ? value.bind(target) : value;
                },
            });
        };

        store.commit('session', '9999:0', {
            value: 'move-9999',
            base: 'old',
            movedFrom: { row: 9999, col: 1, order: 10_001 },
        });

        expect(visited).toBe(0);
        expect(registry.formula_projection().moves.at(-1)?.order).toBe(10_001);
    });

    it('preserves store traversal order when incremental moves share an order', () => {
        const { registry } = make_session_ref('session');
        const earlier_store = registry.for_sheet(0);
        registry.for_sheet(1).commit('session', '4:0', {
            value: 'later sheet',
            base: 'old',
            movedFrom: { row: 1, col: 0, order: 7 },
        });

        earlier_store.commit('session', '3:0', {
            value: 'earlier sheet',
            base: 'old',
            movedFrom: { row: 0, col: 0, order: 7 },
        });

        expect(registry.formula_projection().moves.map((move) => move.sheetIndex))
            .toEqual([0, 1]);
    });

    it('keeps a source key position when its tied move provenance returns', () => {
        const { registry } = make_session_ref('session');
        const store = registry.for_sheet(0);
        store.commit('session', '0:0', {
            value: 'A',
            base: 'old',
            movedFrom: { row: 10, col: 0, order: 7 },
        });
        store.commit('session', '1:0', {
            value: 'B',
            base: 'old',
            movedFrom: { row: 11, col: 0, order: 7 },
        });
        store.commit('session', '0:0', { value: 'A', base: 'old' });
        store.commit('session', '0:0', {
            value: 'A',
            base: 'old',
            movedFrom: { row: 10, col: 0, order: 7 },
        });

        expect(registry.formula_projection().moves.map((move) => move.sourceRow))
            .toEqual([10, 11]);
    });

    it('uses store order when an earlier key gains its first tied move', () => {
        const { registry } = make_session_ref('session');
        const store = registry.for_sheet(0);
        store.commit('session', '0:0', { value: 'A', base: 'old' });
        store.commit('session', '1:0', {
            value: 'B',
            base: 'old',
            movedFrom: { row: 11, col: 0, order: 7 },
        });
        store.commit('session', '0:0', {
            value: 'A',
            base: 'old',
            movedFrom: { row: 10, col: 0, order: 7 },
        });

        expect(registry.formula_projection().moves.map((move) => move.sourceRow))
            .toEqual([10, 11]);
    });

    it('does not rescan an unchanged pending-row store when another sheet changes', () => {
        const { registry } = make_session_ref('session');
        const unchanged = registry.pending_rows_for_sheet(0);
        unchanged.append_rows(
            'session',
            ['first-source', 'first-destination'],
            { id: 'plain', format: { kind: 'none' } },
            1,
            { sourceRowCount: 10, columnCount: 2, schemaFingerprint: 'first' },
        );
        unchanged.set_cell('session', 'first-destination', 1, {
            value: 'first move',
            movedFrom: {
                row: 10,
                col: 0,
                order: 1,
                rowIdentity: { kind: 'pending', pendingRowId: 'first-source' },
            },
        });
        const changed = registry.pending_rows_for_sheet(1);
        changed.append_rows(
            'session',
            ['second-source', 'second-destination'],
            { id: 'plain', format: { kind: 'none' } },
            3,
            { sourceRowCount: 20, columnCount: 2, schemaFingerprint: 'second' },
        );

        let unchanged_snapshots = 0;
        const snapshot = unchanged.snapshot;
        unchanged.snapshot = () => {
            unchanged_snapshots += 1;
            return snapshot();
        };
        changed.set_cell('session', 'second-destination', 1, {
            value: 'second move',
            movedFrom: {
                row: 20,
                col: 0,
                order: 2,
                rowIdentity: { kind: 'pending', pendingRowId: 'second-source' },
            },
        });

        expect(unchanged_snapshots).toBe(0);
        expect(registry.formula_projection().moves.map((move) => move.order))
            .toEqual([1, 2]);
    });

    it('does not resort every cached move after one pending-row metadata edit', () => {
        const { registry } = make_session_ref('session');
        const pending = registry.pending_rows_for_sheet(0);
        pending.install({ session_id: 'session' }, {
            formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
            appendedRows: Array.from({ length: 1_000 }, (_unused, index) => ({
                id: `pending-${index}`,
                cells: {
                    0: {
                        value: `move-${index}`,
                        movedFrom: { row: index, col: 1, order: index + 1 },
                    },
                },
                formatTemplateId: 'plain',
                createdOrder: index + 1,
            })),
            tailRemovals: [],
            appendBasis: { sourceRowCount: 10, columnCount: 2, schemaFingerprint: 'schema' },
            conflicts: [],
        });
        const sort = Array.prototype.sort;
        let large_sorts = 0;
        Array.prototype.sort = function counted_sort(compare) {
            if (this.length === 1_000) large_sorts += 1;
            return sort.call(this, compare);
        };
        try {
            pending.set_hyperlink('session', 'pending-500', 0, {
                kind: 'external',
                target: 'https://example.com',
            });
        } finally {
            Array.prototype.sort = sort;
        }

        // The pending-formula output still sorts once. Move projection adds no
        // sheet-level or workbook-level sort for unchanged move provenance.
        expect(large_sorts).toBe(1);
        expect(registry.formula_projection().moves).toHaveLength(1_000);
    });

    it('rebuilds cached moves once when several worksheet row counts change', () => {
        const { registry } = make_session_ref('session');
        for (let sheet_index = 0; sheet_index < 3; sheet_index += 1) {
            registry.for_sheet(sheet_index).commit('session', '2:0', {
                value: `move-${sheet_index}`,
                base: 'old',
                movedFrom: { row: 0, col: 0, order: sheet_index + 1 },
            });
        }
        expect(registry.formula_projection().moves).toHaveLength(3);
        const sort = Array.prototype.sort;
        let workbook_move_sorts = 0;
        Array.prototype.sort = function counted_sort(compare) {
            if (this.length === 3) workbook_move_sorts += 1;
            return sort.call(this, compare);
        };
        try {
            registry.formula_projection([10, 20, 30]);
        } finally {
            Array.prototype.sort = sort;
        }

        expect(workbook_move_sorts).toBe(1);
    });

    it('refreshes cached moves when only move provenance changes', () => {
        const { registry } = make_session_ref('session');
        const store = registry.for_sheet(0);

        store.commit('session', '2:3', {
            value: 'same',
            base: 'same',
            movedFrom: { row: 0, col: 1, order: 7 },
            valueEditOrder: 7,
        });
        expect(registry.formula_projection().moves).toEqual([{
            sheetIndex: 0,
            sourceRow: 0,
            sourceColumn: 1,
            destinationRow: 2,
            destinationColumn: 3,
            order: 7,
        }]);

        store.commit('session', '2:3', { value: 'same', base: 'same' });
        expect(registry.formula_projection().moves).toEqual([]);
    });

    it('recalculates when a copied number is replaced with the same digits as text', () => {
        const { registry } = make_session_ref('session');
        const store = registry.for_sheet(0);
        const entry = { value: '0.3333333333333333', base: '0' };
        store.commit('session', '0:0', { ...entry, copiedNumber: true });
        const copied = registry.formula_projection();
        expect(copied.edits[0].valueKind).toBe('n');
        store.commit('session', '0:0', entry);
        const typed = registry.formula_projection();
        expect(typed.edits[0].valueKind).toBeUndefined();
        expect(typed.calculationRevision).toBeGreaterThan(copied.calculationRevision);
        store.commit('session', '0:0', { ...entry, valueKind: 't' });
        expect(registry.formula_projection().edits[0].valueKind).toBe('t');
    });

    it('updates formula inputs incrementally without revisiting unchanged dirty cells', () => {
        const { registry } = make_session_ref('session');
        const store = registry.for_sheet(0);
        store.commit('session', '4:2', { value: 'first', base: 'old' });
        const first = registry.formula_projection();

        expect(first.edits).toEqual([{
            sheetIndex: 0,
            row: 4,
            column: 2,
            value: 'first',
            writesFormula: false,
        }]);
        store.commit('session', '4:2', { value: '=1', base: 'old' });
        const second = registry.formula_projection();

        expect(second.edits).not.toBe(first.edits);
        expect(second.coordinateRevision).toBe(first.coordinateRevision);
        expect(second.calculationRevision).toBeGreaterThan(first.calculationRevision);
        expect(second.hasFormulaEdits).toBe(true);
        expect(second.edits).toEqual([{
            sheetIndex: 0,
            row: 4,
            column: 2,
            value: '=1',
            writesFormula: true,
        }]);
    });

    it('does not rebuild source formula edits for a pending-row keystroke', () => {
        const { registry } = make_session_ref('session');
        registry.for_sheet(0).commit('session', '4:2', { value: '=1', base: 'old' });
        const pending = registry.pending_rows_for_sheet(0);
        pending.append_rows(
            'session',
            ['pending-row-1'],
            { id: 'plain', format: { kind: 'none' } },
            1,
        );
        const first = registry.formula_projection();

        pending.set_cell('session', 'pending-row-1', 0, {
            value: '=A1',
            valueEditOrder: 2,
        });
        const second = registry.formula_projection();

        expect(second.edits).toBe(first.edits);
        expect(second.moves).toBe(first.moves);
        expect(second.coordinateRevision).toBe(first.coordinateRevision);
        expect(second.calculationRevision).toBe(first.calculationRevision);
        expect(second.structuralRevision).toBeGreaterThan(first.structuralRevision);
        expect(second.pendingEdits).toEqual([{
            sheetIndex: 0,
            pendingRowId: 'pending-row-1',
            pendingRowIndex: 0,
            column: 0,
            value: '=A1',
            writesFormula: true,
        }]);
    });

    it('keeps formula results current when only a Pending Column width changes, and through the refresh after it', () => {
        const { registry } = make_session_ref('session');
        const pending = registry.pending_rows_for_sheet(0);
        expect(pending.install({ session_id: 'session' }, {
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            columnLayout: {
                columns: [{ kind: 'source', sourceColumn: 0 }, { kind: 'pending', pendingColumnId: 'c1' }],
                removedSourceColumns: [],
                discardedPendingColumns: [],
            },
            pendingColumns: [{
                id: 'c1', header: 'New', cells: { 's:0': { value: '=A1/9' } }, format: { kind: 'default' }, createdOrder: 1,
            }],
        })).toBe(true);
        const replace = (next: (before: PendingStructuralChanges) => PendingStructuralChanges) => {
            const before = pending.snapshot();
            const staged = pending.stage_replace('session', before, next(before))!;
            staged.commit();
            staged.notify();
        };
        const first = registry.formula_projection();
        const revision = registry.revision();

        // An auto-fit or a drag stores the width; the results are still current.
        replace((before) => with_pending_column_widths(before, { c1: 180 })!);
        expect(registry.revision()).toBeGreaterThan(revision);
        expect(registry.formula_projection().structuralRevision).toBe(first.structuralRevision);

        // The refresh the host sends after it stores the width leaves every
        // worksheet's Pending Changes where they were.
        const sheets = [{ name: 'Data', worksheetId: '1' }, { name: 'Other', worksheetId: '2' }];
        registry.pending_rows_for_sheet(1);
        registry.reconcile_sheets(sheets, sheets, () => true);
        expect(registry.formula_projection().structuralRevision).toBe(first.structuralRevision);
        // A reorder moves them, and their formulas' addresses with them.
        registry.reconcile_sheets(sheets, [...sheets].reverse(), () => true);
        expect(registry.pending_rows_for_sheet(1)).toBe(pending);
        const reordered = registry.formula_projection().structuralRevision;
        expect(reordered).toBeGreaterThan(first.structuralRevision);

        // A width and a cell together are a change a formula can read.
        replace((before) => {
            const resized = with_pending_column_widths(before, { c1: 90 })!;
            return {
                ...resized,
                pendingColumns: [{ ...resized.pendingColumns![0]!, cells: { 's:0': { value: '=A1/3' } } }],
            };
        });
        expect(registry.formula_projection().structuralRevision).toBeGreaterThan(reordered);
    });

    it('keeps formula results current when only a Pending Row height or a highlight changes, and through the refresh after it', () => {
        const { registry } = make_session_ref('session');
        const pending = registry.pending_rows_for_sheet(0);
        expect(pending.install({ session_id: 'session' }, {
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
            appendedRows: [{
                id: 'inserted',
                origin: 'insert',
                cells: { 1: { value: '=A1/9' } },
                formatTemplateId: 'plain',
                createdOrder: 1,
            }, {
                id: 'appended',
                cells: { 1: { value: '=A1/7' } },
                formatTemplateId: 'plain',
                createdOrder: 2,
            }],
            rowLayout: {
                runs: [
                    { kind: 'source', start: 0, count: 1 },
                    { kind: 'pending', ids: ['inserted'] },
                    { kind: 'source', start: 1, count: 1 },
                ],
                removedSourceRows: [],
                discardedPendingRows: [],
            },
            columnLayout: {
                columns: [{ kind: 'source', sourceColumn: 0 }, { kind: 'pending', pendingColumnId: 'c1' }],
                removedSourceColumns: [],
                discardedPendingColumns: [],
            },
            pendingColumns: [{
                id: 'c1', header: 'New', cells: { 's:0': { value: '=A1/3' } }, format: { kind: 'default' }, createdOrder: 3,
            }],
        })).toBe(true);
        const replace = (next: (before: PendingStructuralChanges) => PendingStructuralChanges) => {
            const before = pending.snapshot();
            const staged = pending.stage_replace('session', before, next(before))!;
            staged.commit();
            staged.notify();
        };
        const rows = (
            before: PendingStructuralChanges,
            change: (row: NonNullable<PendingStructuralChanges['appendedRows']>[number]) => object,
        ): PendingStructuralChanges => ({
            ...before,
            appendedRows: before.appendedRows!.map((row) => ({ ...row, ...change(row) })),
        });
        const first = registry.formula_projection();
        const revision = registry.revision();

        // A drag on an inserted row's edge, then on an appended row's.
        replace((before) => rows(before, (row) => row.id === 'inserted' ? { viewerRowHeight: 40 } : {}));
        replace((before) => rows(before, (row) => row.id === 'appended' ? { viewerRowHeight: 56 } : {}));
        expect(registry.revision()).toBeGreaterThan(revision);
        expect(registry.formula_projection().structuralRevision).toBe(first.structuralRevision);

        // A highlight on a Pending Row's cell and on a Pending Column's.
        replace((before) => rows(before, () => ({ highlights: { 1: 'yellow' } })));
        replace((before) => ({
            ...before,
            pendingColumns: [{ ...before.pendingColumns![0]!, highlights: { 's:0': 'yellow' } }],
        }));
        expect(registry.formula_projection().structuralRevision).toBe(first.structuralRevision);

        // The refresh the host sends after it stores them.
        const sheets = [{ name: 'Data', worksheetId: '1' }];
        registry.reconcile_sheets(sheets, sheets, () => true);
        expect(registry.formula_projection().structuralRevision).toBe(first.structuralRevision);

        // A height and a cell together are a change a formula can read.
        replace((before) => rows(before, (row) => row.id === 'inserted'
            ? { viewerRowHeight: 24, cells: { 1: { value: '=A1/5' } } }
            : {}));
        const edited = registry.formula_projection().structuralRevision;
        expect(edited).toBeGreaterThan(first.structuralRevision);
        // So are a highlight and a cell.
        replace((before) => rows(before, (row) => row.id === 'appended'
            ? { highlights: undefined, cells: { 1: { value: '=A1/6' } } }
            : {}));
        expect(registry.formula_projection().structuralRevision).toBeGreaterThan(edited);
    });

    it('reindexes cached pending formula inputs after a structural removal', () => {
        const { registry } = make_session_ref('session');
        const pending = registry.pending_rows_for_sheet(0);
        pending.append_rows(
            'session',
            ['pending-row-1', 'pending-row-2', 'pending-row-3'],
            { id: 'plain', format: { kind: 'none' } },
            1,
        );
        pending.set_cell('session', 'pending-row-3', 2, { value: '=A1' });
        expect(registry.formula_projection().pendingEdits[0].pendingRowIndex).toBe(2);

        pending.remove_rows('session', new Set(['pending-row-1']));

        expect(registry.formula_projection().pendingEdits).toMatchObject([{
            pendingRowId: 'pending-row-3',
            pendingRowIndex: 1,
            column: 2,
        }]);
    });

    it('keeps pending-row cut provenance stable when earlier pending rows move', () => {
        const { registry } = make_session_ref('session');
        const pending = registry.pending_rows_for_sheet(0);
        pending.install({ session_id: 'session' }, {
            formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
            appendedRows: [
                { id: 'earlier', cells: {}, formatTemplateId: 'plain', createdOrder: 1 },
                {
                    id: 'source',
                    cells: {},
                    formatTemplateId: 'plain',
                    createdOrder: 2,
                },
                {
                    id: 'destination',
                    cells: {
                        1: {
                            value: 'moved',
                            movedFrom: {
                                row: 11,
                                col: 0,
                                order: 7,
                                rowIdentity: { kind: 'pending', pendingRowId: 'source' },
                            },
                        },
                    },
                    formatTemplateId: 'plain',
                    createdOrder: 3,
                },
            ],
            tailRemovals: [],
            appendBasis: {
                sourceRowCount: 10,
                columnCount: 2,
                schemaFingerprint: 'schema',
            },
            conflicts: [],
        });
        expect(registry.formula_projection().moves).toEqual([{
            sheetIndex: 0,
            sourceRow: 11,
            sourceColumn: 0,
            destinationRow: 12,
            destinationColumn: 1,
            order: 7,
        }]);

        pending.remove_rows('session', new Set(['earlier']));
        expect(registry.formula_projection().moves).toEqual([{
            sheetIndex: 0,
            sourceRow: 10,
            sourceColumn: 0,
            destinationRow: 11,
            destinationColumn: 1,
            order: 7,
        }]);
    });

    it('omits pending-row moves until their physical start is known', () => {
        const { registry } = make_session_ref('session');
        const pending = registry.pending_rows_for_sheet(0);
        pending.append_rows(
            'session',
            ['source', 'destination'],
            { id: 'plain', format: { kind: 'none' } },
            1,
        );
        pending.set_cell('session', 'destination', 1, {
            value: 'moved',
            movedFrom: {
                row: 0,
                col: 0,
                order: 7,
                rowIdentity: { kind: 'pending', pendingRowId: 'source' },
            },
        });

        expect(registry.formula_projection().moves).toEqual([]);
        expect(registry.formula_projection([10]).moves).toEqual([{
            sheetIndex: 0,
            sourceRow: 10,
            sourceColumn: 0,
            destinationRow: 11,
            destinationColumn: 1,
            order: 7,
        }]);
    });

    it('keeps an earlier formula projection stable after a later edit', () => {
        const { registry } = make_session_ref('session');
        const store = registry.for_sheet(0);
        store.commit('session', '4:2', { value: 'first', base: 'old' });
        const first = registry.formula_projection();

        store.commit('session', '4:2', { value: 'second', base: 'old' });

        expect(first.edits).toEqual([{
            sheetIndex: 0,
            row: 4,
            column: 2,
            value: 'first',
            writesFormula: false,
        }]);
    });

    it('classifies formula-shaped rich text by the eventual writer rule', () => {
        const { registry } = make_session_ref('session');
        registry.for_sheet(0).commit('session', '0:0', {
            value: '=1+1',
            base: 'old',
            valueRuns: { runs: [{ text: '=1+1', style: { bold: true } }] },
        });

        expect(registry.formula_projection()).toMatchObject({
            hasFormulaEdits: false,
            edits: [{ value: '=1+1', writesFormula: false }],
        });
    });

    it('keeps link roots separate from value inputs and removes them on undo', () => {
        const { registry } = make_session_ref('session');
        const store = registry.for_sheet(0);
        store.commit('session', '0:0', { value: 'changed', base: 'old' });
        const before = registry.formula_projection();

        store.commit('session', '1:0', {
            value: 'same',
            base: 'same',
            valueRuns: { runs: [{ text: 'same', style: { bold: true } }] },
        });
        const after_runs = registry.formula_projection();
        expect(after_runs.coordinateRevision).toBeGreaterThan(before.coordinateRevision);
        expect(after_runs.calculationRevision).toBeGreaterThan(before.calculationRevision);
        expect(after_runs.edits[1]).toMatchObject({
            sheetIndex: 0,
            row: 1,
            column: 0,
            value: 'same',
            runs: [{ text: 'same', style: { bold: true } }],
        });

        store.commit('session', '2:0', {
            value: 'same',
            base: 'same',
            link: { kind: 'external', target: 'https://example.com' },
            baseLink: null,
        });
        const after = registry.formula_projection();

        expect(after.coordinateRevision).toBe(after_runs.coordinateRevision);
        expect(after.calculationRevision).toBe(after_runs.calculationRevision);
        expect(after.edits).toEqual(after_runs.edits);
        expect(after.links).toEqual([{ sheetIndex: 0, row: 2, column: 0 }]);
        expect(after.linkRevision).toBeGreaterThan(after_runs.linkRevision);
        store.remove('session', '2:0');
        expect(registry.formula_projection().links).toEqual([]);
    });

    it('keeps a resolved equal-value formula projected across file observation', () => {
        const { registry } = make_session_ref('session');
        const store = registry.for_sheet(0);
        store.install({ session_id: 'session' }, { '0:0': '=1' });
        store.resolve_pending_bases('session', () => ({ value: '=1' }));
        const resolved = registry.formula_projection();
        expect(resolved.edits).toEqual([{
            sheetIndex: 0,
            row: 0,
            column: 0,
            value: '=1',
            writesFormula: true,
        }]);

        store.observe_file_bases('session', new Map([['0:0', { value: '=2' }]]));
        const observed = registry.formula_projection();
        expect(observed.edits).toEqual(resolved.edits);
        expect(observed.calculationRevision).toBe(resolved.calculationRevision);
    });

    it('returns the same store for the same sheet across calls', () => {
        const { registry } = make_session_ref('session');

        const first = registry.for_sheet(0);
        first.commit('session', '0:0', { value: 'typed', base: 'A' });

        // Memoization is the hoisting guarantee: if a re-render (or a
        // generation-keyed remount) got a fresh store, the edits would be gone.
        expect(registry.for_sheet(0)).toBe(first);
        expect(registry.for_sheet(0).get('0:0'))
            .toEqual({ value: 'typed', base: 'A' });
    });

    it('gives each sheet its own store and key space', () => {
        const { registry } = make_session_ref('s');

        registry.for_sheet(0).commit('s', '0:0', { value: 'people', base: 'A' });
        registry.for_sheet(1).commit('s', '0:0', { value: 'stock', base: 'B' });

        // Same `row:col` key, different sheets — the whole point of the registry
        // is that these never alias.
        expect(registry.for_sheet(0).get('0:0'))
            .toEqual({ value: 'people', base: 'A' });
        expect(registry.for_sheet(1).get('0:0'))
            .toEqual({ value: 'stock', base: 'B' });
    });

    it('stamps a store with the session current at its creation', () => {
        const { registry } = make_session_ref('live-session');

        const store = registry.for_sheet(2);

        expect(store.identity()).toEqual({ session_id: 'live-session' });
        // The stamp is a write fence, so it must hold from the first render on.
        store.commit('some-other-writer', '0:0', { value: 'x', base: 'y' });
        expect(store.size()).toBe(0);
    });

    it('a session move re-stamps new stores only, until adopt_session', () => {
        const { ref, registry } = make_session_ref('old');
        const before = registry.for_sheet(0);

        ref.current = 'new';

        // The existing store keeps its stamp until adopt_session: until the
        // render under the new id commits, the on-screen grid is still the old
        // session's, and its unmount-time folds must still land.
        expect(before.identity()).toEqual({ session_id: 'old' });
        before.commit('old', '0:0', { value: 'late fold', base: 'a' });
        expect(before.size()).toBe(1);
        // A store built after the move is fenced onto the new session at once.
        expect(registry.for_sheet(1).identity()).toEqual({ session_id: 'new' });
    });

    it('reconcile_sheets carries every store to where its sheet went, dropping unretained deletions', () => {
        const { registry } = make_session_ref('s');
        const people = registry.for_sheet(0);
        people.commit('s', '0:0', { value: 'people', base: 'a' });
        const stock = registry.for_sheet(1);
        stock.commit('s', '0:0', { value: 'stock', base: 'b' });
        registry.for_sheet(2).commit('s', '0:0', { value: 'gone', base: 'c' });

        // A reorder swapped sheets 0 and 1 and deleted sheet 2.
        registry.reconcile_sheets(
            [
                { name: 'People', worksheetId: '1' },
                { name: 'Stock', worksheetId: '2' },
                { name: 'Gone', worksheetId: '3' },
            ],
            [
                { name: 'Stock', worksheetId: '2' },
                { name: 'People', worksheetId: '1' },
            ],
            () => false,
        );

        // Same store objects at their new indices, edits intact — the session is
        // workbook-scoped, so *every* sheet's edits must follow their sheet, not
        // just the pointer sheet's. Object identity survives the move: install
        // notifies through it.
        expect(registry.for_sheet(1)).toBe(people);
        expect(registry.for_sheet(1).get('0:0'))
            .toEqual({ value: 'people', base: 'a' });
        expect(registry.for_sheet(0)).toBe(stock);
        expect(registry.for_sheet(0).get('0:0'))
            .toEqual({ value: 'stock', base: 'b' });
        // The deleted sheet's store went with it.
        expect(registry.for_sheet(2).size()).toBe(0);
    });

    it('retains and republishes live stores that follow a worksheet reorder', () => {
        const { registry } = make_session_ref('s');
        const people = registry.for_sheet(0);
        people.commit('s', '0:0', { value: 'draft', base: 'a' });

        const result = registry.reconcile_sheets(
            [
                { name: 'People', worksheetId: '1' },
                { name: 'Stock', worksheetId: '2' },
            ],
            [
                { name: 'Stock', worksheetId: '2' },
                { name: 'People', worksheetId: '1' },
            ],
            (_target, store) => store.size() > 0,
        );

        expect(registry.for_sheet(1)).toBe(people);
        expect(result.locallyRetainedIndices).toEqual(new Set([1]));
        expect(result.retryPublications).toEqual([{
            target: { sheetIndex: 1, sheetName: 'People', worksheetId: '1' },
            store: people,
        }]);
    });

    it('uses the shared first-match policy when worksheet IDs collide', () => {
        const { registry } = make_session_ref('s');
        const store = registry.for_sheet(0);
        store.commit('s', '0:0', { value: 'draft', base: 'a' });

        registry.reconcile_sheets(
            [{ name: 'Original', worksheetId: 'duplicate' }],
            [
                { name: 'First', worksheetId: 'duplicate' },
                { name: 'Second', worksheetId: 'duplicate' },
            ],
            () => true,
        );

        expect(registry.for_sheet(0)).toBe(store);
        expect(registry.for_sheet(1)).not.toBe(store);
    });

    it('parks rather than drops a store that collides with a reattached store', () => {
        const { registry } = make_session_ref('s');
        const parked = registry.for_sheet(0);
        parked.commit('s', '0:0', { value: 'old', base: 'a' });
        registry.reconcile_sheets([{ name: 'Data' }], [], () => true);

        const live = registry.for_sheet(0);
        live.commit('s', '0:0', { value: 'new', base: 'a' });
        registry.reconcile_sheets(
            [{ name: 'Data' }],
            [{ name: 'Data' }],
            () => true,
        );

        const publications = [...registry.publication_entries([{ name: 'Data' }])];
        expect(publications).toHaveLength(2);
        expect(publications.map(({ store }) => store)).toContain(parked);
        expect(publications.map(({ store }) => store)).toContain(live);
        expect(publications.filter(({ parked }) => parked)).toHaveLength(1);
    });

    it('preflights immutable dirty live worksheet payloads deterministically', () => {
        const { registry } = make_session_ref('s');
        const later = registry.for_sheet(2);
        later.commit('s', '2:0', { value: 'live two', base: 'old two' });
        const live = registry.for_sheet(0);
        live.commit('s', '1:1', { value: 'live zero', base: 'live old' });
        registry.for_sheet(1); // clean stores are excluded

        const collected = registry.collect_dirty_worksheets([
            { name: 'Live Zero', worksheetId: 'live-0' },
            { name: 'Clean' },
            { name: 'Live Two' },
        ]);

        expect(collected).toEqual({
            status: 'ready',
            worksheets: [
                {
                    target: { sheetIndex: 0, sheetName: 'Live Zero', worksheetId: 'live-0' },
                    edits: { '1:1': 'live zero' },
                    dirtyEdits: { '1:1': { value: 'live zero', base: 'live old' } },
                },
                {
                    target: { sheetIndex: 2, sheetName: 'Live Two' },
                    edits: { '2:0': 'live two' },
                    dirtyEdits: { '2:0': { value: 'live two', base: 'old two' } },
                },
            ],
        });
        expect(Object.isFrozen(collected)).toBe(true);
        expect(collected.status).toBe('ready');
        if (collected.status !== 'ready') throw new Error('expected ready');
        expect(Object.isFrozen(collected.worksheets)).toBe(true);
        expect(Object.isFrozen(collected.worksheets[0])).toBe(true);
        expect(Object.isFrozen(collected.worksheets[0].target)).toBe(true);
        expect(Object.isFrozen(collected.worksheets[0].edits)).toBe(true);
        expect(Object.isFrozen(collected.worksheets[0].dirtyEdits)).toBe(true);
        expect(Object.isFrozen(collected.worksheets[0].dirtyEdits['1:1'])).toBe(true);

        live.commit('s', '1:1', { value: 'changed later', base: 'live old' });
        expect(collected.worksheets[0].edits['1:1']).toBe('live zero');
        expect(collected.worksheets[0].dirtyEdits['1:1'].value).toBe('live zero');
    });

    it('blocks the whole save when any dirty live worksheet has unresolved bases', () => {
        const { registry } = make_session_ref('s');
        registry.for_sheet(0).commit('s', '0:0', { value: 'ready', base: 'old' });
        registry.for_sheet(1).replace('s', {
            '1:0': { value: 'pending', base: '', base_pending: true },
        });

        expect(registry.collect_dirty_worksheets([
            { name: 'Ready' },
            { name: 'Pending', worksheetId: 'pending-id' },
        ])).toEqual({
            status: 'blocked',
            reason: 'unresolvedBases',
            targets: [{ sheetIndex: 1, sheetName: 'Pending', worksheetId: 'pending-id' }],
        });
    });

    it('blocks the whole save when a removed worksheet still has dirty parked edits', () => {
        const { registry } = make_session_ref('s');
        registry.for_sheet(0).commit('s', '0:0', { value: 'parked', base: 'old' });
        registry.reconcile_sheets([{ name: 'Removed', worksheetId: 'gone' }], [], () => true);
        registry.for_sheet(0).commit('s', '1:0', { value: 'live', base: 'old' });

        expect(registry.collect_dirty_worksheets([{ name: 'Live' }])).toEqual({
            status: 'blocked',
            reason: 'parkedEdits',
            targets: [{ sheetIndex: 0, sheetName: 'Removed', worksheetId: 'gone' }],
        });
    });

    it('reports dirty state across live and parked worksheet stores', () => {
        const { registry } = make_session_ref('s');
        expect(registry.has_dirty_entries()).toBe(false);

        const live = registry.for_sheet(0);
        live.commit('s', '0:0', { value: 'live', base: 'old' });
        expect(registry.has_dirty_entries()).toBe(true);

        live.clear('s');
        expect(registry.has_dirty_entries()).toBe(false);
        live.commit('s', '0:0', { value: 'parked', base: 'old' });
        registry.reconcile_sheets([{ name: 'Removed' }], [], () => true);
        expect(registry.has_dirty_entries()).toBe(true);

        registry.retire_parked();
        expect(registry.has_dirty_entries()).toBe(false);
    });

    it('treats a blank Pending Appended Row as dirty and includes it in save preflight', () => {
        const { registry } = make_session_ref('s');
        registry.pending_rows_for_sheet(1).append_rows(
            's',
            ['pending-row-1'],
            { id: 'plain', format: { kind: 'none' } },
            1,
        );

        expect(registry.has_dirty_entries()).toBe(true);
        expect(registry.collect_dirty_worksheets([
            { name: 'Source' },
            { name: 'Append', worksheetId: 'sheet-2' },
        ])).toEqual({
            status: 'ready',
            worksheets: [{
                target: { sheetIndex: 1, sheetName: 'Append', worksheetId: 'sheet-2' },
                edits: {},
                dirtyEdits: {},
                structuralChanges: {
                    formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
                    appendedRows: [{
                        id: 'pending-row-1',
                        cells: {},
                        formatTemplateId: 'plain',
                        createdOrder: 1,
                    }],
                    tailRemovals: [],
                    conflicts: [],
                },
            }],
        });
    });

    it('stages structural rows in the workbook discard transaction', () => {
        const { registry } = make_session_ref('s');
        registry.pending_rows_for_sheet(0).append_rows(
            's',
            ['pending-row-1'],
            { id: 'plain', format: { kind: 'none' } },
            1,
        );
        const staged = registry.stage_discard('s', [{ name: 'Data' }]);
        expect(staged?.structuralWorksheets?.[0]).toMatchObject({
            target: { sheetIndex: 0, sheetName: 'Data' },
            changes: { appendedRows: [{ id: 'pending-row-1' }] },
        });
        expect(registry.has_dirty_entries()).toBe(true);
        expect(staged?.mutations.every((mutation) => mutation.valid())).toBe(true);
        staged?.mutations.forEach((mutation) => mutation.commit());
        staged?.mutations.forEach((mutation) => mutation.notify());
        expect(registry.has_dirty_entries()).toBe(false);
    });

    it('replace_document drops every store', () => {
        const { registry } = make_session_ref('s');
        registry.for_sheet(0).commit('s', '0:0', { value: 'old file', base: 'a' });
        registry.for_sheet(1).commit('s', '0:0', { value: 'old file', base: 'b' });

        registry.replace_document();

        // A different document replaced this one; a surviving store would be
        // another file's edits waiting to leak through an index collision.
        expect(registry.for_sheet(0).size()).toBe(0);
        expect(registry.for_sheet(1).size()).toBe(0);
    });

    it('clear_all empties every store but keeps their identities', () => {
        const { registry } = make_session_ref('s');
        const first = registry.for_sheet(0);
        first.commit('s', '0:0', { value: 'x', base: 'a' });
        const second = registry.for_sheet(1);
        second.commit('s', '0:0', { value: 'y', base: 'b' });

        registry.clear_all('s');

        // A discard ends the workbook-scoped session: every sheet's local edits
        // go at once, but the store objects survive — mounted grids subscribe
        // through them.
        expect(registry.for_sheet(0)).toBe(first);
        expect(registry.for_sheet(1)).toBe(second);
        expect(first.size()).toBe(0);
        expect(second.size()).toBe(0);
    });

    describe('stage_discard', () => {
        const SHEETS = [
            { name: 'People', worksheetId: '1' },
            { name: 'Stock', worksheetId: '2' },
        ];

        it('snapshots every sheet\'s edits and empties them at the commit', () => {
            const { registry } = make_session_ref('s');
            registry.for_sheet(0).commit('s', '0:0', { value: 'x', base: 'a' });
            registry.for_sheet(1).commit('s', '3:4', { value: 'y', base: 'b' });

            const staged = registry.stage_discard('s', SHEETS)!;
            // Nothing has moved: the caller still has the history recording to
            // stage and validate.
            expect(registry.for_sheet(0).size()).toBe(1);

            expect(staged.worksheets.map((sheet) => [
                sheet.target.sheetName,
                [...sheet.entries.keys()],
            ])).toEqual([['People', ['0:0']], ['Stock', ['3:4']]]);

            for (const mutation of staged.mutations) mutation.commit();
            expect(registry.for_sheet(0).size()).toBe(0);
            expect(registry.for_sheet(1).size()).toBe(0);
        });

        it('omits a clean sheet from the snapshot but still stages it', () => {
            const { registry } = make_session_ref('s');
            registry.for_sheet(0).commit('s', '0:0', { value: 'x', base: 'a' });
            registry.for_sheet(1);

            const staged = registry.stage_discard('s', SHEETS)!;

            expect(staged.worksheets).toHaveLength(1);
            expect(staged.mutations).toHaveLength(2);
        });

        it('records the whole worksheet target, never a bare index', () => {
            const { registry } = make_session_ref('s');
            registry.for_sheet(1).commit('s', '0:0', { value: 'y', base: 'b' });

            const staged = registry.stage_discard('s', SHEETS)!;

            expect(staged.worksheets[0].target)
                .toEqual({ sheetIndex: 1, sheetName: 'Stock', worksheetId: '2' });
        });

        it('empties a store whose sheet is gone without naming it in history', () => {
            // A discard empties everything, but a store with no sheet left has no
            // identity an undo could be authorized against.
            const { registry } = make_session_ref('s');
            registry.for_sheet(0).commit('s', '0:0', { value: 'x', base: 'a' });
            registry.for_sheet(5).commit('s', '0:0', { value: 'orphan', base: 'b' });

            const staged = registry.stage_discard('s', SHEETS)!;

            expect(staged.worksheets.map((sheet) => sheet.target.sheetName)).toEqual(['People']);
            for (const mutation of staged.mutations) mutation.commit();
            expect(registry.for_sheet(5).size()).toBe(0);
        });

        it('stages nothing at all when a store refuses', () => {
            // One gesture: emptying the sheets that would still take it leaves
            // half a session.
            const { registry } = make_session_ref('s');
            const store = registry.for_sheet(0);
            store.commit('s', '0:0', { value: 'x', base: 'a' });

            expect(registry.stage_discard('stale', SHEETS)).toBeUndefined();
            expect(store.size()).toBe(1);
        });

        it('hands back a snapshot the commit cannot empty under it', () => {
            // `snapshot()` returns the store's own map by reference, so this holds
            // only because every mutator REPLACES the map rather than mutating it.
            // If one ever cleared in place, the discard would record an empty
            // gesture and the edits would be unrecoverable.
            const { registry } = make_session_ref('s');
            registry.for_sheet(0).commit('s', '0:0', { value: 'x', base: 'a' });

            const staged = registry.stage_discard('s', SHEETS)!;
            for (const mutation of staged.mutations) mutation.commit();

            expect([...staged.worksheets[0].entries.entries()])
                .toEqual([['0:0', { value: 'x', base: 'a' }]]);
        });

        it('reports a snapshot taken at the instant it fixed the state', () => {
            // The reason snapshot and stage are one call. A keystroke landing
            // between them would be missing from the recorded action, so undoing
            // the discard would restore everything except the user's last edit —
            // and the store's own valid() could not catch it, having been taken
            // against a state that already included it.
            const { registry } = make_session_ref('s');
            const store = registry.for_sheet(0);
            store.commit('s', '0:0', { value: 'x', base: 'a' });

            const staged = registry.stage_discard('s', SHEETS)!;
            store.commit('s', '9:9', { value: 'meanwhile', base: 'c' });

            expect([...staged.worksheets[0].entries.keys()]).toEqual(['0:0']);
            // And the staging is invalid, so the caller abandons rather than
            // discarding an edit it never recorded.
            expect(staged.mutations.every((mutation) => mutation.valid())).toBe(false);
        });
    });

    it('clear_all respects the session fence', () => {
        const { registry } = make_session_ref('s');
        const store = registry.for_sheet(0);
        store.commit('s', '0:0', { value: 'x', base: 'a' });

        registry.clear_all('someone-else');

        // A clear from a stale writer is dropped by each store's own fence.
        expect(store.size()).toBe(1);
    });

    it('adopt_session re-stamps every existing store, including clean ones', () => {
        const { ref, registry } = make_session_ref('old');
        const dirty = registry.for_sheet(0);
        dirty.commit('old', '0:0', { value: 'x', base: 'a' });
        const clean = registry.for_sheet(1);

        ref.current = 'new';
        registry.adopt_session();

        // The clean store matters most: it was never written to under the old
        // session, but leaving it stamped 'old' would fence off the first write
        // it does receive under 'new'.
        expect(clean.identity()).toEqual({ session_id: 'new' });
        clean.commit('new', '0:0', { value: 'now writable', base: 'b' });
        expect(clean.size()).toBe(1);
        // And the dirty store's edits survive the re-stamp.
        expect(dirty.get('0:0')).toEqual({ value: 'x', base: 'a' });
    });
});

describe('sheetId renumbered by another writer', () => {
    it('parks a store whose worksheet ID moved to a differently named sheet', () => {
        // openpyxl moved Costs in front and renumbered: Costs is ID 1 now.
        const { registry } = make_session_ref('s');
        const sales = registry.for_sheet(0);
        sales.commit('s', '1:0', { value: 'Feb', base: 'Jan' });

        const id = worksheet_identity_key;
        registry.reconcile_sheets(
            [{ name: 'Sales', worksheetId: id('1', 'Sales') }, { name: 'Costs', worksheetId: id('2', 'Costs') }],
            [{ name: 'Costs', worksheetId: id('1', 'Costs') }, { name: 'Sales', worksheetId: id('2', 'Sales') }],
            (_target, store) => store.size() > 0,
        );

        const sheets = [{ name: 'Costs', worksheetId: id('1', 'Costs') }, { name: 'Sales', worksheetId: id('2', 'Sales') }];
        const entries = [...registry.publication_entries(sheets)]
            .filter(({ store }) => store.size() > 0);
        expect(entries).toEqual([{
            target: { sheetIndex: 0, sheetName: 'Sales', worksheetId: id('1', 'Sales') },
            store: sales,
            parked: true,
        }]);
        expect(registry.for_sheet(0)).not.toBe(sales);
        expect(registry.for_sheet(1)).not.toBe(sales);
    });
});

describe('edit session registry: known stored kinds across reshaping', () => {
    const receipt_entry = { value: '', base: '42', baseKind: 'n' as const };
    function remembering() {
        const registry = create_edit_session_registry(() => 'session');
        const store = registry.for_sheet(0);
        store.install({ session_id: 'session' }, { '3:0': receipt_entry, '5:1': receipt_entry });
        store.remove('session', '3:0');
        store.remove('session', '5:1');
        expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 'n' });
        return { registry, store };
    }

    it('distrusts them when the sheet\'s pending row or column layout changes, not for a width', () => {
        const { registry, store } = remembering();
        const pending = registry.pending_rows_for_sheet(0);
        const replace = (next: (before: PendingStructuralChanges) => PendingStructuralChanges) => {
            const before = pending.snapshot();
            const staged = pending.stage_replace('session', before, next(before))!;
            staged.commit();
            staged.notify();
        };
        replace((before) => ({ ...before, conflicts: [] }));
        expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 'n' });
        replace((before) => ({
            ...before,
            rowLayout: {
                runs: [{ kind: 'source', start: 0, count: 6 }],
                removedSourceRows: [{ start: 1, count: 1 }],
                discardedPendingRows: [],
            },
        }));
        expect(store.known_file_side('3:0')).toEqual({ unknown: true });
        expect(store.known_file_side('5:1')).toEqual({ unknown: true });
    });

    it('keeps them when a Pending Column is only resized or its layout rebuilt, not when columns move', () => {
        const registry = create_edit_session_registry(() => 'session');
        const store = registry.for_sheet(0);
        const pending = registry.pending_rows_for_sheet(0);
        const column = (id: string, createdOrder: number) => ({ id, header: '', cells: {}, format: { kind: 'none' as const }, createdOrder });
        expect(pending.install({ session_id: 'session' }, {
            columnLayout: {
                columns: [
                    { kind: 'source', sourceColumn: 0 },
                    { kind: 'pending', pendingColumnId: 'a' },
                    { kind: 'pending', pendingColumnId: 'b' },
                ],
                removedSourceColumns: [],
                discardedPendingColumns: [],
            },
            pendingColumns: [column('a', 1), column('b', 2)],
        })).toBe(true);
        store.install({ session_id: 'session' }, { '3:0': receipt_entry });
        store.remove('session', '3:0');
        expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 'n' });
        const replace = (next: (before: PendingStructuralChanges) => PendingStructuralChanges) => {
            const before = pending.snapshot();
            expect(commit_staged_transaction([pending.stage_replace('session', before, next(before))!])).toBe(true);
        };

        // A width, on new objects with the same coordinates.
        replace((before) => ({
            ...before,
            columnLayout: structuredClone(before.columnLayout),
            rowLayout: before.rowLayout === undefined ? undefined : structuredClone(before.rowLayout),
            pendingColumns: before.pendingColumns!.map((entry) => ({ ...entry, viewerWidth: 120 })),
        }));
        expect(pending.snapshot().pendingColumns![0]!.viewerWidth).toBe(120);
        expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 'n' });

        // The same Pending Columns in another order.
        replace((before) => ({ ...before, pendingColumns: [...before.pendingColumns!].reverse() }));
        expect(store.known_file_side('3:0')).toEqual({ unknown: true });
    });

    it('forgets one sheet\'s rows, one sheet, or every sheet', () => {
        const { registry, store } = remembering();
        registry.forget_known_file_sides(0, new Set([3]));
        expect(store.known_file_side('3:0')).toBeUndefined();
        expect(store.known_file_side('5:1')).toEqual({ value: '42', kind: 'n' });
        registry.forget_known_file_sides(1);
        expect(store.known_file_side('5:1')).toEqual({ value: '42', kind: 'n' });
        registry.forget_known_file_sides();
        expect(store.known_file_side('5:1')).toBeUndefined();
    });

    it('distrusts them for a sheet whose source changed shape, matched by identity, and all for another panel\'s Save', () => {
        const { registry, store } = remembering();
        const sheet = { name: 'People', worksheetId: 'p', sourceRowCount: 6, columnCount: 2 };
        distrust_known_file_sides_of_reshaped_sheets(registry, [sheet], [{ ...sheet, name: 'Renamed' }]);
        expect(store.known_file_side('3:0')).toEqual({ value: '42', kind: 'n' });
        distrust_known_file_sides_of_reshaped_sheets(registry, [sheet], [{ ...sheet, sourceRowCount: 5 }]);
        expect(store.known_file_side('3:0')).toEqual({ unknown: true });
        const other = remembering();
        distrust_known_file_sides_of_reshaped_sheets(other.registry, [sheet], [sheet], undefined, true);
        expect(other.store.known_file_side('3:0')).toEqual({ unknown: true });
        expect(other.store.known_file_side('5:1')).toEqual({ unknown: true });
        // A cell no kind was known for stays as it was.
        expect(other.store.known_file_side('2:0')).toBeUndefined();
    });

    it('forgets the rows a Save receipt appended or removed', () => {
        const { registry, store } = remembering();
        forget_known_file_sides_of_receipt_rows(registry, [{ name: 'People' }], {
            appendedRows: [{ sheetIndex: 0, sheetName: 'People', pendingRowId: 'r', sourceRow: 3, savedFingerprint: 'x' }],
            removedSourceRows: [],
        });
        expect(store.known_file_side('3:0')).toBeUndefined();
        expect(store.known_file_side('5:1')).toEqual({ value: '42', kind: 'n' });
        forget_known_file_sides_of_receipt_rows(registry, [{ name: 'People' }], {
            appendedRows: [],
            removedSourceRows: [{ sheetIndex: 0, sheetName: 'People', sourceRows: [5] }],
        });
        expect(store.known_file_side('5:1')).toBeUndefined();
    });
});

describe('which sheets a refresh may have moved', () => {
    const people = { name: 'People', worksheetId: 'p', sourceRowCount: 6, columnCount: 2 };

    it('exempts exactly this window\'s own Save on its own bytes, and nothing else', () => {
        const own = receipt_row_deltas([people], {
            appendedRows: [
                { sheetIndex: 0, sheetName: 'People', worksheetId: 'p', pendingRowId: 'a', sourceRow: 6, savedFingerprint: 'x' },
                { sheetIndex: 0, sheetName: 'People', worksheetId: 'p', pendingRowId: 'b', sourceRow: 7, savedFingerprint: 'x' },
            ],
            removedSourceRows: [{ sheetIndex: 0, sheetName: 'People', worksheetId: 'p', sourceRows: [5] }],
        });
        expect(own.get('id:p')).toBe(1);
        const grown = { ...people, sourceRowCount: 7 };
        expect(sheets_whose_cells_may_have_moved([people], [grown], own)).toEqual([]);
        expect(sheets_whose_cells_may_have_moved([people], [grown])).toEqual([0]);
        expect(sheets_whose_cells_may_have_moved([people], [{ ...people, sourceRowCount: 8 }], own)).toEqual([0]);
        expect(sheets_whose_cells_may_have_moved([people], [{ ...grown, columnCount: 3 }], own)).toEqual([0]);
        expect(sheets_whose_cells_may_have_moved([people], [people])).toEqual([]);
        expect(sheets_whose_cells_may_have_moved([people], [{ ...people, worksheetId: 'q' }])).toEqual([0]);
    });

    it('suspends a store: kinds and entries distrusted, removals remembered as unknown, none carried until resume', () => {
        const registry = create_edit_session_registry(() => 'session');
        const store = registry.for_sheet(0);
        const kind = { value: '', base: '42', baseKind: 'n' as const };
        store.install({ session_id: 'session' }, { '3:0': kind, '4:0': kind, '6:0': kind });
        store.remove('session', '3:0');
        const resume = registry.suspend_known_file_sides(0)!;
        expect(store.known_file_side('3:0')).toEqual({ unknown: true });
        store.reconcile({ session_id: 'session' }, { '3:0': { value: '81', base: '42' }, '4:0': kind });
        expect(store.get('3:0')!.baseKind).toBeUndefined();
        expect(store.get('3:0')!.fileKindUnknown).toBe(true);
        // Removed while the refresh may have moved it: its kind is not trusted.
        expect(store.known_file_side('6:0')).toEqual({ unknown: true });
        // An entry it held records a kind that may be another cell's now,
        // and the host's copy of it does not undo that.
        expect(store.get('4:0')!.fileKindUnknown).toBe(true);
        resume();
        expect(store.known_file_side('4:0')).toEqual({ unknown: true });
        expect(registry.suspend_known_file_sides(1)).toBeUndefined();
        store.remove('session', '3:0');
        store.install({ session_id: 'session' }, { '5:0': kind });
        store.remove('session', '5:0');
        expect(store.known_file_side('5:0')).toEqual({ value: '42', kind: 'n' });
    });
});

describe('refresh_may_move_every_sheet', () => {
    const refresh = {
        presentation: 'refresh' as const, reason: 'fileReload', sourceGeneration: 5,
        identity: { sourceBasis: { physicalRevision: 2 } },
    };
    const applied = (sourceGeneration: number, physicalRevision = 2) => ({ sourceGeneration, physicalRevision });
    it('holds for new bytes this window did not prove its own, whatever their shape or label', () => {
        expect(refresh_may_move_every_sheet(refresh, applied(4))).toBe(true);
        // This window's own Save, named and matched to its receipt.
        expect(refresh_may_move_every_sheet(refresh, applied(4, 1), new Map([['id:p', 1]]))).toBe(false);
        // No new bytes: a state or projection delivery.
        expect(refresh_may_move_every_sheet(refresh, applied(5))).toBe(false);
        expect(refresh_may_move_every_sheet({ ...refresh, reason: 'excelHeader' }, applied(4))).toBe(false);
        // A header-row snapshot that replaced an unapplied reload carries its bytes.
        expect(refresh_may_move_every_sheet({ ...refresh, reason: 'excelHeader' }, applied(4, 1))).toBe(true);
        expect(refresh_may_move_every_sheet(refresh, applied(5, 1))).toBe(true);
        // Another panel's Save, even with no new source generation.
        expect(refresh_may_move_every_sheet({ ...refresh, foreignSave: true }, applied(5))).toBe(true);
        expect(refresh_may_move_every_sheet({ ...refresh, presentation: 'initial' }, applied(4, 1))).toBe(false);
    });
});

describe('own_save_deltas_for_refresh', () => {
    const held = { saveRequestId: 'save-1', sourceGeneration: 4, deltas: new Map([['id:p', 1]]) };

    it('answers the first new-source delivery only, and only with its own Save named', () => {
        expect(own_save_deltas_for_refresh(held, { sourceGeneration: 4, savedRequest: 'save-1' })).toEqual({ held });
        expect(own_save_deltas_for_refresh(held, { sourceGeneration: 5, savedRequest: 'save-1' })).toEqual({ deltas: held.deltas });
        expect(own_save_deltas_for_refresh(held, { sourceGeneration: 5 })).toEqual({});
        expect(own_save_deltas_for_refresh(held, { sourceGeneration: 5, savedRequest: 'save-0' })).toEqual({});
        // Spent: a later delivery naming the same Save has nothing to match.
        expect(own_save_deltas_for_refresh(undefined, { sourceGeneration: 6, savedRequest: 'save-1' })).toEqual({});
    });
});
