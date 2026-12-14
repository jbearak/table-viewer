// Undo after Save puts back the cell the file stored, exactly: its type, its
// exact `<v>`, its style, and a string's runs. The Save's receipt reports each
// written cell's stored form before and after the write; history keeps the
// "before" with the value Undo brings back, and the next Save writes it, only
// while the file still holds the receipt's "after".
//
// The edits are saved through the real host controller and writer; history is
// rebased onto each Save as the webview rebases it, and Undo and Redo are
// planned by the real replay planner.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cell_edit_base, type EditableSourceCell } from '../cell-edit-model';
import { cell_key } from '../cell-key';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { own_saved_stored_cells, stored_cell_writes_for } from '../stored-cell-receipt';
import { make_dirty_entry, type CsvDirtyEntry, type CsvSaveWorksheetOperation, type WorksheetTarget } from '../types';
import { saved_history_cells } from '../webview/csv-save-lifecycle';
import { xlsx_edit_writes_formula } from '../xlsx-cell-value';
import {
    absent_overlay,
    build_cell_history_delta,
    history_value,
    overlay_state_from_dirty_entry,
} from '../webview/history-cell-state-model';
import { plan_history_replay } from '../webview/history-replay-model';
import { peek_history } from '../webview/history-stack-model';
import { create_history_store } from '../webview/history-store';
import type { HistoryDirection, HistoryValue } from '../webview/history-cell-state-model';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import * as vscode_mock from './mocks/vscode';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { open_xlsx, part_text, with_parts, type OpenXlsx } from './helpers/xlsx-viewer';
import { fake_viewer_host } from './mocks/host-ports';
import { run_xlsx_workbook_write_job } from '../xlsx-workbook-write-job';

const SHEET: WorksheetTarget = { sheetIndex: 0, sheetName: 'Data' };
const SHEET_PATH = 'xl/worksheets/sheet1.xml';

/** The `<c>` the saved sheet holds at `ref`. */
function saved_cell(bytes: Uint8Array, ref: string): string | undefined {
    return part_text(bytes, SHEET_PATH)!.match(new RegExp(`<c r="${ref}"[^>]*?(?:/>|>.*?</c>)`))?.[0];
}

interface Fixture {
    readonly stored: string;
    readonly others?: string;
    readonly sharedStrings?: readonly string[];
    readonly numberFormats?: readonly string[];
    /** Write through a host writer, as the desktop app does off its main thread. */
    readonly offThread?: true;
}

/**
 * A1 opened from `fixture`, with the history and file text the grid would
 * hold, and the steps the tests take on it.
 */
