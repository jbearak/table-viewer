import { describe, expect, it } from 'vitest';
import { validate_dirty_bases } from '../csv-base-validation';
import { replay_cell_matches, replay_entry_keeping_observed_kind } from '../history-replay-durable-model';
import { dirty_entry_with_observed_file_base, UNKNOWN_FILE_KIND, type CsvDirtyEntry, type StoredCellKind } from '../types';
import {
    absent_overlay,
    build_cell_history_delta,
    history_value,
    overlay_state_from_dirty_entry,
} from '../webview/history-cell-state-model';
import { create_edit_session_store } from '../webview/edit-session-store';
import { plan_history_replay } from '../webview/history-replay-model';
import { wire_overlay_from_cell_overlay_state } from '../webview/history-replay-wire-model';

/**
 * Undo and Redo of a cell whose durable entry knows how the file stores the
 * text it shows, as the host commits them: the replayed entry keeps that kind
 * while the file still shows that text, whether the durable entry holds it on
 * its observed side or (after the observation became its base) on its base.
 */
describe('stored kinds through Undo and Redo replays', () => {
    const key = '3:0';
    const link = { kind: 'external' as const, target: 'https://example.com/' };
    const worksheet = { sheetIndex: 0, sheetName: 'People', worksheetId: 'people' };
    const persisted = history_value('73');
    /** Save's verdict on `entry` when the file shows 73 stored as `kind`. */
    const save = (entry: CsvDirtyEntry, kind: StoredCellKind) => validate_dirty_bases(
        { [key]: entry }, 4, () => '73', undefined, () => null, () => kind,
    ).type;
    const overlay = (entry: CsvDirtyEntry) => overlay_state_from_dirty_entry(entry);
    /** The entry the host commits for one replay of `delta` over `durable`. */
    const replay = (
        delta: NonNullable<ReturnType<typeof build_cell_history_delta>>,
        direction: 'undo' | 'redo',
        durable: CsvDirtyEntry,
    ): CsvDirtyEntry => {
        expect(replay_cell_matches({ [key]: durable }, {
            sheetIndex: 0, sourceRow: 3, sourceColumn: 0,
            overlay: wire_overlay_from_cell_overlay_state(overlay(durable)),
            persisted, persistedHyperlink: null,
        })).toBe(true);
        const plan = plan_history_replay({ label: 'Edit cell', changes: [{ kind: 'cell', delta }] }, direction, () => ({
            overlay: overlay(durable), persisted, persistedHyperlink: null,
        }));
        if (plan.kind !== 'plan') throw new Error(`${direction} refused`);
        return replay_entry_keeping_observed_kind(
            durable, plan.writes[0].entry as CsvDirtyEntry, persisted, null,
        ) as CsvDirtyEntry;
    };

    it('keeps an acknowledged text the user reverted to through Undo and Redo of that revert', () => {
        // Base 42 stored as a number; the user acknowledged the file's text
        // "73", then put the value back to 73 with a link pending.
        const before: CsvDirtyEntry = {
            value: '81', base: '42', baseKind: 'n', formattingKnown: true, link, baseLink: null,
            observedBase: { value: '73', link: null, kind: 't' },
        };
        const reverted = dirty_entry_with_observed_file_base(
            { value: '73', base: '73', link, baseLink: null },
            before.observedBase!,
        );
        expect(reverted.baseKind).toBe('t');
        const delta = build_cell_history_delta({
            worksheet, sourceRow: 3, sourceColumn: 0,
            before: overlay(before), after: overlay(reverted),
            persistedValue: persisted, persistedHyperlink: null,
        })!;
        let durable = reverted;
        for (const direction of ['undo', 'redo', 'undo'] as const) {
            durable = replay(delta, direction, durable);
            // The file is unchanged: Save goes through. A number again: Save says so.
            expect(save(durable, 't'), direction).toBe('valid');
            expect(save(durable, 'n'), direction).toBe('conflicts');
        }
    });

    it('keeps an acknowledged kind that became the base when Undo restores an edit without one', () => {
        const external = { kind: 'external' as const, target: 'https://outside.example/' };
        // Typed over an acknowledged text "73"; the base itself has no kind.
        const before: CsvDirtyEntry = {
            value: '81', base: '73', formattingKnown: true, link, baseLink: null,
            observedBase: { value: '73', link: external, kind: 't' },
        };
        const after: CsvDirtyEntry = { ...before, value: '82' };
        const delta = build_cell_history_delta({
            worksheet, sourceRow: 3, sourceColumn: 0,
            before: overlay(before), after: overlay(after),
            persistedValue: persisted, persistedHyperlink: external,
        })!;
        // A reload shows the outside link gone: the observation becomes the base.
        const current = dirty_entry_with_observed_file_base(after, { value: '73', link: null, kind: 't' });
        expect(current).toMatchObject({ value: '82', base: '73', baseKind: 't' });
        expect(current.observedBase).toBeUndefined();
        const undone = replay(delta, 'undo', current);
        expect(undone.value).toBe('81');
        expect(save(undone, 't')).toBe('valid');
        expect(save(undone, 'n')).toBe('conflicts');
    });
});

