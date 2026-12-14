// Undo of a saved edit, then Save, over a cell the file stored as a number
// too precise to type (16 or more significant digits) or as an error.
//
// The edit is saved through the real host controller and writer. History is
// rebased onto that Save as the webview rebases it, and Undo is planned by the
// real replay planner from what the grid then holds. The entry Undo leaves is
// what the second Save writes: it has to put back the number or error the
// file held, not the text the grid showed it as.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cell_key } from '../cell-key';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { own_saved_stored_cells, stored_cell_writes_for } from '../stored-cell-receipt';
import { make_dirty_entry, type CsvDirtyEntry, type CsvSaveWorksheetOperation, type WorksheetTarget } from '../types';
import { saved_history_cells } from '../webview/csv-save-lifecycle';
import {
    absent_overlay,
    build_cell_history_delta,
    history_value,
    overlay_state_from_dirty_entry,
} from '../webview/history-cell-state-model';
import { plan_history_replay } from '../webview/history-replay-model';
import { peek_history } from '../webview/history-stack-model';
import { create_history_store } from '../webview/history-store';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { open_xlsx, part_text } from './helpers/xlsx-viewer';

const SHEET: WorksheetTarget = { sheetIndex: 0, sheetName: 'Data' };

/** The `<c>` the saved sheet holds at `ref`. */
function saved_cell(bytes: Uint8Array, ref: string): string | undefined {
    return part_text(bytes, 'xl/worksheets/sheet1.xml')!.match(new RegExp(`<c r="${ref}"[^>]*?(?:/>|>.*?</c>)`))?.[0];
}

describe('Undo after Save over a stored number or error, then Save', () => {
    let dispose: (() => void) | undefined;
    afterEach(() => {
        dispose?.();
        dispose = undefined;
    });

    it.each([
        ['a 16-digit number', '<c r="A1"><v>1234567890123456</v></c>', '<c r="A1"><v>1234567890123456</v></c>'],
        ['a number stored past double precision', '<c r="A1"><v>9007199254740993</v></c>', '<c r="A1"><v>9007199254740993</v></c>'],
        ['an error', '<c r="A1" t="e"><v>#DIV/0!</v></c>', '<c r="A1" t="e"><v>#DIV/0!</v></c>'],
    ])('puts back %s as the file stored it', async (_name, stored, expected) => {
        const bytes = build_fixture_xlsx({
            sheets: [{ name: 'Data', body: `<sheetData><row r="1">${stored}<c r="B1"><v>0</v></c></row></sheetData>` }],
        });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        dispose = viewer.dispose;
        const source = await build_source_from_buffer(bytes, 'undo.xlsx');
        const shown = String((source.read_rows(0, 0, 1).rows[0] as unknown as { raw: unknown }[])[0]!.raw);

        // What the file holds, as the grid reads it.
        const file = new Map<string, string>([[cell_key(0, 0), shown]]);
        const history = create_history_store();
        const key = cell_key(0, 0);

        // Type "abc" into A1, as one recorded gesture.
        const typed = make_dirty_entry('abc', shown, undefined, undefined, undefined, undefined, { formattingKnown: true });
        const delta = build_cell_history_delta({
            worksheet: SHEET,
            sourceRow: 0,
            sourceColumn: 0,
            before: absent_overlay(),
            after: overlay_state_from_dirty_entry(typed),
            persistedValue: history_value(shown),
            persistedHyperlink: null,
        });
        history.stage_record({ label: 'Edit cell', changes: [{ kind: 'cell', delta: delta! }] }).commit();

        // The file revision the grid last applied, which the refresh after a Save moves on.
        const physical_revision = () => ([...viewer.messages()].reverse().find((message) => message.type === 'workbookSnapshot') as {
            snapshot: { identity: { sourceBasis: { physicalRevision: number } } };
        }).snapshot.identity.sourceBasis.physicalRevision;
        const opened = physical_revision();

        // Save it, and rebase history onto the file the Save wrote.
        const save = async (cells: Record<string, CsvDirtyEntry>) => {
            const result = await viewer.save([{ sheetIndex: 0, cells }]);
            expect(result).toMatchObject({ success: true });
            for (const [cell, entry] of Object.entries(cells)) file.set(cell, entry.value);
            const operation: CsvSaveWorksheetOperation = {
                ...SHEET,
                edits: Object.fromEntries(Object.entries(cells).map(([cell, entry]) => [cell, entry.value])),
                dirtyEdits: cells,
            };
            // With the Save's receipt of the cells it wrote, as the webview hands it on.
            const stored = stored_cell_writes_for(
                own_saved_stored_cells((result as { storedCells?: unknown }).storedCells),
                SHEET,
            );
            history.rebase_saved_cells(saved_history_cells(operation, SHEET, undefined, 'plain', stored));
        };
        await save({ [key]: typed });
        expect(saved_cell(viewer.file.bytes, 'A1')).toMatch(/abc/);

        // Undo, in the session the renderer acquires once Save ended the last.
        await vi.waitFor(() => expect(physical_revision()).toBeGreaterThan(opened));
        await viewer.renew_session();
        const peek = peek_history(history.snapshot(), 'undo');
        if (peek.kind !== 'available') throw new Error('Nothing to undo after Save.');
        const plan = plan_history_replay(peek.entry.action, 'undo', (_sheet, row, column) => ({
            overlay: absent_overlay(),
            persisted: history_value(file.get(cell_key(row, column)) ?? ''),
            persistedHyperlink: null,
        }));
        if (plan.kind === 'refused') throw new Error(`Undo was refused: ${plan.reason}`);
        const undone: Record<string, CsvDirtyEntry> = {};
        for (const write of plan.writes) if (write.entry !== undefined) undone[write.key] = write.entry as CsvDirtyEntry;
        expect(undone[key]).toMatchObject({ value: shown, base: 'abc' });

        // Save the Undo: the file holds what it held before the edit.
        await save(undone);
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(expected);
    }, 60_000);
});