async function open_cell(fixture: Fixture) {
    const bytes = build_fixture_xlsx({
        sheets: [{
            name: 'Data',
            body: `<sheetData><row r="1">${fixture.stored}${fixture.others ?? '<c r="B1"><v>0</v></c>'}</row></sheetData>`,
        }],
        ...(fixture.sharedStrings === undefined ? {} : { sharedStrings: [...fixture.sharedStrings] }),
        ...(fixture.numberFormats === undefined ? {} : { numberFormats: [...fixture.numberFormats] }),
    });
    const viewer = await open_xlsx(bytes, {
        state: { excelFirstRowHeaders: { Data: 'off' } },
        ...(fixture.offThread ? {
            host: {
                ...fake_viewer_host,
                // Only plain data crosses, as to a worker thread.
                xlsxWorkbookWriter: { write: async (job) => structuredClone(run_xlsx_workbook_write_job(structuredClone(job))) },
            },
        } : {}),
    });
    const source = await build_source_from_buffer(bytes, 'undo.xlsx');
    // What the grid edits the cell as: its text, runs, or formula.
    const edit_base = cell_edit_base(
        (source.read_rows(0, 0, 1).rows[0] as unknown as EditableSourceCell[])[0]!,
        'markdown',
    );
    const shown: HistoryValue = history_value(edit_base.text, edit_base.rich, edit_base.formula);
    const key = cell_key(0, 0);
    const file = new Map<string, HistoryValue>([[key, shown]]);
    const history = create_history_store();

    const physical_revision = () => ([...viewer.messages()].reverse().find((message) => message.type === 'workbookSnapshot') as {
        snapshot: { identity: { sourceBasis: { physicalRevision: number } } };
    }).snapshot.identity.sourceBasis.physicalRevision;

    /** Save `cells`, and rebase history onto what the Save wrote, receipt and all. */
    const save = async (cells: Record<string, CsvDirtyEntry>) => {
        const result = await viewer.save([{ sheetIndex: 0, cells }]);
        if (!result.success) return result;
        for (const [cell, entry] of Object.entries(cells)) {
            file.set(cell, history_value(entry.value, entry.valueRuns, xlsx_edit_writes_formula(entry.value, entry.valueRuns?.runs) || undefined));
        }
        const operation: CsvSaveWorksheetOperation = {
            ...SHEET,
            edits: Object.fromEntries(Object.entries(cells).map(([cell, entry]) => [cell, entry.value])),
            dirtyEdits: cells,
        };
        const stored = stored_cell_writes_for(
            own_saved_stored_cells((result as { storedCells?: unknown }).storedCells),
            SHEET,
        );
        history.rebase_saved_cells(saved_history_cells(operation, SHEET, undefined, 'markdown', stored));
        return result;
    };

    /** Wait for the refresh a Save or a change on disk starts, then take a new session. */
    const settle = async (since: number) => {
        await vi.waitFor(() => expect(physical_revision()).toBeGreaterThan(since));
        await viewer.renew_session();
    };

    /** The entries Undo or Redo leaves, planned from what the grid holds. */
    const replay = (direction: HistoryDirection): Record<string, CsvDirtyEntry> => {
        const peek = peek_history(history.snapshot(), direction);
        if (peek.kind !== 'available') throw new Error(`Nothing to ${direction}.`);
        const plan = plan_history_replay(peek.entry.action, direction, (_sheet, row, column) => ({
            overlay: absent_overlay(),
            persisted: file.get(cell_key(row, column)) ?? history_value(''),
            persistedHyperlink: null,
        }));
        if (plan.kind === 'refused') throw new Error(`${direction} was refused: ${plan.reason}`);
        const entries: Record<string, CsvDirtyEntry> = {};
        for (const write of plan.writes) if (write.entry !== undefined) entries[write.key] = write.entry as CsvDirtyEntry;
        history.stage_move(direction, peek.entry).commit();
        return entries;
    };

    /** Type `text` into A1, as one recorded gesture, and Save it. */
    const edit_and_save = async (text: string) => {
        const typed = make_dirty_entry(text, shown.text, undefined, shown.runs, undefined, undefined, {
            formattingKnown: true,
            ...(shown.formula ? { baseFormula: true as const } : {}),
        });
        const delta = build_cell_history_delta({
            worksheet: SHEET,
            sourceRow: 0,
            sourceColumn: 0,
            before: absent_overlay(),
            after: overlay_state_from_dirty_entry(typed),
            persistedValue: shown,
            persistedHyperlink: null,
        });
        history.stage_record({ label: 'Edit cell', changes: [{ kind: 'cell', delta: delta! }] }).commit();
        const opened = physical_revision();
        expect(await save({ [key]: typed })).toMatchObject({ success: true });
        await settle(opened);
    };

    return { viewer, shown, key, save, settle, replay, edit_and_save, physical_revision };
}

