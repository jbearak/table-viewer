// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, onTestFinished } from 'vitest';
import { cell_edit_base } from '../cell-edit-model';
import { parse_xlsx } from '../parse-xlsx';
import { write_xlsx_cell_edits } from '../xlsx-package';
import { collect_save_payload } from '../webview/csv-save-model';
import { history_value, overlay_state_from_dirty_entry } from '../webview/history-cell-state-model';
import { plan_history_replay } from '../webview/history-replay-model';
import { create_history_store } from '../webview/history-store';
import { use_editing } from '../webview/use-editing';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A1 has the default font, B1 is bold. Seed the text and any runs with our writer.
const styled = readFileSync('src/test/fixtures/styled.xlsx');
const total = { text: 'Total', style: { bold: true as const } };

async function edit_and_reopen(
    bytes: Uint8Array,
    col: number,
    edit: (opened: string) => string,
    gesture: 'edit' | 'copy' | 'retype' = 'edit',
) {
    const read = async (book: Uint8Array) => (await parse_xlsx(book)).data.sheets[0].rows[0][col]!;
    const cell = await read(bytes);
    const history = create_history_store();
    const worksheet = { sheetIndex: 0, sheetName: 'Styles' };
    let editing!: ReturnType<typeof use_editing>;
    function Harness() {
        editing = use_editing(() => cell.formula ?? String(cell.raw), 0, undefined, undefined, {
            syntax: 'markdown',
            get_cell: () => cell,
            capture: { worksheet, history },
            next_value_edit_order: () => 1,
        });
        return null;
    }
    const root = createRoot(document.createElement('div'));
    onTestFinished(() => act(() => root.unmount()));
    act(() => root.render(React.createElement(Harness)));
    act(() => editing.start_editing(0, col));
    const input = edit(editing.editing_cell!.value);
    act(() => {
        if (gesture === 'edit') editing.confirm_edit(input);
        else editing.commit_edits([{
            source_row: 0, source_col: col, value: input,
            ...(gesture === 'copy' ? { literal: 'string' as const }
                : { openedValue: editing.editing_cell!.value, equalsIntent: 'retyped' as const }),
        }]);
    });

    const key = '0:' + col;
    const entries = new Map(editing.dirty_cells);
    const save = (book: Uint8Array) => {
        const payload = collect_save_payload(entries);
        if (payload.status !== 'ready') throw new Error('expected a ready save');
        expect(payload.edits).toHaveProperty(key);
        return write_xlsx_cell_edits(book, 0, [{
            row: 0, col, value: payload.edits[key], runs: payload.dirtyEdits[key].valueRuns?.runs,
        }]);
    };
    const written = save(bytes);
    const saved = await read(written);
    const base = cell_edit_base(cell);
    let persisted = history_value(base.text, base.rich);
    const replay = (direction: 'undo' | 'redo') => {
        const entry = entries.get(key);
        const plan = plan_history_replay(history.snapshot().undoStack[0].action, direction, () => ({
            overlay: entry === undefined ? { kind: 'absent' } : overlay_state_from_dirty_entry(entry),
            persisted,
            persistedHyperlink: null,
        }));
        if (plan.kind !== 'plan') throw new Error('could not ' + direction);
        for (const write of plan.writes) {
            if (write.entry === undefined) entries.delete(write.key);
            else entries.set(write.key, write.entry);
        }
    };
    replay('undo');
    expect(entries.size).toBe(0);
    replay('redo');
    expect(await read(save(bytes))).toEqual(saved);

    // After Save, Undo must write the original content over the saved cell.
    // A formula and a literal of identical spelling still need a history entry.
    const entry = entries.get(key)!;
    history.rebase_saved_cells([{
        worksheet, sourceRow: 0, sourceColumn: col, value: history_value(entry.value, entry.valueRuns),
    }]);
    entries.clear();
    const current = cell_edit_base(saved);
    persisted = history_value(current.text, current.rich);
    replay('undo');
    expect(cell_edit_base(await read(save(written)))).toEqual(base);
    replay('redo');
    expect(entries.size).toBe(0);
    return saved;
}

describe('XLSX editor save', () => {
    it.each([0, 1])('writes a formula over text in column %i', async (col) => {
        const bytes = write_xlsx_cell_edits(styled, 0, [{ row: 0, col, value: 'Total' }]);
        const saved = await edit_and_reopen(bytes, col, () => '=1+2');
        expect(saved.formula).toBe('=1+2');
        expect(saved.bold).toBe(col === 1);
    });

    it('writes a formula over mixed rich text', async () => {
        const bytes = write_xlsx_cell_edits(styled, 0, [{
            row: 0, col: 0, value: 'A Total', runs: [{ text: 'A ' }, total],
        }]);
        expect((await edit_and_reopen(bytes, 0, () => '=2*3*4')).formula).toBe('=2*3*4');
    });

    it('appends to rich text starting with = without saving its Markdown', async () => {
        const bytes = write_xlsx_cell_edits(styled, 0, [{
            row: 0, col: 0, value: '= Total', runs: [{ text: '= ' }, total],
        }]);
        const saved = await edit_and_reopen(bytes, 0, (opened) => opened + ' today');
        expect(saved.raw).toBe('= Total today');
        expect(saved.formula).toBeUndefined();
        expect(saved.richText?.runs).toEqual([{ text: '= ' }, total, { text: ' today' }]);
    });

    it('keeps a literal leading = when removing whole-cell bold', async () => {
        const bytes = write_xlsx_cell_edits(styled, 0, [{
            row: 0, col: 1, value: '=1+2', runs: [{ text: '=1+2', style: { bold: true } }],
        }]);
        const saved = await edit_and_reopen(bytes, 1, (opened) => {
            expect(opened).toBe('**=1+2**');
            return opened.slice(2, -2);
        });
        expect(saved.formula).toBeUndefined();
        expect(saved.raw).toBe('=1+2');
        expect(saved.richText?.runs).toEqual([{ text: '=1+2' }]);
    });

    it('turns a formula into literal text of the same spelling', async () => {
        const bytes = write_xlsx_cell_edits(styled, 0, [{ row: 0, col: 0, value: '=1+1' }]);
        const saved = await edit_and_reopen(bytes, 0, (opened) => opened, 'copy');
        expect(saved.formula).toBeUndefined();
        expect(saved.raw).toBe('=1+1');
    });

    it('turns literal text into a formula by clearing and retyping', async () => {
        const bytes = write_xlsx_cell_edits(styled, 0, [{
            row: 0, col: 0, value: '=1+1', runs: [{ text: '=1+1' }],
        }]);
        const saved = await edit_and_reopen(bytes, 0, (opened) => opened, 'retype');
        expect(saved.formula).toBe('=1+1');
    });

    it.each(['\\=foo', '\\\\=foo'])('saves typed %j verbatim', async (input) => {
        const saved = await edit_and_reopen(styled, 0, () => input);
        expect(saved.raw).toBe(input);
        expect(saved.formula).toBeUndefined();
    });

    it('keeps plain text starting with = literal when edited', async () => {
        const bytes = write_xlsx_cell_edits(styled, 0, [{
            row: 0, col: 0, value: '=1+1', runs: [{ text: '=1+1' }],
        }]);
        const saved = await edit_and_reopen(bytes, 0, (opened) => opened + '+2');
        expect(saved.formula).toBeUndefined();
        expect(saved.raw).toBe('=1+1+2');
    });
});