/**
 * Sol r25 S2, at the planner: a replay that clears the cell (Redo of the
 * typing) and the replay that brings the entry back (Undo again) meet only
 * in the edit-session store, which keeps the removed entry's file side.
 */
describe('a stored kind across a replay that clears the cell', () => {
    it('restores the acknowledged kind when Undo follows Redo', () => {
        const key = '3:0';
        const persisted = history_value('42');
        const worksheet = { sheetIndex: 0, sheetName: 'People', worksheetId: 'people' };
        // Undo of a saved typing left a clear over the receipt's number 42.
        const undone_typing: CsvDirtyEntry = { value: '', base: '42', baseKind: 'n', formattingKnown: true };
        const delta = build_cell_history_delta({
            worksheet, sourceRow: 3, sourceColumn: 0,
            before: overlay_state_from_dirty_entry(undone_typing),
            after: absent_overlay(),
            persistedValue: persisted, persistedHyperlink: null,
        })!;
        const action = { label: 'Edit cell', changes: [{ kind: 'cell' as const, delta }] };
        const save = (entry: CsvDirtyEntry, kind: StoredCellKind) =>
            validate_dirty_bases({ [key]: entry }, 4, () => '42', undefined, () => null, () => kind).type;
        // Another program stored the text "42"; the user accepted that.
        const acknowledged = dirty_entry_with_observed_file_base(undone_typing, { value: '42', kind: 't' });
        const store = create_edit_session_store({ session_id: 's' }, { [key]: acknowledged });
        const replay = (direction: 'undo' | 'redo') => {
            const durable = store.get(key);
            const plan = plan_history_replay(action, direction, () => ({
                overlay: durable === undefined ? absent_overlay() : overlay_state_from_dirty_entry(durable),
                persisted,
                persistedHyperlink: null,
                ...(durable === undefined ? { knownFileSide: store.known_file_side(key) } : {}),
            }));
            if (plan.kind !== 'plan') throw new Error(`Replay refused: ${plan.reason}`);
            const entry = replay_entry_keeping_observed_kind(durable, plan.writes[0].entry ?? null, persisted, null);
            store.stage_writes('s', [{ key, entry: entry === null ? undefined : entry as CsvDirtyEntry }], true)!.commit();
            return store.get(key);
        };
        expect(replay('redo')).toBeUndefined();
        const restored = replay('undo')!;
        expect(restored.value).toBe('');
        expect({ sameFile: save(restored, 't'), changedBack: save(restored, 'n') })
            .toEqual({ sameFile: 'valid', changedBack: 'conflicts' });
    });
});

describe('a kind not trusted across a replay that touches one cell twice', () => {
    it('stays on the entry each step writes', () => {
        const persisted = history_value('42');
        const worksheet = { sheetIndex: 0, sheetName: 'People', worksheetId: 'people' };
        const entry = (value: string): CsvDirtyEntry => ({ value, base: '42', formattingKnown: true });
        const step = (before: ReturnType<typeof absent_overlay> | ReturnType<typeof overlay_state_from_dirty_entry>, value: string) =>
            build_cell_history_delta({
                worksheet, sourceRow: 3, sourceColumn: 0,
                before, after: overlay_state_from_dirty_entry(entry(value)),
                persistedValue: persisted, persistedHyperlink: null,
            })!;
        // One gesture: the cell to 81, then to 82 (a paste over its own source, say).
        const action = {
            label: 'Paste',
            changes: [
                { kind: 'cell' as const, delta: step(absent_overlay(), '81') },
                { kind: 'cell' as const, delta: step(overlay_state_from_dirty_entry(entry('81')), '82') },
            ],
        };
        const plan = plan_history_replay(action, 'redo', () => ({
            overlay: absent_overlay(), persisted, persistedHyperlink: null, knownFileSide: UNKNOWN_FILE_KIND,
        }));
        if (plan.kind !== 'plan') throw new Error(`Replay refused: ${plan.reason}`);
        expect(plan.writes.map((write) => write.entry?.value)).toEqual(['81', '82']);
        expect(plan.writes.map((write) => write.entry?.fileKindUnknown)).toEqual([true, true]);
    });
});