describe('Undo after Save restores the stored cell exactly', () => {
    let viewer: OpenXlsx | undefined;
    afterEach(() => {
        viewer?.dispose();
        viewer = undefined;
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    });

    it.each<[string, Fixture]>([
        ['a 16-digit number', { stored: '<c r="A1"><v>1234567890123456</v></c>' }],
        ['a number stored past double precision', { stored: '<c r="A1"><v>9007199254740993</v></c>' }],
        ['an error', { stored: '<c r="A1" t="e"><v>#DIV/0!</v></c>' }],
        ['a shared string', { stored: '<c r="A1" t="s"><v>1</v></c>', sharedStrings: ['first', 'Shared text'] }],
        ['a rich inline string', {
            stored: '<c r="A1" t="inlineStr"><is><r><rPr><b/><sz val="11"/><color rgb="FFFF0000"/><rFont val="Calibri"/></rPr><t>Red</t></r><r><t xml:space="preserve"> plain &amp; more</t></r></is></c>',
        }],
        ['a string spelling an escape', { stored: '<c r="A1" t="inlineStr"><is><t>a_x005F_x0041_b</t></is></c>' }],
        ['a boolean', { stored: '<c r="A1" t="b"><v>1</v></c>' }],
        ['a date serial with its style', { stored: '<c r="A1" s="4"><v>45078.5</v></c>', numberFormats: ['yyyy-mm-dd hh:mm'] }],
        ['a formula with its cached value', { stored: '<c r="A1"><f>B1+1</f><v>1</v></c>' }],
        ['a literal = string', { stored: '<c r="A1" t="inlineStr"><is><t>=abc</t></is></c>' }],
        ['an error, written off the main thread', { stored: '<c r="A1" t="e"><v>#DIV/0!</v></c>', offThread: true }],
        ['a shared string, written off the main thread', {
            stored: '<c r="A1" t="s"><v>1</v></c>', sharedStrings: ['first', 'Shared text'], offThread: true,
        }],
    ])('puts back %s', async (_name, fixture) => {
        const cell = await open_cell(fixture);
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toMatch(/abc/);

        const undone = cell.replay('undo');
        expect(undone[cell.key]).toMatchObject({ value: cell.shown.text, base: 'abc' });
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe(fixture.stored);
    }, 60_000);

    it('puts back a text formula without a result this save could not confirm', async () => {
        const cell = await open_cell({ stored: '<c r="A1" t="str"><f>"x"&amp;B1</f><v>x0</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        expect(await cell.save(cell.replay('undo'))).toMatchObject({ success: true });
        // B1 may have changed since the result was recorded: as for a typed formula, none is kept.
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1"><f>"x"&amp;B1</f></c>');
    }, 60_000);

    it('puts back a formula with the result this save calculated when an input changed with it', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><f>B1+1</f><v>1</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        undone['0:1'] = make_dirty_entry('5', '0', undefined, undefined, undefined, undefined, { formattingKnown: true });
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1"><f>B1+1</f><v>6</v></c>');
    }, 60_000);

    it('keeps no calculated result in a dependent when a restored cell reads as another type', async () => {
        const cell = await open_cell({
            stored: '<c r="A1" t="s"><v>1</v></c>',
            others: '<c r="B1"><v>1</v></c><c r="C1"><f>SUM(A1:B1)</f><v>1</v></c>',
            sharedStrings: ['first', '42'],
        });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        expect(await cell.save(cell.replay('undo'))).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1" t="s"><v>1</v></c>');
        // The calculation reads "42" as a number; the file holds text, which SUM skips.
        expect(saved_cell(cell.viewer.file.bytes, 'C1')).not.toMatch(/<v>/);
    }, 60_000);

    it('writes the text as typed when a restore\'s stored cell disagrees with its value', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>9007199254740993</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const value = '9007199254740992';
        // A formula cell for a value that isn't a formula.
        const forged = make_dirty_entry(value, 'abc', undefined, undefined, undefined, undefined, {
            formattingKnown: true,
            storedValue: { value, cell: { f: 'B1', v: '0' } },
        });
        expect(await cell.save({ [cell.key]: forged })).toMatchObject({ success: true });
        // As typed: text, which is how the writer keeps a number past double precision.
        expect(saved_cell(cell.viewer.file.bytes, 'A1'))
            .toBe(`<c r="A1" t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`);
    }, 60_000);

    it('keeps the stored cell through the host\'s replay commit and its durable pending edit', async () => {
        const cell = await open_cell({ stored: '<c r="A1" t="e"><v>#DIV/0!</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        const committed = await cell.viewer.replay('undo-saved', [{
            ordinal: 0,
            worksheet: SHEET,
            sourceRow: 0,
            sourceColumn: 0,
            overlay: { kind: 'absent' },
        }], [undone[cell.key]]);
        expect(committed).toBeDefined();
        const durable = cell.viewer.durable().pendingEdits?.[0]?.cells?.[cell.key];
        expect(durable).toMatchObject({ value: '#DIV/0!', base: 'abc', storedValue: undone[cell.key]!.storedValue });
        expect(await cell.save({ [cell.key]: durable as CsvDirtyEntry })).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1" t="e"><v>#DIV/0!</v></c>');
    }, 60_000);

    it('Redo after the saved Undo puts back the edit as it was saved', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>9007199254740993</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const edited = saved_cell(cell.viewer.file.bytes, 'A1');

        const before_undo = cell.physical_revision();
        expect(await cell.save(cell.replay('undo'))).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1"><v>9007199254740993</v></c>');
        await cell.settle(before_undo);

        const redone = cell.replay('redo');
        expect(redone[cell.key]).toMatchObject({ value: 'abc', base: cell.shown.text });
        expect(await cell.save(redone)).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe(edited);
    }, 60_000);

    it.each([
        // A fill: the text, its runs and its kind all read as before.
        ['its style', (saved: string) => saved.replace('<c r="A1" t="inlineStr">', '<c r="A1" s="3" t="inlineStr">')],
        // The same text, now from the shared string table.
        ['how it stores the same text', () => '<c r="A1" t="s"><v>1</v></c>'],
        ['its text', (saved: string) => saved.replace('>abc<', '>xyz<')],
    ])('reports a conflict, and writes nothing, when another program changed %s since the Save', async (_name, change) => {
        const cell = await open_cell({ stored: '<c r="A1"><v>9007199254740993</v></c>', sharedStrings: ['first', 'abc'] });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const saved = saved_cell(cell.viewer.file.bytes, 'A1')!;
        const sheet = part_text(cell.viewer.file.bytes, SHEET_PATH)!;
        const changed = with_parts(cell.viewer.file.bytes, { [SHEET_PATH]: sheet.replace(saved, change(saved)) });
        expect(saved_cell(changed, 'A1')).not.toBe(saved);
        await cell.viewer.change(changed);

        const writes = cell.viewer.file.writes.length;
        const result = await cell.save(cell.replay('undo'));
        expect(result).toMatchObject({ success: false });
        expect(result.rejection).toBeDefined();
        expect(cell.viewer.file.writes.length).toBe(writes);
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe(change(saved));
    }, 60_000);
});
