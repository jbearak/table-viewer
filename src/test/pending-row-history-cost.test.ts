import { describe, expect, it, vi } from 'vitest';
import * as pending_changes from '../pending-changes';
import type { PendingAppendedRow } from '../pending-changes';
import type { WorksheetTarget } from '../types';
import { plan_pending_row_history_replay } from '../webview/pending-row-history';
import type { HistoryAction } from '../webview/history-stack-model';

const validations = vi.hoisted(() => ({ count: 0 }));

vi.mock('../pending-changes', async (load) => {
    const actual = await load<typeof import('../pending-changes')>();
    return {
        ...actual,
        own_pending_structural_changes: (
            ...args: Parameters<typeof actual.own_pending_structural_changes>
        ) => {
            validations.count += 1;
            return actual.own_pending_structural_changes(...args);
        },
    };
});

const worksheet: WorksheetTarget = { sheetIndex: 0, sheetName: 'Data', worksheetId: 'rId1' };
const template = { id: 'plain', format: { kind: 'none' as const } };

function pasted_rows(count: number): PendingAppendedRow[] {
    return Array.from({ length: count }, (_, index) => ({
        id: `row-${index}`,
        createdOrder: index + 1,
        formatTemplateId: template.id,
        cells: { 0: { value: `item ${index}`, valueEditOrder: index + 1 } },
    }));
}

describe('pending-row history replay cost', () => {
    it('validates a pasted run of appended rows once, not once per row', () => {
        const empty = pending_changes.own_pending_structural_changes({});
        const filled = pending_changes.own_pending_structural_changes({
            formatTemplates: [template],
            appendedRows: pasted_rows(200),
        });
        const rows = pending_changes.pending_rows(filled);
        const action: HistoryAction = {
            label: 'Paste',
            changes: rows.map((row, index) => ({
                kind: 'rowAppend' as const,
                delta: {
                    worksheet,
                    pendingRowId: row.id,
                    before: null,
                    after: row,
                    beforeIndex: null,
                    afterIndex: index,
                    formatTemplates: [template],
                },
            })),
        };

        validations.count = 0;
        const undone = plan_pending_row_history_replay(action, 'undo', () => filled);
        expect(undone.kind).toBe('plan');
        if (undone.kind !== 'plan') return;
        expect(undone.plans[0].next.appendedRows ?? []).toEqual([]);
        expect(validations.count).toBe(1);

        validations.count = 0;
        const redone = plan_pending_row_history_replay(action, 'redo', () => empty);
        expect(redone.kind).toBe('plan');
        if (redone.kind !== 'plan') return;
        expect(redone.plans[0].next.appendedRows).toEqual(rows);
        expect(validations.count).toBe(1);
    });

    it('validates a saved paste\'s tail removals once, not once per row', () => {
        const removals = Array.from({ length: 200 }, (_, index) => ({
            appendHistoryId: `row-${index}`,
            sourceRow: 2 + index,
            savedFingerprint: `fingerprint-${index}`,
            savedRow: { cells: {}, format: template.format },
        }));
        const action: HistoryAction = {
            label: 'Paste',
            changes: removals.map((removal) => ({
                kind: 'tailRemoval' as const,
                delta: {
                    worksheet,
                    appendHistoryId: removal.appendHistoryId,
                    before: removal,
                    after: null,
                    beforeIndex: null,
                    afterIndex: null,
                },
            })),
        };
        const empty = pending_changes.own_pending_structural_changes({});

        validations.count = 0;
        const undone = plan_pending_row_history_replay(action, 'undo', () => empty);
        expect(undone.kind).toBe('plan');
        if (undone.kind !== 'plan') return;
        expect(undone.plans[0].next.tailRemovals).toHaveLength(200);
        expect(validations.count).toBe(1);
    });
});
