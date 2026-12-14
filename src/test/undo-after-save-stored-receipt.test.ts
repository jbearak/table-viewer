// Undo after Save puts back the cell the file stored, exactly: its type, its
// exact `<v>`, its style, and a string's runs. The Save's receipt reports each
// written cell's stored form before and after the write; history keeps the
// "before" with the value Undo brings back, and the next Save writes it, only
// while the file still holds the receipt's "after".
//
// The edits are saved through the real host controller and writer; history is
// rebased onto each Save as the webview rebases it, and Undo and Redo are
// planned by the real replay planner.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open_sqlite_file_state_store } from '../sqlite-file-state-persistence';
import { SqliteTestDatabase } from './helpers/sqlite-test-database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cell_edit_base, type EditableSourceCell } from '../cell-edit-model';
import { content_digest } from '../content-digest';
import { with_in_memory_authority_transactions } from '../state-authority';
import { keeps_stored_text } from '../stored-cell';
import * as pages from '../cell-version-pages';
import { XlsxCellVersions } from '../xlsx-cell-versions';
import { cell_key } from '../cell-key';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { MAX_STORED_CELL_RECEIPT_CELLS, own_saved_stored_cells, stored_cell_writes_for } from '../stored-cell-receipt';
import { copy_dirty_entry, dirty_entry_writes_value, make_dirty_entry, own_wire_pending_changes, stringify_stored_per_file_state, decode_stored_per_file_state, type CsvDirtyEntry, type CsvObservedFileBase, type CsvSaveOperation, type TerminalCsvSaveLifecycle, type CsvSaveWorksheetOperation, type WorksheetTarget } from '../types';
import { csv_save_operations_equal, saved_history_cells, terminal_csv_save_settles_operation } from '../webview/csv-save-lifecycle';
import { MAX_PENDING_USER_CHANGES_ENCODED_BYTES } from '../pending-changes';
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
import { create_edit_session_store } from '../webview/edit-session-store';
import type { CellOverlayState, HistoryDirection, HistoryValue } from '../webview/history-cell-state-model';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import * as vscode_mock from './mocks/vscode';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { FILE, open_xlsx, part_text, with_parts, type OpenXlsx } from './helpers/xlsx-viewer';
import { fake_viewer_host } from './mocks/host-ports';
import { run_xlsx_workbook_write_job } from '../xlsx-workbook-write-job';

import type { CellHyperlink } from '../cell-content';

const SHEET: WorksheetTarget = { sheetIndex: 0, sheetName: 'Data' };
const SHEET_PATH = 'xl/worksheets/sheet1.xml';

/** The `<c>` the saved sheet holds at `ref`. */
function saved_cell(bytes: Uint8Array, ref: string): string | undefined {
    return part_text(bytes, SHEET_PATH)!.match(new RegExp(`<c r="${ref}"[^>]*?(?:/>|>.*?</c>)`))?.[0];
}

interface Fixture {
    readonly stored: string;
    readonly header?: true;
    readonly others?: string;
    readonly sharedStrings?: readonly string[];
    readonly numberFormats?: readonly string[];
    /** Write through a host writer, as the desktop app does off its main thread. */
    readonly offThread?: true;
    /** Rewrites of parts the fixture builds, by path. */
    readonly parts?: Readonly<Record<string, (text: string) => string>>;
}

/**
 * A1 opened from `fixture`, with the history and file text the grid would
 * hold, and the steps the tests take on it.
 */
async function open_cell(fixture: Fixture) {
    const built = build_fixture_xlsx({
        sheets: [{
            name: 'Data',
            body: `<sheetData><row r="1">${fixture.stored}${fixture.others ?? '<c r="B1"><v>0</v></c>'}</row><row r="2"><c r="A2"><v>1</v></c></row></sheetData>`,
        }],
        ...(fixture.sharedStrings === undefined ? {} : { sharedStrings: [...fixture.sharedStrings] }),
        ...(fixture.numberFormats === undefined ? {} : { numberFormats: [...fixture.numberFormats] }),
    });
    const bytes = fixture.parts === undefined ? built : with_parts(built, Object.fromEntries(
        Object.entries(fixture.parts).map(([path, rewrite]) => [path, rewrite(part_text(built, path)!)]),
    ));
    const viewer = await open_xlsx(bytes, {
        state: { excelFirstRowHeaders: { Data: fixture.header ? 'on' : 'off' } },
        ...(fixture.offThread ? {
            host: {
                ...fake_viewer_host,
                // Only plain data crosses, as to a worker thread.
                xlsxWorkbookWriter: { write: async (job) => structuredClone(run_xlsx_workbook_write_job(structuredClone(job))) },
            },
        } : {}),
    });
    // The cell's own text, whether or not the sheet reads as having a header.
    const source = await build_source_from_buffer(bytes, 'undo.xlsx', { excelHeaderOverrides: { Data: 'off' } });
    // What the grid edits the cell as: its text, runs, or formula.
    const initial = (source.read_rows(0, 0, 1).rows[0] as unknown as EditableSourceCell[])[0];
    const edit_base = initial ? cell_edit_base(initial, 'markdown') : { text: '' };
    source.close();
    const shown: HistoryValue = history_value(edit_base.text, edit_base.rich, edit_base.formula);
    const key = cell_key(0, 0);
    const file = new Map<string, HistoryValue>([[key, shown], ['0:1', history_value('0')]]);
    const history = create_history_store();
    let fileLink: CellHyperlink | null = null;

    const physical_revision = () => ([...viewer.messages()].reverse().find((message) => message.type === 'workbookSnapshot') as {
        snapshot: { identity: { sourceBasis: { physicalRevision: number } } };
    }).snapshot.identity.sourceBasis.physicalRevision;

    /** Save `cells`, and rebase history onto what the Save wrote, receipt and all. */
    type SaveOptions = Parameters<OpenXlsx['save']>[1] & { omitReceipt?: boolean };
    const save = async (cells: Record<string, CsvDirtyEntry>, options?: SaveOptions) => {
        const result = await viewer.save([{ sheetIndex: 0, cells }], options);
        if (!result.success) return result;
        for (const [cell, entry] of Object.entries(cells)) {
            if (dirty_entry_writes_value(entry)) {
                file.set(cell, history_value(entry.value, entry.valueRuns, xlsx_edit_writes_formula(entry.value, entry.valueRuns?.runs) || undefined));
            }
            if (cell === key && entry.link !== undefined) fileLink = entry.link;
        }
        const operation: CsvSaveWorksheetOperation = {
            ...SHEET,
            edits: Object.fromEntries(Object.entries(cells).filter(([, entry]) => dirty_entry_writes_value(entry)).map(([cell, entry]) => [cell, entry.value])),
            dirtyEdits: cells,
        };
        const stored = stored_cell_writes_for(
            own_saved_stored_cells((result as { storedCells?: unknown }).storedCells),
            SHEET,
        );
        if (options?.omitReceipt) expect(stored?.get(key)).toBeDefined();
        if (options?.omitReceipt === false) expect(stored?.get(key)).toBeUndefined();
        const saved = saved_history_cells(operation, SHEET, undefined, 'markdown', options?.omitReceipt ? undefined : stored,
            (result as { xlsxDigest?: string }).xlsxDigest);
        history.rebase_saved_cells(saved);
        if (Object.values(cells).some((entry) => entry.movedFrom !== undefined)) {
            history.install_formula_rewrite_save_barrier(saved);
        }
        return result;
    };

    /** Wait for the refresh a Save or a change on disk starts, then take a new session. */
    const settle = async (since: number) => {
        await vi.waitFor(() => expect(physical_revision()).toBeGreaterThan(since));
        await viewer.renew_session();
    };

    /** The entries Undo or Redo leaves, planned from what the grid holds. */
    const replay = (direction: HistoryDirection, current: Record<string, CsvDirtyEntry> = {}): Record<string, CsvDirtyEntry> => {
        const peek = peek_history(history.snapshot(), direction);
        if (peek.kind !== 'available') throw new Error(`Nothing to ${direction}.`);
        const plan = plan_history_replay(peek.entry.action, direction, (_sheet, row, column) => ({
            overlay: current[cell_key(row, column)] ? overlay_state_from_dirty_entry(current[cell_key(row, column)]!) : absent_overlay(),
            persisted: file.get(cell_key(row, column)) ?? history_value(''),
            persistedHyperlink: fileLink,
        }));
        if (plan.kind === 'refused') throw new Error(`${direction} was refused: ${plan.reason}`);
        const entries: Record<string, CsvDirtyEntry> = {};
        for (const write of plan.writes) if (write.entry !== undefined) entries[write.key] = write.entry as CsvDirtyEntry;
        history.stage_move(direction, peek.entry).commit();
        return entries;
    };

    /** Type `text` into A1, as one recorded gesture, and Save it. */
    const edit_and_save = async (text: string, column = 0, options?: SaveOptions) => {
        const edit_key = cell_key(0, column);
        const base = file.get(edit_key)!;
        const typed = make_dirty_entry(text, base.text, undefined, base.runs, undefined, undefined, {
            formattingKnown: true,
            ...(base.formula ? { baseFormula: true as const } : {}),
        });
        const delta = build_cell_history_delta({
            worksheet: SHEET,
            sourceRow: 0,
            sourceColumn: column,
            before: absent_overlay(),
            after: overlay_state_from_dirty_entry(typed),
            persistedValue: base,
            persistedHyperlink: fileLink,
        });
        history.stage_record({ label: 'Edit cell', changes: [{ kind: 'cell', delta: delta! }] }).commit();
        const opened = physical_revision();
        expect(await save({ [edit_key]: typed }, options)).toMatchObject({ success: true });
        await settle(opened);
    };

    /** What the grid shows once the refresh after a Save lands: the file's text, as the reader reads it. */
    const reread = async () => {
        const source = await build_source_from_buffer(viewer.file.bytes, 'undo.xlsx', { excelHeaderOverrides: { Data: 'off' } });
        try {
            const base = cell_edit_base((source.read_rows(0, 0, 1).rows[0] as unknown as EditableSourceCell[])[0]!, 'markdown');
            file.set(key, history_value(base.text, base.rich, base.formula));
            return base.text;
        } finally {
            source.close();
        }
    };

    const link_and_save = async (link: CellHyperlink) => {
        const base = file.get(key)!;
        const entry = make_dirty_entry(base.text, base.text, base.runs, base.runs, link, fileLink);
        const delta = build_cell_history_delta({
            worksheet: SHEET, sourceRow: 0, sourceColumn: 0,
            before: absent_overlay(), after: overlay_state_from_dirty_entry(entry),
            persistedValue: base, persistedHyperlink: fileLink,
        });
        history.stage_record({ label: 'Edit link', changes: [{ kind: 'cell', delta: delta! }] }).commit();
        const since = physical_revision();
        const result = await save({ [key]: entry });
        expect(result).toMatchObject({ success: true });
        expect(result).not.toHaveProperty('storedCells');
        await settle(since);
    };

    return { viewer, shown, key, save, settle, replay, reread, edit_and_save, link_and_save, physical_revision, file, history };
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

    it.each(['', '<c r="A1" s="1"/>'])('restores a missing cell and a styled blank distinctly across Undo and Redo [%s]', async (stored) => {
        const cell = await open_cell({ stored, offThread: true });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        // The reloaded value inherits the blank's font, even though the typed text was plain.
        await cell.reread();
        const revision = cell.physical_revision();
        const entries = cell.replay('undo');
        expect(entries['0:0']?.storedValue?.cell).toMatchObject({ kind: 'x' });
        const saved = await cell.save(entries);
        expect(saved).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe(stored || undefined);
        await cell.settle(revision);
        expect(await cell.save(cell.replay('redo'))).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toContain('abc');
    });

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

    it.each([
        // The pasted value retains all digits. Formula results use the calculator's usual 15.
        ['0.3333333333333333', { copiedNumber: true }, '0.333333333333333'],
        ['1.2345', { valueKind: 't' }, '0'],
    ] as const)('calculates SUM from the type Save writes for copied %s', async (value, kind, sum) => {
        const cell = await open_cell({
            stored: '<c r="A1"><v>1</v></c>',
            others: '<c r="B1"><f>SUM(A1)</f><v>1</v></c>',
        });
        viewer = cell.viewer;
        const edit = make_dirty_entry(value, '1', undefined, undefined, undefined, undefined, kind);
        expect(await cell.save({ '0:0': edit })).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toContain(sum === '0' ? 't="inlineStr"' : `<v>${value}</v>`);
        expect(saved_cell(viewer.file.bytes, 'B1')).toContain(`<v>${sum}</v>`);
    });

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
        expect(viewer.durable().cellVersionPages).toHaveLength(1);
        expect(durable).toMatchObject({ value: '#DIV/0!', base: 'abc', storedValue: undone[cell.key]!.storedValue });
        expect(await cell.save({ [cell.key]: durable as CsvDirtyEntry })).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1" t="e"><v>#DIV/0!</v></c>');
    }, 60_000);

    it.each([
        { sameFile: false, stale: false },
        { sameFile: true, stale: false },
        { sameFile: false, stale: true },
        { sameFile: true, stale: true },
    ])('keeps a prior writer safe during Copy and Save (same file $sameFile, reused PID $stale)', async ({ sameFile, stale }) => {
        const dir = mkdtempSync(join(tmpdir(), 'tv-cell-version-peer-'));
        const database = new SqliteTestDatabase(join(dir, 'peer.db'));
        const opened = await open_sqlite_file_state_store(database.databasePath, database.options);
        const direct = new DatabaseSync(database.databasePath);
        try {
            const bytes = build_fixture_xlsx({ sheets: [{ name: 'Data', body:
                '<sheetData><row r="1"><c r="A1" t="e"><v>#DIV/0!</v></c><c r="B1"><v>1</v></c></row></sheetData>',
            }] });
            await opened.store.compare_and_set(FILE, 0, { excelFirstRowHeaders: { Data: 'off' } });
            const other = '/earlier.xlsx';
            const old = { pendingEdits: [{ sheetName: 'Data', cells: { '0:0': { value: 'earlier', base: '0' } } }] };
            await opened.store.compare_and_set(other, (await opened.store.read(other)).revision, old);
            viewer = await open_xlsx(bytes, { store: { store: opened.store,
                get_state: () => { throw new Error('Read from the real store.'); },
                revision: () => { throw new Error('Read from the real store.'); },
            } });
            const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
            const copy = await viewer.capture({ type: 'captureCellVersions', requestId: 'peer',
                sourceGeneration: viewer.generation(), sheetIndex: 0, keys: ['0:0'] });
            const cell = copy.cells['0:0']!;
            expect(cell.kind).toBe('e');
            direct.prepare(`INSERT INTO writer_sessions (
                writer_session_id, client_kind, client_version, negotiated_protocol, process_id,
                opened_at_ms, last_activity_at_ms, opened_generation
            ) VALUES ('prior', 'test', 'old', 1, ?, ?, ?, 1)`).run(process.pid, stale ? 0 : Date.now(), stale ? 0 : Date.now());
            direct.prepare(`INSERT INTO entry_leases VALUES ('old-lease', 'prior', ?, 0, 1)`).run(sameFile ? FILE : other);
            const result = await viewer.save([{ sheetIndex: 0, cells: {
                '0:1': { value: '#DIV/0!', base: '1', storedValue: { value: '#DIV/0!', cell } },
            } }]);
            expect(result.success).toBe(stale || !sameFile);
            if (!stale && sameFile) {
                expect(viewer.file.writes).toHaveLength(0);
            } else {
                expect(saved_cell(viewer.file.bytes, 'B1')).toBe('<c r="B1" t="e"><v>#DIV/0!</v></c>');
                const settled = (await opened.store.read(FILE)).state;
                expect(settled).not.toHaveProperty('pendingEdits');
                expect(settled).not.toHaveProperty('structuralRekeyIntent');
            }
            // Only the other file has an accepted draft. A reused PID
            // cannot prove that its old writer has finished with the file.
            if (stale && sameFile) expect(viewer.warning).not.toHaveBeenCalled();
            else expect(sameFile ? error : viewer.warning).toHaveBeenCalledWith(expect.stringMatching(/older version/i));
            expect((await opened.store.read(other)).state).toEqual(old);
        } finally {
            direct.close();
            viewer?.dispose();
            viewer = undefined;
            await opened.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it.each(['save', 'retry', 'journal failure'] as const)('keeps a refused draft visible to close across another sheet’s success until %s', async (action) => {
        const sheet = { name: 'Data', body:
            '<sheetData><row r="1"><c r="A1"><v>1.50</v></c><c r="B1"><v>7</v></c></row></sheetData>' };
        const raw = build_fixture_xlsx({ sheets: [sheet, { ...sheet, name: 'Other' }] });
        const opened = await open_xlsx(raw, { state: { excelFirstRowHeaders: { Data: 'off', Other: 'off' } } });
        viewer = opened;
        // Charge one clipboard cell the whole budget without allocating it.
        const record = pages.version_record;
        vi.spyOn(pages, 'version_record').mockImplementationOnce((cell, dependency) =>
            ({ ...record(cell, dependency), cost: pages.MAX_VERSION_STORAGE_BYTES }));
        const { cells } = await viewer.capture({
            type: 'captureCellVersions', requestId: 'large', sourceGeneration: viewer.generation(),
            sheetIndex: 0, keys: ['0:0'],
        });
        const peer = new XlsxCellVersions();
        const other = { base: '7', value: '#N/A', storedValue: {
            value: '#N/A', cell: peer.pin(raw, { t: 'e', v: '#N/A' }),
        } };
        const state = peer.durable({ ...opened.durable(), pendingEdits: [
            undefined, { sheetName: 'Other', cells: { '0:1': other } },
        ] });
        expect((await opened.store.store.compare_and_set(FILE, opened.store.revision(FILE), state)).type).toBe('committed');
        const local = { '0:1': {
            base: '7', value: '1.5', storedValue: { value: '1.5', cell: cells['0:0']! },
        } };
        expect(await viewer.publish_cells(local)).toBe(false);
        expect(await viewer.publish(1, { cells: { '0:1': other, '0:0': { value: '8', base: '1.5' } } })).toBe(true);
        expect(viewer.durable().pendingEdits?.[1]?.cells['0:1']).toEqual(other);
        await expect(viewer.flush()).rejects.toThrow(/refused the pending changes/);
        if (action === 'journal failure') {
            const original = opened.store.store.compare_and_set;
            const durable = viewer.durable();
            vi.spyOn(opened.store.store, 'compare_and_set').mockImplementation(async (...args) => {
                if ('structuralRekeyIntent' in args[2]) throw new Error('Could not commit Save intent.');
                return original(...args);
            });
            expect(await viewer.save([{ sheetIndex: 0, cells: local }])).toMatchObject({ success: false });
            expect(viewer.file.writes).toHaveLength(0);
            expect(viewer.warning).not.toHaveBeenCalledWith(expect.stringMatching(/directly to the workbook/));
            expect(viewer.durable()).toEqual(durable);
            await expect(viewer.flush()).rejects.toThrow(/refused the pending changes/);
            return;
        }
        if (action === 'retry') {
            // Changing the same sheet to a value that fits replaces the refused draft.
            expect(await viewer.publish_cells({ '0:1': { value: '8', base: '7' } })).toBe(true);
            await viewer.flush();
            return;
        }
        expect(await viewer.save([{ sheetIndex: 0, cells: local }])).toMatchObject({ success: true });
        await viewer.flush();
        expect(saved_cell(viewer.file.bytes, 'B1')).toBe('<c r="B1"><v>1.50</v></c>');
        expect(viewer.warning).toHaveBeenCalledWith(expect.stringMatching(/Saving 1 edit directly/));
        expect(viewer.durable().pendingEdits?.[1]?.cells['0:1']).toEqual(other);
        expect(viewer.durable().pendingEdits?.[0]).toBeUndefined();
        expect(viewer.durable().structuralRekeyIntent).toBeUndefined();
    });

    it.each([false, true])('withholds versioned edits after the owner reloads with an older renderer (read failure %s)', async (fail) => {
        const opened = await open_cell({ stored: '<c r="A1"><v>1</v></c>' });
        viewer = opened.viewer;
        expect(await viewer.publish_cells({ '0:0': { base: '1', value: '2' } }, 'a'.repeat(64))).toBe(true);
        const accepted = viewer.durable();
        const reload = async (cellVersions: boolean) => {
            const start = viewer!.messages().length;
            await viewer!.receive({ type: 'ready', structuralLayout: 1, ...(cellVersions ? { cellVersions } : {}) });
            const snapshots = viewer!.messages().slice(start).filter(m => m.type === 'workbookSnapshot');
            expect(snapshots.length).toBeGreaterThan(0);
            return snapshots.map(m => m.snapshot as import('../viewer-snapshot').WorkbookSnapshot);
        };
        const read = vi.spyOn(with_in_memory_authority_transactions(opened.viewer.store.store), 'read');
        if (fail) read.mockRejectedValue(new Error('State unavailable.'));
        for (const snapshot of await reload(false)) {
            expect(snapshot.state.pendingEdits).toBeUndefined();
            expect(snapshot.capabilities.csvEditSessionId).toBeUndefined();
        }
        expect(read).toHaveBeenCalled();
        read.mockRestore();
        expect(viewer.durable()).toEqual(accepted);
        expect((await reload(true)).at(-1)!.state.pendingEdits).toEqual(accepted.pendingEdits);
    });

    it.each(['resize', 'publish'] as const)('keeps the winning draft on a %s retry after a concurrent write', async (action) => {
        const sheet = { name: 'Data', body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' };
        const raw = build_fixture_xlsx({ sheets: [sheet, { ...sheet, name: 'Other' }] });
        const opened = await open_xlsx(raw, { state: { excelFirstRowHeaders: { Data: 'off', Other: 'off' } } });
        viewer = opened;
        const peer = new XlsxCellVersions();
        const entry = { value: '#N/A', base: '1', storedValue: {
            value: '#N/A', cell: peer.pin(raw, { t: 'e', v: '#N/A' }),
        } };
        const winner = peer.durable({ ...opened.durable(), pendingEdits: [
            undefined, { sheetName: 'Other', cells: { '0:0': entry } },
        ] });
        const store = opened.store.store;
        const write = store.compare_and_set.bind(store);
        vi.spyOn(store, 'compare_and_set').mockImplementationOnce(async (...args) => {
            expect((await write(FILE, args[1], winner)).type).toBe('committed');
            return write(...args);
        });
        if (action === 'resize') {
            const stamp = viewer.messages().filter(m => m.type === 'workbookSnapshot').at(-1)!
                .snapshot as import('../viewer-snapshot').WorkbookSnapshot;
            await viewer.receive({ type: 'setRowHeights', sheetIndex: 0, rows: [{ start: 0, end: 0 }],
                height: 42, generation: stamp.generation, sourceGeneration: stamp.sourceGeneration });
            expect(viewer.durable().rowHeights?.[0]?.[0]).toBe(42);
        } else {
            expect(await viewer.publish_cells({ '0:0': { value: '2', base: '1' } })).toBe(true);
        }
        expect(viewer.durable().pendingEdits?.[1]).toEqual(winner.pendingEdits![1]);
        expect(viewer.durable().cellVersionPages).toEqual(winner.cellVersionPages);
    });

    it('does not close over a stale structural edit just because another worksheet is durable', async () => {
        const book = (value: string) => build_fixture_xlsx({ sheets: ['Data', 'Other'].map(name => ({
            name, body: '<sheetData><row r="1"><c r="A1"><v>' + value + '</v></c></row></sheetData>',
        })) });
        viewer = await open_xlsx(book('1'), { state: { excelFirstRowHeaders: { Data: 'off', Other: 'off' } } });
        const initial = viewer.generation();
        await viewer.change(book('2'));
        expect(viewer.generation()).not.toBe(initial);
        const changes = { cells: { '0:0': { base: '1', value: '8' } } };
        expect(await viewer.publish(1, changes, initial)).toBe(false);
        expect(await viewer.publish_cells({ '0:0': { base: '2', value: '7' } })).toBe(true);
        expect(viewer.durable().pendingEdits?.[1]).toBeUndefined();
        await expect(viewer.flush()).rejects.toThrow(/refused the pending changes/);
        expect(await viewer.publish(1, changes)).toBe(true);
        await viewer.flush();
        expect(viewer.durable().pendingEdits?.[1]?.cells).toEqual(changes.cells);
    });

    it('retires the accepted draft even if its worksheet is reposted during the file write', async () => {
        viewer = (await open_cell({ stored: '<c r="A1"><v>1</v></c>' })).viewer;
        const file = viewer.file;
        const cells = { '0:0': { value: '5', base: '1', baseDigest: content_digest(file.bytes) } };
        expect(await viewer.publish(0, { cells })).toBe(true);
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        file.write = async bytes => { await held; file.bytes = bytes; file.mtime++; };
        const save = viewer.save([{ sheetIndex: 0, cells }]);
        await vi.waitFor(() => expect(file.writes).toHaveLength(1));
        const dropped = vi.spyOn(console, 'warn');
        const duplicate = viewer.publish(0, { cells });
        try {
            await vi.waitFor(() => expect(dropped).toHaveBeenCalledWith(
                'Dropped a pending structural publication', expect.objectContaining({ reason: 'save-owns-target' }),
            ));
        } finally {
            release();
        }
        expect((await save).success).toBe(true);
        expect(await duplicate).toBe(false);
        expect(viewer.durable().pendingEdits).toBeUndefined();
        expect(saved_cell(file.bytes, 'A1')).toContain('<v>5</v>');
    });

    it('copies the exact revision admitted through Open Anyway but does not extend admission to replacements', async () => {
        const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body:
            '<sheetData><row r="1"><c r="A1"><v>1.50</v></c></row></sheetData>' }] });
        const open = vi.fn(async () => 'openAnyway' as const);
        const read = vi.fn(fake_viewer_host.fs.read_file);
        viewer = await open_xlsx(raw, { host: {
            ...fake_viewer_host,
            fs: { ...fake_viewer_host.fs, read_file: read },
            config: { ...fake_viewer_host.config, max_file_size_mib: () => 0.001 },
            ui: { ...fake_viewer_host.ui, show_file_size_limit_dialog: open },
        } });
        expect(open).toHaveBeenCalledOnce();
        const request = { type: 'captureCellVersions' as const, requestId: 'admitted',
            sourceGeneration: viewer.generation(), sheetIndex: 0, keys: ['0:0'] };
        expect((await viewer.capture(request)).cells['0:0']).toMatchObject({ kind: 'n' });
        read.mockClear();
        viewer.file.mtime++;
        expect((await viewer.capture({ ...request, requestId: 'replacement' })).cells).toEqual({});
        expect(read).not.toHaveBeenCalled();
    });

    it('does not read an oversized replacement when capturing a copy', async () => {
        viewer = (await open_cell({ stored: '<c r="A1"><v>1</v></c>' })).viewer;
        vscode_mock.__setStatImplementation(async () => ({ size: 2 ** 32, mtime: 2 }));
        const read = vi.fn(async () => new Uint8Array());
        vscode_mock.__setReadFileImplementation(read);
        const captured = await viewer.capture({ type: 'captureCellVersions', requestId: 'replaced',
            sourceGeneration: viewer.generation(), sheetIndex: 0, keys: ['0:0'] });
        expect(read).not.toHaveBeenCalled();
        expect(captured.cells).toEqual({});
    });

    it('keeps the last acknowledged generation when a versioned cell post is incomplete', async () => {
        const opened = await open_cell({ stored: '<c r="A1" t="e"><v>#DIV/0!</v></c>' });
        viewer = opened.viewer;
        const latest = { '0:0': { value: 'new text', base: '#DIV/0!' } };
        expect(await viewer.publish_cells(latest, 'a'.repeat(64))).toBe(true);
        const good = viewer.durable();
        expect(good.pendingEdits?.[0]?.cells['0:0']).toMatchObject({ baseDigest: 'a'.repeat(64) });
        const damaged = { value: 'bad', base: '0', storedValue: {
            value: 'bad', cell: { version: 'truncated', kind: 't' as const },
        } };
        expect(await viewer.publish_cells({ '0:1': damaged })).toBe(false);
        expect(viewer.durable()).toEqual(good);
        expect(viewer.warning).toHaveBeenCalledWith(expect.stringMatching(/recovery/i));
        const next = { '0:0': { value: 'fixed', base: '#DIV/0!' } };
        expect(await viewer.publish_cells(next, 'b'.repeat(64))).toBe(true);
        expect(viewer.durable().pendingEdits?.[0]?.cells['0:0']).toMatchObject({ value: 'fixed' });
    });

    it('finishes a delayed Copy before Save changes the source, then pastes the old version', async () => {
        const raw = build_fixture_xlsx({ sheets: [{
            name: 'Data',
            body: '<sheetData><row r="1"><c r="A1" t="e"><v>#DIV/0!</v></c><c r="B1"><v>1</v></c></row></sheetData>',
        }] });
        let release!: () => void;
        let hold = false;
        const delayed = new Promise<void>((resolve) => { release = resolve; });
        viewer = await open_xlsx(raw, {
            state: { excelFirstRowHeaders: { Data: 'off' } },
            host: { ...fake_viewer_host, fs: {
                ...fake_viewer_host.fs,
                read_file: async (uri) => {
                    if (hold) {
                        hold = false;
                        await delayed;
                    }
                    return fake_viewer_host.fs.read_file(uri);
                },
            } },
        });
        const generation = viewer.generation();
        hold = true;
        const capture = viewer.capture({
            type: 'captureCellVersions', requestId: 'copy', sheetIndex: 0,
            sourceGeneration: generation, keys: ['0:0'],
        });
        await vi.waitFor(() => expect(hold).toBe(false));
        const save = viewer.save([{ sheetIndex: 0, cells: { '0:0': make_dirty_entry('5', '#DIV/0!') } }], {
            storedCellKeys: [{ sheetIndex: 0, keys: [] }], liveCellVersions: [],
        });
        await vi.waitFor(() => expect(viewer!.messages().some((msg) => msg.type === 'saveOperationStarted')).toBe(true));
        expect(viewer.file.writes).toHaveLength(0);
        release();
        const { cells } = await capture;
        expect(cells['0:0']?.kind).toBe('e');
        expect(await save).toMatchObject({ success: true });
        await vi.waitFor(() => expect(viewer!.generation()).toBeGreaterThan(generation));
        await viewer.renew_session();
        const stale = await viewer.capture({
            type: 'captureCellVersions', sheetIndex: 0, keys: ['0:0'], sourceGeneration: generation, requestId: 'stale',
        });
        expect(stale.cells).toEqual({});
        const paste = make_dirty_entry('#DIV/0!', '1', undefined, undefined, undefined, undefined, {
            storedValue: { value: '#DIV/0!', cell: cells['0:0']! },
        });
        expect(await viewer.save([{ sheetIndex: 0, cells: { '0:1': paste } }], {
            liveCellVersions: [],
        })).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'B1')).toBe('<c r="B1" t="e"><v>#DIV/0!</v></c>');
    });

    it('discards a worker conflict if a refresh adopted different bytes while it was writing', async () => {
        const make = (a1: string) => build_fixture_xlsx({ sheets: [{
            name: 'Data',
            body: `<sheetData><row r="1">${a1}<c r="B1" t="e"><v>#N/A</v></c></row></sheetData>`,
        }] });
        let release!: () => void;
        const wait = new Promise<void>((resolve) => { release = resolve; });
        const write = vi.fn(async (job: Parameters<typeof run_xlsx_workbook_write_job>[0]) => {
            await wait;
            return run_xlsx_workbook_write_job(job);
        });
        viewer = await open_xlsx(make('<c r="A1"><v>12</v></c>'), {
            state: { excelFirstRowHeaders: { Data: 'off' } },
            host: { ...fake_viewer_host, xlsxWorkbookWriter: { write } },
        });
        const { cells } = await viewer.capture({
            type: 'captureCellVersions', requestId: 'old', sheetIndex: 0,
            sourceGeneration: viewer.generation(), keys: ['0:0', '0:1'],
        });
        const save = () => viewer!.save([{ sheetIndex: 0, cells: { '0:0': {
            base: '12', value: '#N/A',
            storedValue: { value: '#N/A', cell: cells['0:1']!, over: cells['0:0']! },
        } } }]);
        await viewer.change(make('<c r="A1" t="inlineStr"><is><t>12</t></is></c>'));
        await viewer.renew_session();
        const generation = viewer.generation();
        const pending = save();
        await vi.waitFor(() => expect(write).toHaveBeenCalled());
        const current = make('<c r="A1"><v>12.00</v></c>');
        const refresh = viewer.change(current);
        try {
            await vi.waitFor(() => expect(viewer!.generation()).toBeGreaterThan(generation));
        } finally {
            release();
        }
        const failed = await pending;
        await refresh;
        expect(failed.success).toBe(false);
        expect(failed).not.toHaveProperty('rejection');
        await viewer.renew_session();
        expect(await save()).toMatchObject({
            success: false, xlsxDigest: content_digest(current),
            rejection: { observedBases: { '0:0': { kind: 'n' } } },
        });
        expect(viewer.file.writes).toHaveLength(0);
    });

    it('binds a reopened draft conflict to the revision that supplied its file value', async () => {
        const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body:
            '<sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData>',
        }] });
        viewer = await open_xlsx(raw, { state: {
            excelFirstRowHeaders: { Data: 'off' },
            pendingEdits: [{ sheetName: 'Data', cells: {
                '0:0': { base: '12', value: '7', baseDigest: 'a'.repeat(64) },
            } }],
        } });
        await vi.waitFor(() => expect(viewer!.messages().some(message => message.type === 'saveResult')).toBe(true));
        expect(viewer.messages().find(message => message.type === 'saveResult')).toMatchObject({
            success: false, xlsxDigest: content_digest(raw),
            lifecycle: { operation: { saveRequestId: expect.stringMatching(/^rehydration:/) } },
            rejection: { observedBases: { '0:0': { value: '42' } } },
        });
        expect(viewer.file.writes).toHaveLength(0);
    });

    it.each(['indexed fill', 'rich text', 'unrelated color'])('follows only the palette entries the cell uses (%s)', async (kind) => {
        const rich = kind === 'rich text';
        const text = rich ? '1e3' : '12';
        const cell = await open_cell({
            stored: rich
                ? '<c r="A1" t="inlineStr"><is><r><rPr><color indexed="10"/></rPr><t>1e3</t></r></is></c>'
                : '<c r="A1" s="3"><v>12.00</v></c>',
            parts: { 'xl/styles.xml': (xml) => xml.replace('rgb="FFFFFF00"', 'indexed="10"')
                .replace('</styleSheet>', '<colors><indexedColors>' + '<rgbColor rgb="FF000000"/>'.repeat(10)
                    + '<rgbColor rgb="FFFF0000"/><rgbColor rgb="FF0000FF"/></indexedColors></colors></styleSheet>') },
        });
        viewer = cell.viewer;
        const original = viewer.file.bytes;
        const { cells } = await viewer.capture({
            type: 'captureCellVersions', requestId: 'color', sheetIndex: 0, keys: ['0:0'],
            sourceGeneration: viewer.generation(),
        });
        const unrelated = kind === 'unrelated color';
        const changed = with_parts(original, {
            'xl/styles.xml': part_text(original, 'xl/styles.xml')!.replace(unrelated ? 'FF0000FF' : 'FFFF0000', 'FF00FF00'),
        });
        await viewer.change(changed);
        await viewer.renew_session();
        if (!unrelated) {
            expect(await cell.save({ '0:0': { base: text, baseDigest: content_digest(original), value: '7' } }))
                .toMatchObject({ success: false, rejection: { reason: 'baseMismatch' } });
            expect(viewer.file.writes).toHaveLength(0);
        }
        expect(await cell.save({ '0:1': {
            base: '0', baseDigest: content_digest(changed), value: text,
            storedValue: { value: text, cell: cells['0:0']! },
        } })).toMatchObject({ success: true });
        const written = saved_cell(viewer.file.bytes, 'B1');
        if (unrelated) {
            expect(written).toBe('<c r="B1" s="3"><v>12.00</v></c>');
            expect(viewer.warning).not.toHaveBeenCalled();
        } else {
            expect(written).toContain(rich ? '>1e3</t>' : '<v>12.00</v>');
            expect(written).not.toMatch(/indexed=| s="3"/);
            expect(viewer.warning).toHaveBeenCalledWith(expect.stringMatching(/1 cell .*without the original formatting/));
        }
    });

    it('keeps the scalar and warns when the copied format refers to a changed theme', async () => {
        const theme = 'xl/theme/custom.xml';
        const cell = await open_cell({
            stored: '<c r="A1" s="3"><v>12.00</v></c>',
            parts: {
                'xl/styles.xml': (xml) => xml.replace('rgb="FFFFFF00"', 'theme="4"'),
                'xl/_rels/workbook.xml.rels': (xml) => xml.replace('</Relationships>',
                    '<Relationship Id="rTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme"'
                    + ' Target="theme/custom.xml"/></Relationships>'),
                [theme]: () => '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
                    + '<a:themeElements><a:clrScheme><a:accent1><a:srgbClr val="4F81BD"/></a:accent1></a:clrScheme></a:themeElements></a:theme>',
            },
        });
        viewer = cell.viewer;
        const { cells } = await viewer.capture({
            type: 'captureCellVersions', requestId: 'theme', sheetIndex: 0, keys: ['0:0'],
            sourceGeneration: viewer.generation(),
        });
        const changed = with_parts(viewer.file.bytes, {
            [theme]: part_text(viewer.file.bytes, theme)!.replace('4F81BD', 'FF0000'),
        });
        await viewer.change(changed);
        await viewer.renew_session();
        expect(await cell.save({ '0:1': {
            base: '0', baseDigest: content_digest(changed), value: '12',
            storedValue: { value: '12', cell: cells['0:0']! },
        } })).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'B1')).toBe('<c r="B1"><v>12.00</v></c>');
        expect(viewer.warning).toHaveBeenCalledWith(expect.stringMatching(/1 cell .*without the original formatting/));
    });

    it('reports a completed Save when both cleanup attempts fail, then retires only the journal on recovery', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>1</v></c>' });
        viewer = cell.viewer;
        const { file, store } = cell.viewer;
        const commit = store.store.compare_and_set.bind(store.store);
        const fail = vi.spyOn(store.store, 'compare_and_set').mockImplementation(async (...args) => {
            if (file.writes.length) throw new Error('State storage is unavailable');
            return commit(...args);
        });
        const error = vi.spyOn(vscode_mock.window, 'showErrorMessage');
        const result = await cell.save({ '0:0': { base: '1', value: '7', baseDigest: content_digest(file.bytes) } });
        expect(saved_cell(file.bytes, 'A1')).toContain('<v>7</v>');
        expect(result.success).toBe(true);
        expect(viewer.warning).toHaveBeenCalledWith(expect.stringMatching(/saved.*could not clear/i));
        expect(error).not.toHaveBeenCalledWith(expect.stringMatching(/Failed to save/));
        expect(viewer.durable().structuralRekeyIntent?.afterDigest).toBe(content_digest(file.bytes));
        expect(viewer.durable().pendingEdits?.[0]?.cells['0:0']).toMatchObject({ value: '7' });
        viewer.dispose();
        fail.mockRestore();
        simulate_process_restart_for_tests();
        viewer = await open_xlsx(file.bytes, { store });
        expect(viewer.durable().structuralRekeyIntent).toBeUndefined();
        expect(viewer.durable().pendingEdits).toBeUndefined();
        expect(viewer.file.writes).toHaveLength(0);
    });

    it('checks the actual edited cell after an unrelated external update', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>12.00</v></c>' });
        viewer = cell.viewer;
        const original = viewer.file.bytes;
        const xml = part_text(original, SHEET_PATH)!;
        const entry = { value: '7', base: '12', baseDigest: content_digest(original) };
        await viewer.change(with_parts(original, { [SHEET_PATH]: xml.replace('<v>0</v>', '<v>3</v>') }));
        await viewer.renew_session();
        expect(await cell.save({ '0:0': entry })).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toContain('<v>7</v>');
        expect(saved_cell(viewer.file.bytes, 'B1')).toContain('<v>3</v>');
    });

    it('settles a byte-identical versioned Save without replacing the workbook', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>1</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('12');
        const file = viewer.file;
        const bytes = file.bytes;
        const writes = file.writes.length;
        const copies = await viewer.capture({
            type: 'captureCellVersions', requestId: 'copy', sourceGeneration: viewer.generation(), sheetIndex: 0, keys: ['0:0'],
        });
        const entry = make_dirty_entry('12', '12', undefined, undefined, undefined, undefined, {
            storedValue: { value: '12', cell: copies.cells['0:0']! },
            formattingKnown: true,
        });
        expect(await viewer.save([{ sheetIndex: 0, cells: { '0:0': entry } }])).toMatchObject({ success: true });
        expect(Buffer.compare(file.bytes, bytes)).toBe(0);
        expect(file.writes).toHaveLength(writes);
        expect(viewer.durable().pendingEdits).toBeUndefined();
        expect(viewer.durable().structuralRekeyIntent).toBeUndefined();
    });

    it.each(['before', 'after'] as const)('recovers a versioned Save interrupted %s the workbook write', async (side) => {
        const cell = await open_cell({ stored: '<c r="A1" t="e"><v>#DIV/0!</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        const writes = viewer.file.writes.length;
        viewer.file.write = (bytes) => {
            if (side === 'after') {
                viewer!.file.bytes = bytes;
                viewer!.file.mtime += 1;
            }
            return new Promise<never>(() => {});
        };
        void viewer.save([{ sheetIndex: 0, cells: undone }]);
        await vi.waitFor(() => expect(viewer!.file.writes).toHaveLength(writes + 1));
        const durable = JSON.parse(stringify_stored_per_file_state(viewer.durable()));
        expect(durable.pendingEdits.version).toBe(3);
        expect(durable.pendingEdits.rekeyIntent).toBeDefined();
        const bytes = viewer.file.bytes;
        viewer.dispose();
        simulate_process_restart_for_tests();
        viewer = await open_xlsx(bytes, { state: decode_stored_per_file_state(durable) as import('../types').PerFileState });
        expect(viewer.durable().structuralRekeyIntent).toBeUndefined();
        if (side === 'before') {
            expect(viewer.durable().cellVersionPages).toHaveLength(1);
            expect(viewer.durable().pendingEdits?.[0]?.cells).toEqual(undone);
            expect(await viewer.save([{ sheetIndex: 0, cells: undone }])).toMatchObject({ success: true });
        }
        expect(viewer.durable().pendingEdits).toBeUndefined();
        expect(viewer.durable().cellVersionPages).toBeUndefined();
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe('<c r="A1" t="e"><v>#DIV/0!</v></c>');
    });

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

// Review repros (cycle 1): history across normalized reads, formula
// recalculation between Saves, layouts, link-only Saves, unrelated cuts and
// off-thread writes.
describe('Undo after Save restores the stored cell exactly, across other changes', () => {
    let viewer: OpenXlsx | undefined;
    afterEach(() => {
        viewer?.dispose();
        viewer = undefined;
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    });

    it('restores the exact number in a configured header', async () => {
        const original = '<c r="A1"><v>9007199254740993</v></c>';
        const cell = await open_cell({ stored: original, header: true });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        expect(undone[cell.key]?.storedValue?.cell).toMatchObject({ kind: 'n', version: expect.any(String) });
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(original);
    });

    it('undoes two saves on one cell and saves after an intervening formula recalc', async () => {
        const original = '<c r="A1"><v>9007199254740993</v></c>';
        const cell = await open_cell({ stored: original });
        viewer = cell.viewer;
        await cell.edit_and_save('=B1+1');
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe('<c r="A1"><f>B1+1</f><v>1</v></c>');
        await cell.edit_and_save('5', 1);
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe('<c r="A1"><f>B1+1</f><v>6</v></c>');
        await cell.edit_and_save('abc');
        const undone_once = cell.replay('undo');
        const undone_twice = { ...undone_once, ...cell.replay('undo', undone_once) };
        const undone_thrice = { ...undone_twice, ...cell.replay('undo', undone_twice) };
        expect(undone_thrice[cell.key]).toMatchObject({
            value: cell.shown.text,
            storedValue: { cell: { kind: 'n', version: expect.any(String) } },
        });
        const result = await cell.save(undone_thrice);
        expect({
            success: result.success,
            savedCell: saved_cell(viewer.file.bytes, 'A1'),
        }).toEqual({ success: true, savedCell: original });
    });

    it('checks the stored base when redoing a value Excel normalized', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>9007199254740993</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('1.0');
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe('<c r="A1"><v>1.0</v></c>');
        const current = await build_source_from_buffer(viewer.file.bytes, 'undo.xlsx');
        const parsed = cell_edit_base(
            (current.read_rows(0, 0, 1).rows[0] as unknown as EditableSourceCell[])[0]!,
            'markdown',
        );
        current.close();
        expect(parsed.text).toBe('1');
        cell.file.set(cell.key, history_value(parsed.text, parsed.rich, parsed.formula));
        const since = cell.physical_revision();
        expect(await cell.save(cell.replay('undo'))).toMatchObject({ success: true });
        await cell.settle(since);
        const previous = saved_cell(viewer.file.bytes, 'A1')!;
        expect(previous).toBe('<c r="A1"><v>9007199254740993</v></c>');
        const sheet = part_text(viewer.file.bytes, SHEET_PATH)!;
        const external = '<c r="A1"><v>9007199254740992</v></c>';
        await viewer.change(with_parts(viewer.file.bytes, { [SHEET_PATH]: sheet.replace(previous, external) }));
        const redone = cell.replay('redo');
        const result = await cell.save(redone);
        expect({
            success: result.success,
            savedCell: saved_cell(viewer.file.bytes, 'A1'),
        }).toEqual({ success: false, savedCell: external });
    });

    it('restores the exact number in a Save that also inserts a row', async () => {
        const original = '<c r="A1"><v>9007199254740993</v></c>';
        const cell = await open_cell({ stored: original });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        const insert = await viewer.insert({ requestId: 'insert', anchor: 0, side: 'after' });
        expect(insert).toMatchObject({ granted: true });
        await viewer.settle('insert', true);
        const id = insert.rowIds![0]!;
        const result = await viewer.save([{
            sheetIndex: 0,
            cells: undone,
            structural: {
                formatTemplates: [insert.formatTemplate!],
                appendedRows: [{
                    id, origin: 'insert', cells: { 0: { value: 'inserted' } },
                    createdOrder: 1, formatTemplateId: insert.formatTemplate!.id,
                }],
                appendBasis: insert.appendBasis!,
                rowLayout: {
                    runs: [
                        { kind: 'source', start: 0, count: 1 },
                        { kind: 'pending', ids: [id] },
                        { kind: 'source', start: 1, count: 1 },
                    ],
                    removedSourceRows: [],
                    discardedPendingRows: [],
                },
                structuralBasis: viewer.basis(0),
            },
        }]);
        expect(result).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A2')).toContain('inserted');
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(original);
    });

    it('reverses the implicit cell created by clearing a display-only hyperlink', async () => {
        const link = { kind: 'internal', location: 'Data!B1' } as const;
        const cell = await open_cell({
            stored: '', offThread: true,
            parts: { [SHEET_PATH]: (xml) => xml.replace('</sheetData>',
                '</sheetData><hyperlinks><hyperlink ref="A1" location="Data!B1" display="1e3"/></hyperlinks>') },
        });
        viewer = cell.viewer;
        const clear = make_dirty_entry('1e3', '1e3', undefined, undefined, null, link);
        const delta = build_cell_history_delta({
            worksheet: SHEET, sourceRow: 0, sourceColumn: 0,
            before: absent_overlay(), after: overlay_state_from_dirty_entry(clear),
            persistedValue: cell.shown, persistedHyperlink: link,
        });
        cell.history.stage_record({ label: 'Clear link', changes: [{ kind: 'cell', delta: delta! }] }).commit();
        expect(dirty_entry_writes_value(clear)).toBe(false);
        const since = cell.physical_revision();
        const result = await cell.save({ '0:0': clear }, { storedCellKeys: [{ sheetIndex: 0, keys: ['0:0'] }] });
        expect(result).toMatchObject({ success: true, storedCells: [{ cells: [{
            sourceRow: 0, sourceColumn: 0, before: { kind: 'x' }, after: { kind: 't' },
        }] }] });
        const promoted = saved_cell(viewer.file.bytes, 'A1');
        expect(promoted).toContain('1e3');
        await cell.settle(since);
        for (const direction of ['undo', 'redo', 'undo'] as const) {
            const entries = cell.replay(direction);
            expect(entries[cell.key]).toMatchObject({
                value: '1e3', link: direction === 'undo' ? link : null,
                storedValue: { over: { kind: direction === 'undo' ? 't' : 'x' } },
            });
            expect(dirty_entry_writes_value(entries[cell.key]!)).toBe(true);
            expect(keeps_stored_text(entries[cell.key]!)).toBe(true);
            const revision = cell.physical_revision();
            expect(await cell.save(entries)).toMatchObject({ success: true });
            expect(saved_cell(viewer.file.bytes, 'A1')).toBe(direction === 'undo' ? undefined : promoted);
            if (direction === 'undo') expect(part_text(viewer.file.bytes, SHEET_PATH)).toContain('display="1e3"');
            else expect(part_text(viewer.file.bytes, SHEET_PATH)).not.toContain('<hyperlink ');
            await cell.settle(revision);
            expect(await cell.reread()).toBe('1e3');
        }
    });

    it('keeps the guard across a subsequent link-only Save', async () => {
        const cell = await open_cell({ stored: '<c r="A1" t="e"><v>#DIV/0!</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('9007199254740992');
        const previous = saved_cell(viewer.file.bytes, 'A1')!;
        const external = '<c r="A1"><v>9007199254740993</v></c>';
        const sheet = part_text(viewer.file.bytes, SHEET_PATH)!;
        await viewer.change(with_parts(viewer.file.bytes, { [SHEET_PATH]: sheet.replace(previous, external) }));
        await cell.link_and_save({ kind: 'external', target: 'https://example.test/' });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(external);
        const undoLink = cell.replay('undo');
        const undoBoth = { ...undoLink, ...cell.replay('undo', undoLink) };
        expect(undoBoth[cell.key]).toMatchObject({
            value: '#DIV/0!', link: null, storedValue: { over: { kind: 't', version: expect.any(String) } },
        });
        expect(await cell.save(undoBoth)).toMatchObject({ success: false });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(external);
    });

    it('undoes an earlier link-only Save without changing the current stored value', async () => {
        const original = '<c r="A1"><v>9007199254740993</v></c>';
        const cell = await open_cell({ stored: original });
        viewer = cell.viewer;
        await cell.link_and_save({ kind: 'external', target: 'https://example.test/' });
        await cell.edit_and_save('abc');
        const since = cell.physical_revision();
        expect(await cell.save(cell.replay('undo'))).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(original);
        await cell.settle(since);
        const sheet = part_text(viewer.file.bytes, SHEET_PATH)!;
        const external = '<c r="A1"><v>9007199254740992</v></c>';
        await viewer.change(with_parts(viewer.file.bytes, { [SHEET_PATH]: sheet.replace(original, external) }));
        const undoLink = cell.replay('undo');
        expect(dirty_entry_writes_value(undoLink[cell.key]!)).toBe(false);
        expect(await cell.save(undoLink)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(external);
    });

    it('keeps the exact number but drops a copied style whose index was reused before Paste', async () => {
        const cell = await open_cell({
            stored: '<c r="A1"><v>1</v></c>', others: '<c r="B1" s="4"><v>4.50</v></c>',
            numberFormats: ['0.00'],
        });
        viewer = cell.viewer;
        const copied = await viewer.capture({
            type: 'captureCellVersions', requestId: 'copy', sheetIndex: 0,
            sourceGeneration: viewer.generation(), keys: ['0:1'],
        });
        const styles = part_text(viewer.file.bytes, 'xl/styles.xml')!;
        await viewer.change(with_parts(viewer.file.bytes, {
            'xl/styles.xml': styles.replace('formatCode="0.00"', 'formatCode="0.00%"'),
        }));
        await viewer.renew_session();
        const pasted = make_dirty_entry('4.5', '1', undefined, undefined, undefined, undefined, {
            storedValue: { value: '4.5', cell: copied.cells['0:1']! },
        });
        expect(await cell.save({ '0:0': pasted })).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1"><v>4.50</v></c>');
        expect(viewer.warning).toHaveBeenCalledWith(expect.stringMatching(/1 cell.*Data.*format/i));
    });

    it('keeps two same-text pastes above an unrelated cut across Save, Undo and Redo', async () => {
        const cell = await open_cell({
            stored: '<c r="A1" s="4"><v>12</v></c>',
            others: '<c r="B1"><v>0</v></c><c r="C1" s="5"><v>12</v></c><c r="D1"><v>12</v></c>',
            numberFormats: ['0.0', '0.00'],
        });
        viewer = cell.viewer;
        const copied = await viewer.capture({
            type: 'captureCellVersions', requestId: 'copy', sheetIndex: 0,
            sourceGeneration: viewer.generation(), keys: ['0:2', '0:3'],
        });
        const cut = make_dirty_entry('0', '', undefined, undefined, undefined, undefined, {
            valueEditOrder: 1, movedFrom: { row: 0, col: 1, order: 1, content: { row: 0, col: 1 } },
        });
        const cutDelta = build_cell_history_delta({
            worksheet: SHEET, sourceRow: 1, sourceColumn: 1, before: absent_overlay(),
            after: overlay_state_from_dirty_entry(cut), persistedValue: history_value(''), persistedHyperlink: null,
        })!;
        cell.history.stage_record({ label: 'Cut', changes: [{ kind: 'cell', delta: cutDelta }] }).commit();
        let before: CellOverlayState = absent_overlay();
        let paste: CsvDirtyEntry;
        for (const key of ['0:2', '0:3']) {
            paste = make_dirty_entry('12', '12', undefined, undefined, undefined, undefined, {
                formattingKnown: true, writeValue: true, storedValue: { value: '12', cell: copied.cells[key]! },
            });
            const after = overlay_state_from_dirty_entry(paste);
            const delta = build_cell_history_delta({
                worksheet: SHEET, sourceRow: 0, sourceColumn: 0, before, after,
                persistedValue: cell.shown, persistedHyperlink: null,
            });
            expect(delta).toBeDefined();
            cell.history.stage_record({ label: 'Paste', changes: [{ kind: 'cell', delta: delta! }] }).commit();
            before = after;
        }
        const save = async (cells: Record<string, CsvDirtyEntry>, style?: number) => {
            const revision = cell.physical_revision();
            expect(await cell.save(cells)).toMatchObject({ success: true });
            await cell.settle(revision);
            const xml = saved_cell(cell.viewer.file.bytes, 'A1')!;
            expect(xml).toContain('<v>12</v>');
            expect(/ s="(\d+)"/.exec(xml)?.[1]).toBe(style?.toString());
        };
        await save({
            '0:0': paste!, '0:1': make_dirty_entry('', '0', undefined, undefined, undefined, undefined, { valueEditOrder: 1 }),
            '1:1': cut,
        });
        expect(cell.history.snapshot().undoStack.map((entry) => entry.action.label)).toEqual(['Paste', 'Paste']);
        const first = cell.replay('undo');
        expect(first['0:0']?.storedValue?.over).toEqual(copied.cells['0:3']);
        await save(first, 5);
        await save(cell.replay('undo'), 4);
        expect(peek_history(cell.history.snapshot(), 'undo').kind).toBe('blocked');
        await save(cell.replay('redo'), 5);
        await save(cell.replay('redo'));
    });

    it('restores an unchanged guarded number when an unrelated cut moves cells', async () => {
        const original = '<c r="A1"><v>9007199254740993</v></c>';
        const cell = await open_cell({ stored: original });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        undone['0:1'] = make_dirty_entry('', '0', undefined, undefined, undefined, undefined, { valueEditOrder: 1 });
        undone['1:1'] = make_dirty_entry('0', '', undefined, undefined, undefined, undefined, {
            valueEditOrder: 1, movedFrom: { row: 0, col: 1, order: 1, content: { row: 0, col: 1 } },
        });
        const result = await cell.save(undone);
        expect(result).toMatchObject({ success: true });
        expect(result).toMatchObject({ storedCells: [{ cells: [{ sourceRow: 0, sourceColumn: 0 }] }] });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(original);
        expect(saved_cell(viewer.file.bytes, 'B2')).toBe('<c r="B2"><v>0</v></c>');
    });

    it('uses the numeric type of a recalculated formula result with identical cache text', async () => {
        const formula = 'B1';
        const original = `<c r="A1" t="b"><f>${formula}</f><v>1</v></c>`;
        const cell = await open_cell({ stored: original, others: '<c r="B1" t="b"><v>1</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const current = await build_source_from_buffer(viewer.file.bytes, 'undo.xlsx');
        const base = cell_edit_base(
            (current.read_rows(0, 0, 1).rows[0] as unknown as EditableSourceCell[])[1]!,
            'markdown',
        );
        current.close();
        const undone = cell.replay('undo');
        undone['0:1'] = make_dirty_entry('1.0', base.text, undefined, base.rich, undefined, undefined, { formattingKnown: true });
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'B1')).toBe('<c r="B1"><v>1.0</v></c>');
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(`<c r="A1"><f>${formula}</f><v>1</v></c>`);
    });

    it('round trips two edits across separate Saves and saved undo and redo steps', async () => {
        const original = '<c r="A1"><v>9007199254740993</v></c>';
        const cell = await open_cell({ stored: original, offThread: true });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const first = saved_cell(viewer.file.bytes, 'A1');
        await cell.edit_and_save('42');
        const second = saved_cell(viewer.file.bytes, 'A1');
        for (const [direction, expected] of [
            ['undo', first], ['undo', original], ['redo', first], ['redo', second],
        ] as const) {
            const since = cell.physical_revision();
            expect(await cell.save(cell.replay(direction))).toMatchObject({ success: true });
            expect(saved_cell(viewer.file.bytes, 'A1')).toBe(expected);
            await cell.settle(since);
        }
    });
    it('lets a restore conflict over a cell it cannot describe be acknowledged, then writes the restore', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>9007199254740993</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const saved = saved_cell(cell.viewer.file.bytes, 'A1')!;
        const sheet = part_text(cell.viewer.file.bytes, SHEET_PATH)!;
        // Another program leaves an attribute this version can't describe.
        const odd = saved.replace('<c r="A1"', '<c r="A1" zz="1"');
        await cell.viewer.change(with_parts(cell.viewer.file.bytes, { [SHEET_PATH]: sheet.replace(saved, odd) }));
        const undone = cell.replay('undo');
        const refused = await cell.save(undone) as { success: boolean; rejection?: { observedBases?: Record<string, CsvObservedFileBase> } };
        expect(refused).toMatchObject({ success: false, rejection: { reason: 'baseMismatch' } });
        // The grid adopts the host's read, and the person saves again.
        const store = create_edit_session_store({ session_id: 's' }, undone);
        store.observe_file_bases('s', new Map(Object.entries(refused.rejection!.observedBases!)), { read_by_host: true });
        expect(store.get(cell.key)).toMatchObject({ fileKindUnknown: true });
        expect(store.get(cell.key)!.storedValue?.over).toBeUndefined();
        store.acknowledge_reported_kinds('s');
        const again = store.get(cell.key) as CsvDirtyEntry;
        expect(again.fileKindUnknown).toBeUndefined();
        expect(await cell.save({ [cell.key]: again })).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1"><v>9007199254740993</v></c>');
    }, 60_000);
    it('reports a conflict, not a failed write, when another program compacted the styles a restore names', async () => {
        const cell = await open_cell({ stored: '<c r="A1" s="4"><v>45078.5</v></c>', numberFormats: ['yyyy-mm-dd hh:mm'] });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const styles = part_text(cell.viewer.file.bytes, 'xl/styles.xml')!;
        const compact = styles.replace(/<cellXfs[^>]*>[\s\S]*?<\/cellXfs>/, '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>');
        const sheet = part_text(cell.viewer.file.bytes, SHEET_PATH)!;
        const saved = saved_cell(cell.viewer.file.bytes, 'A1')!;
        // The same text, now unstyled, as a program that rewrites the workbook leaves it.
        const rewritten = '<c r="A1" t="inlineStr"><is><t>abc</t></is></c>';
        await cell.viewer.change(with_parts(cell.viewer.file.bytes, { 'xl/styles.xml': compact, [SHEET_PATH]: sheet.replace(saved, rewritten) }));
        const writes = cell.viewer.file.writes.length;
        const result = await cell.save(cell.replay('undo'));
        expect(result).toMatchObject({ success: false, rejection: { reason: 'baseMismatch', keys: [cell.key] } });
        expect(cell.viewer.file.writes.length).toBe(writes);
    }, 60_000);

    it('writes the text of an acknowledged restore whose style the workbook no longer has', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>7</v></c>' });
        viewer = cell.viewer;
        const restore = make_dirty_entry('x', cell.shown.text, undefined, undefined, undefined, undefined, {
            formattingKnown: true,
            storedValue: { value: 'x', cell: { t: 'inlineStr', s: 400, is: [{ n: 't', c: ['x'] }] } },
        });
        expect(await cell.save({ [cell.key]: restore })).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1" t="inlineStr"><is><t xml:space="preserve">x</t></is></c>');
    }, 60_000);
    it('writes the text as typed when a restore\'s stored cell reads as other text', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>7</v></c>' });
        viewer = cell.viewer;
        const forged = make_dirty_entry('abc', cell.shown.text, undefined, undefined, undefined, undefined, {
            formattingKnown: true,
            storedValue: { value: 'abc', cell: { v: '5' } },
        });
        expect(await cell.save({ [cell.key]: forged })).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1" t="inlineStr"><is><t xml:space="preserve">abc</t></is></c>');
    }, 60_000);
    it('reports only the written cells the renderer asks for, and every restore the Save writes', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>9007199254740993</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        const cells = { ...undone, '0:1': make_dirty_entry('5', '0', undefined, undefined, undefined, undefined, { formattingKnown: true }) };
        const result = await cell.viewer.save([{ sheetIndex: 0, cells }], { storedCellKeys: [{ sheetIndex: 0, keys: [] }] }) as { storedCells?: unknown };
        // A1 is a restore, which the guard reads; B1 isn't asked for.
        expect(own_saved_stored_cells(result.storedCells)?.[0]?.cells.map((write) => [write.sourceRow, write.sourceColumn]))
            .toEqual([[0, 0]]);
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1"><v>9007199254740993</v></c>');
    }, 60_000);
    it.each([
        ['past the receipt\'s bounds', () => Array.from({ length: MAX_STORED_CELL_RECEIPT_CELLS + 1 }, (_, row) => `${row}:0`)],
        ['not a valid list', () => ['not a key']],
    ])('uses the actual written cells when the requested keys are %s', async (_name, keys) => {
        const original = '<c r="A1"><v>9007199254740993</v></c>';
        const cell = await open_cell({ stored: original });
        viewer = cell.viewer;
        await cell.edit_and_save('abc', 0, { storedCellKeys: [{ sheetIndex: 0, keys: keys() }] });
        const undone = cell.replay('undo');
        expect(undone[cell.key]!.storedValue?.cell).toHaveProperty('version');
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe(original);
    }, 60_000);

    it('restores the stored cell exactly across a Save that cleared the cell and its Undo', async () => {
        const original = '<c r="A1"><v>9007199254740993</v></c>';
        const cell = await open_cell({ stored: original });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        await cell.edit_and_save('');
        let revision = cell.physical_revision();
        expect(await cell.save(cell.replay('undo'))).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1" t="inlineStr"><is><t xml:space="preserve">abc</t></is></c>');
        await cell.settle(revision);
        revision = cell.physical_revision();
        const undone = cell.replay('undo');
        expect(undone[cell.key]!.storedValue?.cell).toMatchObject({ kind: 'n', version: expect.any(String) });
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe(original);
    }, 60_000);
    it.each([false, true])('keeps a pinned number when a later Save has no receipt (omit a real receipt %s)', async (omitReceipt) => {
        const cell = await open_cell({ stored: '<c r="A1"><v>9007199254740993</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        await cell.edit_and_save('xyz', 0, {
            storedCellKeys: [{ sheetIndex: 0, keys: omitReceipt ? [cell.key] : [] }], omitReceipt,
        });
        const revision = cell.physical_revision();
        expect(await cell.save(cell.replay('undo'))).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1" t="inlineStr"><is><t xml:space="preserve">abc</t></is></c>');
        await cell.settle(revision);
        const undone = cell.replay('undo');
        expect(undone[cell.key]!.storedValue?.cell).toHaveProperty('version');
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(cell.viewer.file.bytes, 'A1')).toBe('<c r="A1"><v>9007199254740993</v></c>');
    }, 60_000);
});

describe('Undo after Save restores the stored cell exactly, through the host\'s refresh', () => {
    let viewer: OpenXlsx | undefined;
    afterEach(() => {
        viewer?.dispose();
        viewer = undefined;
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    });

    it.each<[string, Fixture, string, string]>([
        ['scientific', {stored: '<c r="A1"><v>9007199254740993</v></c>'}, '1e3', '1000'],
        ['date', {stored: '<c r="A1" s="4"><v>45078.5</v></c>', numberFormats: ['m/d/yy']}, '2025-03-04', '2025-03-04T00:00:00.000Z'],
    ])('Undo-Save after refreshed normalized %s', async (_name, fixture, typed, shown) => {
        const cell = await open_cell(fixture);
        viewer = cell.viewer;
        await cell.edit_and_save(typed);
        const stale = cell.replay('undo');
        expect(stale[cell.key]?.base).toBe(typed);
        expect(await cell.save(stale)).toMatchObject({ success: false, rejection: { reason: 'baseMismatch' }});
        cell.replay('redo', stale);
        const current = await build_source_from_buffer(viewer.file.bytes, 'undo.xlsx');
        const parsed = cell_edit_base(
            (current.read_rows(0, 0, 1).rows[0] as unknown as EditableSourceCell[])[0]!,
            'markdown',
        );
        current.close();
        expect(parsed.text).toBe(shown);
        cell.file.set(cell.key, history_value(parsed.text, parsed.rich, parsed.formula));
        const restored = cell.replay('undo');
        expect(restored[cell.key]).toMatchObject({ observedBase: { value: shown }, storedValue: { cell: { kind: 'n', version: expect.any(String) } } });
        expect(await cell.save(restored)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(fixture.stored);
    });
});

describe('Undo after Save restores the stored cell exactly, or reports a conflict', () => {
    let viewer: OpenXlsx | undefined;
    afterEach(() => {
        viewer?.dispose();
        viewer = undefined;
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    });

    async function refresh_value(cell: Awaited<ReturnType<typeof open_cell>>) {
        const source = await build_source_from_buffer(cell.viewer.file.bytes, 'undo.xlsx');
        try {
            const base = cell_edit_base((source.read_rows(0, 0, 1).rows[0] as unknown as EditableSourceCell[])[0]!, 'markdown');
            cell.file.set(cell.key, history_value(base.text, base.rich, base.formula));
            return base.text;
        } finally {
            source.close();
        }
    }

    it.each<[string, Fixture, string]>([
        ['scientific', {stored: '<c r="A1"><v>9007199254740993</v></c>'}, '1e3'],
        ['date', {stored: '<c r="A1" s="4"><v>45078.5</v></c>', numberFormats: ['m/d/yy']}, '2025-03-04'],
    ])('cycles saved Undo and Redo through two refreshed writes of %s', async (_name, fixture, typed) => {
        const cell = await open_cell(fixture);
        viewer = cell.viewer;
        await cell.edit_and_save(typed);
        const first = saved_cell(viewer.file.bytes, 'A1');
        await refresh_value(cell);
        await cell.edit_and_save('xyz');
        const second = saved_cell(viewer.file.bytes, 'A1');
        await refresh_value(cell);
        for (const [index, [direction, expected]] of [
            ['undo', first], ['undo', fixture.stored], ['redo', first], ['redo', second],
        ].entries()) {
            const revision = cell.physical_revision();
            let replayed: Record<string, CsvDirtyEntry>;
            try {
                replayed = cell.replay(direction as HistoryDirection);
            } catch (error) {
                throw new Error(`Step ${index + 1}: ${direction} with persisted text ${cell.file.get(cell.key)?.text}: ${error}`);
            }
            const result = await cell.save(replayed);
            expect(result).toMatchObject({ success: true });
            expect(saved_cell(viewer.file.bytes, 'A1')).toBe(expected);
            await cell.settle(revision);
            await refresh_value(cell);
        }
    });

    it('rejects a mismatched styled number restore', async () => {
        const cell = await open_cell({ stored: '<c r="A1" s="4"><v>7</v></c>', numberFormats: ['0.00%'] });
        viewer = cell.viewer;
        const restored = make_dirty_entry('SKU123', cell.shown.text, undefined, cell.shown.runs, undefined, undefined, {
            formattingKnown: true,
            storedValue: { value: 'SKU123', cell: { s: 4, v: '5' }, over: { s: 4, v: '7' } },
        });
        // Its style shows 5 as 500.00%, not SKU123: a conflict, never the 5.
        const result = await cell.save({ [cell.key]: restored });
        if (result.success) expect(await refresh_value(cell)).toBe('SKU123');
        else expect(result).toMatchObject({ rejection: { reason: 'baseMismatch' } });
        expect(saved_cell(viewer.file.bytes, 'A1')).not.toContain('<v>5</v>');
    });

    it('preserves number format semantics or conflicts after external reassignment of a style', async () => {
        const cell = await open_cell({ stored: '<c r="A1" s="4"><v>45078.5</v></c>', numberFormats: ['yyyy-mm-dd hh:mm'] });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const styles = part_text(viewer.file.bytes, 'xl/styles.xml')!;
        const changed = styles.replace('yyyy-mm-dd hh:mm', '0.00%');
        expect(changed).not.toBe(styles);
        await viewer.change(with_parts(viewer.file.bytes, { 'xl/styles.xml': changed }));
        await refresh_value(cell);
        const result = await cell.save(cell.replay('undo'));
        if (result.success) expect(await refresh_value(cell)).toBe(cell.shown.text);
        else expect(result).toMatchObject({ rejection: { reason: 'baseMismatch' } });
    });
});

it('restores a Header Row name with runs of spaces as typed, keeping the structured references renamed with it bound', async () => {
    const original = '<c r="A1" t="inlineStr"><is><t xml:space="preserve">  Some   Name  </t></is></c>';
    const cell = await open_cell({
        stored: original,
        others: '<c r="B1" t="inlineStr"><is><t>Result</t></is></c>',
        header: true,
        parts: { [SHEET_PATH]: (xml) => xml.replace('<c r="A2"><v>1</v></c>', '<c r="A2"><v>1</v></c><c r="B2"><f>[@Some   Name]</f><v>1</v></c>') },
    });
    try {
        await cell.edit_and_save('Replacement');
        expect(saved_cell(cell.viewer.file.bytes, 'B2')).toContain('<f>[@Replacement]</f>');
        expect(await cell.reread()).toBe('Replacement');
        expect(await cell.save(cell.replay('undo'))).toMatchObject({ success: true });
        // As main writes a Header Row name: its committed form, which the
        // rename of the formula's reference uses too.
        const source = await build_source_from_buffer(cell.viewer.file.bytes, 'undo.xlsx', { excelHeaderOverrides: { Data: 'on' } });
        try {
            const name = source.meta().sheets[0]!.columnNames![0];
            expect(name).toBe('Some Name');
            expect(saved_cell(cell.viewer.file.bytes, 'B2')).toContain(`<f>[@${name}]</f>`);
        } finally {
            source.close();
        }
    } finally {
        cell.viewer.dispose();
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    }
});

it('retargets a restored formula through a row insertion in the same Save', async () => {
    const cell = await open_cell({ stored: '<c r="A1"><f>A2</f><v>1</v></c>' });
    const { viewer } = cell;
    try {
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        expect(undone[cell.key]?.storedValue?.cell).toMatchObject({ kind: 'f', version: expect.any(String) });
        const insert = await viewer.insert({ requestId: 'insert', anchor: 0, side: 'after' });
        expect(insert).toMatchObject({ granted: true });
        await viewer.settle('insert', true);
        const id = insert.rowIds![0]!;
        const result = await viewer.save([{
            sheetIndex: 0,
            cells: undone,
            structural: {
                formatTemplates: [insert.formatTemplate!],
                appendedRows: [{
                    id, origin: 'insert', cells: { 0: { value: '200' } },
                    createdOrder: 1, formatTemplateId: insert.formatTemplate!.id,
                }],
                appendBasis: insert.appendBasis!,
                rowLayout: {
                    runs: [
                        { kind: 'source', start: 0, count: 1 },
                        { kind: 'pending', ids: [id] },
                        { kind: 'source', start: 1, count: 1 },
                    ],
                    removedSourceRows: [],
                    discardedPendingRows: [],
                },
                structuralBasis: viewer.basis(0),
            },
        }]);
        expect(result).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A2')).toContain('<v>200</v>');
        expect(saved_cell(viewer.file.bytes, 'A3')).toContain('<v>1</v>');
        expect(saved_cell(viewer.file.bytes, 'A1')).toContain('<f>A3</f>');
    } finally {
        viewer.dispose();
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    }
});

describe('Undo after Save writes a restored formula as this Save rewrites it', () => {
    let viewer: OpenXlsx | undefined;
    afterEach(() => {
        viewer?.dispose();
        viewer = undefined;
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    });

    it('retargets a restored formula to a cell a cut in the same Save moves', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><f>A2</f><v>1</v></c>' });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        expect(undone[cell.key]?.storedValue?.cell).toMatchObject({ kind: 'f', version: expect.any(String) });
        undone['1:0'] = make_dirty_entry('', '1', undefined, undefined, undefined, undefined, { valueEditOrder: 1 });
        undone['1:1'] = make_dirty_entry('1', '', undefined, undefined, undefined, undefined, {
            valueEditOrder: 1, movedFrom: { row: 1, col: 0, order: 1, content: { row: 1, col: 0 } },
        });
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'B2')).toBe('<c r="B2"><v>1</v></c>');
        expect(saved_cell(viewer.file.bytes, 'A1')).toContain('<f>B2</f>');
    });

    it('renames a restored formula\'s structured reference with a column the same Save renames', async () => {
        const inline = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
        viewer = await open_xlsx(build_fixture_xlsx({
            sheets: [{
                name: 'Data',
                body: `<sheetData><row r="1">${inline('A1', 'Old')}${inline('B1', 'Other')}</row>`
                    + `<row r="2"><c r="A2"><v>1</v></c>${inline('B2', 'abc')}</row></sheetData>`,
            }],
        }), { state: { excelFirstRowHeaders: { Data: 'on' } } });
        const restore = make_dirty_entry('=[@Old]', 'abc', undefined, undefined, undefined, undefined, {
            formattingKnown: true,
            storedValue: {
                value: '=[@Old]',
                cell: { f: '[@Old]', v: '1' },
                over: { t: 'inlineStr', is: [{ n: 't', c: ['abc'] }] },
            },
        });
        const rename = make_dirty_entry('New', 'Old', undefined, undefined, undefined, undefined, { formattingKnown: true });
        expect(await viewer.save([{ sheetIndex: 0, cells: { '0:0': rename, '1:1': restore } }])).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'B2')).toContain('<f>[@New]</f>');
    });

    it('writes a Header Row formula a restore puts back as its text, as typed', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><f>A2</f><v>1</v></c>', header: true });
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).not.toContain('<f>');
    });
});

describe('Undo after Save restores a formatted number exactly, under the workbook\'s own formats', () => {
    let viewer: OpenXlsx | undefined;
    afterEach(() => {
        viewer?.dispose();
        viewer = undefined;
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    });

    // Style 3 takes a built-in format in place of its fill.
    const built_in = (id: number) => ({
        'xl/styles.xml': (text: string) => text.replace('<xf numFmtId="0" fontId="0" fillId="2"', `<xf numFmtId="${id}" fontId="0" fillId="2"`),
    });
    it.each<[string, Fixture]>([
        ['a built-in date', { stored: '<c r="A1" s="3"><v>45078</v></c>', parts: built_in(14) }],
        ['a built-in date and time', { stored: '<c r="A1" s="3"><v>45078.5</v></c>', parts: built_in(22) }],
        ['a time of day', { stored: '<c r="A1" s="4"><v>0.75</v></c>', numberFormats: ['h:mm:ss'] }],
        ['a date in the 1904 date system', {
            stored: '<c r="A1" s="4"><v>43616</v></c>',
            numberFormats: ['yyyy-mm-dd'],
            parts: { 'xl/workbook.xml': (text: string) => text.replace('<bookViews>', '<workbookPr date1904="1"/><bookViews>') },
        }],
        ['a number under a date section it is not shown in', { stored: '<c r="A1" s="4"><v>45078</v></c>', numberFormats: ['[>50000]yyyy-mm-dd;0'] }],
        ['a negative number under a multi-section format', { stored: '<c r="A1" s="4"><v>-5.25</v></c>', numberFormats: ['0.00;[Red]-0.00;"zero"'] }],
        ['a built-in percent', { stored: '<c r="A1" s="2"><v>0.25</v></c>' }],
        ['a currency', { stored: '<c r="A1" s="4"><v>1234.5</v></c>', numberFormats: ['"$"#,##0.00'] }],
    ])('restores %s', async (_name, fixture) => {
        const cell = await open_cell(fixture);
        viewer = cell.viewer;
        await cell.edit_and_save('abc');
        const undone = cell.replay('undo');
        expect(undone[cell.key]?.storedValue?.cell).toBeDefined();
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(fixture.stored);
    });

    it('writes the text of an acknowledged restore its style would show as another number', async () => {
        const cell = await open_cell({ stored: '<c r="A1" s="4"><v>7</v></c>', numberFormats: ['0.00%'] });
        viewer = cell.viewer;
        const restored = make_dirty_entry('SKU123', cell.shown.text, undefined, cell.shown.runs, undefined, undefined, {
            formattingKnown: true,
            storedValue: { value: 'SKU123', cell: { s: 4, v: '5' } },
        });
        expect(await cell.save({ [cell.key]: restored })).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe('<c r="A1" s="4" t="inlineStr"><is><t xml:space="preserve">SKU123</t></is></c>');
    });
});

describe('Undo after Save restores the stored cell when the file already reads as its text', () => {
    let viewer: OpenXlsx | undefined;
    afterEach(() => {
        viewer?.dispose();
        viewer = undefined;
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    });

    it.each<[string, Fixture, string]>([
        ['the number 1 saved as 1.0', { stored: '<c r="A1"><v>1</v></c>' }, '1.0'],
        ['the number 1000 saved as 1e3', { stored: '<c r="A1"><v>1000</v></c>' }, '1e3'],
        ['the text 1000 saved as 1e3', { stored: '<c r="A1" t="inlineStr"><is><t>1000</t></is></c>' }, '1e3'],
        ['a shared string 1000 saved as 1e3', { stored: '<c r="A1" t="s"><v>1</v></c>', sharedStrings: ['x', '1000'] }, '1e3'],
    ])('restores %s', async (_name, fixture, typed) => {
        const cell = await open_cell(fixture);
        viewer = cell.viewer;
        await cell.edit_and_save(typed);
        // The refresh shows the saved cell as the text the original read as.
        expect(await cell.reread()).toBe(cell.shown.text);
        const undone = cell.replay('undo');
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(fixture.stored);
    });

    it('puts back the stored cell the person saves anyway after a conflict, though the file reads as its text', async () => {
        const original = '<c r="A1" t="inlineStr"><is><t>1000</t></is></c>';
        const cell = await open_cell({ stored: original });
        viewer = cell.viewer;
        await cell.edit_and_save('1e3');
        const numeric = saved_cell(viewer.file.bytes, 'A1')!;
        // Another program stores the number 1000 there, which reads as the text.
        const external = '<c r="A1"><v>1000</v></c>';
        await viewer.change(with_parts(viewer.file.bytes, {
            [SHEET_PATH]: part_text(viewer.file.bytes, SHEET_PATH)!.replace(numeric, external),
        }));
        expect(await cell.reread()).toBe('1000');
        const undone = cell.replay('undo');
        const other = make_dirty_entry('9', '0', undefined, undefined, undefined, undefined, { formattingKnown: true });
        const refused = await cell.save({ ...undone, '0:1': other }) as {
            success: boolean;
            rejection?: { observedBases?: Record<string, CsvObservedFileBase> };
        };
        expect(refused).toMatchObject({ success: false, rejection: { reason: 'baseMismatch' } });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(external);
        const store = create_edit_session_store({ session_id: 's' }, undone);
        store.observe_file_bases('s', new Map(Object.entries(refused.rejection!.observedBases!)), { read_by_host: true });
        store.acknowledge_reported_kinds('s');
        expect(await cell.save({ [cell.key]: store.get(cell.key)!, '0:1': other })).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(original);
    });

    it('redoes a saved Undo that put back text reading as the number it replaced', async () => {
        const original = '<c r="A1" t="inlineStr"><is><t>1000</t></is></c>';
        const cell = await open_cell({ stored: original });
        viewer = cell.viewer;
        await cell.edit_and_save('1e3');
        const numeric = saved_cell(viewer.file.bytes, 'A1');
        expect(await cell.reread()).toBe('1000');
        const revision = cell.physical_revision();
        const other = make_dirty_entry('9', '0', undefined, undefined, undefined, undefined, { formattingKnown: true });
        expect(await cell.save({ ...cell.replay('undo'), '0:1': other })).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(original);
        await cell.settle(revision);
        expect(await cell.reread()).toBe('1000');
        // Both cells read as 1000, but Redo still has the number to put back.
        const redo = cell.replay('redo');
        expect(redo[cell.key]).toBeDefined();
        expect(await cell.save(redo)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(numeric);
    }, 60_000);

    it('guards only a restore the Save writes, not one left in its entries unwritten', async () => {
        const cell = await open_cell({ stored: '<c r="A1"><v>7</v></c>' });
        viewer = cell.viewer;
        // Its text is the file's, and it puts back the cell it expects: nothing
        // to write, so the 7 another program left is no conflict.
        const unwritten = make_dirty_entry('7', '7', undefined, undefined, undefined, undefined, {
            formattingKnown: true,
            storedValue: { value: '7', cell: { v: '7.0' }, over: { v: '7.0' } },
        });
        const typed = make_dirty_entry('5', '0', undefined, undefined, undefined, undefined, { formattingKnown: true });
        expect(await viewer.save([{ sheetIndex: 0, cells: { [cell.key]: unwritten, '0:1': typed } }])).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe('<c r="A1"><v>7</v></c>');
        expect(saved_cell(viewer.file.bytes, 'B1')).toBe('<c r="B1"><v>5</v></c>');
    });
});

describe('Undo after Save over a cell the refresh shows as other text than was typed', () => {
    let viewer: OpenXlsx | undefined;
    afterEach(() => {
        viewer?.dispose();
        viewer = undefined;
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    });

    const cases: [string, Fixture, string, string][] = [
        ['a 16-digit number', { stored: '<c r="A1"><v>1234567890123456</v></c>' }, '1e3', '2e3'],
        ['a date', { stored: '<c r="A1" s="4"><v>45078.5</v></c>', numberFormats: ['yyyy-mm-dd hh:mm'] }, '2024-01-05', '2024-02-06'],
        ['an error', { stored: '<c r="A1" t="e"><v>#DIV/0!</v></c>' }, '1.0', 'abc'],
        ['a boolean', { stored: '<c r="A1" t="b"><v>1</v></c>' }, 'FALSE', 'TRUE'],
    ];

    /** Type and Save, then show the file as the refresh reads it. */
    async function edit_save_reread(cell: Awaited<ReturnType<typeof open_cell>>, text: string) {
        await cell.edit_and_save(text);
        await cell.reread();
    }

    it.each(cases)('undoes two saved edits of %s at once and saves the original', async (_name, fixture, first, second) => {
        const cell = await open_cell(fixture);
        viewer = cell.viewer;
        await edit_save_reread(cell, first);
        await edit_save_reread(cell, second);
        // The second Undo replays over the first's pending restore.
        const pending = cell.replay('undo');
        const undone = cell.replay('undo', pending);
        expect(await cell.save(undone)).toMatchObject({ success: true });
        expect(saved_cell(viewer.file.bytes, 'A1')).toBe(fixture.stored);
    }, 60_000);

    it('undoes and redoes two saved edits of a date, each saved', async () => {
        const [, fixture, first, second] = cases[1]!;
        const cell = await open_cell(fixture);
        viewer = cell.viewer;
        await edit_save_reread(cell, first);
        const after_first = saved_cell(viewer.file.bytes, 'A1');
        await edit_save_reread(cell, second);
        const after_second = saved_cell(viewer.file.bytes, 'A1');
        for (const [direction, expected] of [
            ['undo', after_first], ['undo', fixture.stored], ['redo', after_first], ['redo', after_second],
        ] as const) {
            const revision = cell.physical_revision();
            expect(await cell.save(cell.replay(direction)), direction).toMatchObject({ success: true });
            expect(saved_cell(viewer.file.bytes, 'A1')).toBe(expected);
            await cell.settle(revision);
            await cell.reread();
        }
    }, 60_000);
});

describe('Undo after Save of more restores than the Save\'s durable copy holds', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vscode_mock.__reset();
        simulate_process_restart_for_tests();
    });

    const restores = (count: number): Record<string, CsvDirtyEntry> => {
        const cells: Record<string, CsvDirtyEntry> = {};
        for (let row = 0; row < count; row += 1) {
            const value = `${row}.5`;
            cells[`${row}:0`] = make_dirty_entry(value, String(row), undefined, undefined, undefined, undefined, {
                formattingKnown: true,
                storedValue: { value, cell: { v: `${row}.50` }, over: { v: String(row) } },
            });
        }
        return cells;
    };
    const workbook = (count: number) => build_fixture_xlsx({ sheets: [{
        name: 'Data',
        body: `<sheetData>${Array.from({ length: count }, (_, row) => `<row r="${row + 1}"><c r="A${row + 1}"><v>${row}</v></c></row>`).join('')}</sheetData>`,
    }] });
    /** The Save the renderer sent, as it compares the host's echo with it. */
    const sent = (operation: CsvSaveOperation, cells: Record<string, CsvDirtyEntry>): CsvSaveOperation => ({
        editSessionId: operation.editSessionId,
        saveRequestId: operation.saveRequestId,
        worksheets: [{
            sheetIndex: 0,
            sheetName: 'Data',
            edits: Object.fromEntries(Object.entries(cells).filter(([, entry]) => dirty_entry_writes_value(entry)).map(([key, entry]) => [key, entry.value])),
            dirtyEdits: cells,
        }],
    });

    it('keeps an error and exact decimal XML when a bulk Undo crosses a page', async () => {
        const count = 60_000;
        const cells = restores(count);
        const value = '#DIV/0!';
        cells['0:0'] = make_dirty_entry(value, '0', undefined, undefined, undefined, undefined, {
            formattingKnown: true,
            storedValue: { value, cell: { t: 'e', v: value }, over: { v: '0' } },
        });
        expect(Buffer.byteLength(JSON.stringify(cells))).toBeGreaterThan(MAX_PENDING_USER_CHANGES_ENCODED_BYTES);
        const state = { pendingEdits: [{ sheetName: 'Data', cells }] };
        const encoded = JSON.parse(stringify_stored_per_file_state(state));
        expect(encoded.pendingEdits.version).toBe(3);
        expect(encoded.pendingEdits.sheets[0].cellPages.length).toBeGreaterThan(1);
        const recovered = decode_stored_per_file_state(encoded) as typeof state;
        expect(recovered).toEqual(state);
        const decoded = recovered.pendingEdits[0]!.cells;
        const viewer = await open_xlsx(workbook(count), { state: { excelFirstRowHeaders: { Data: 'off' } } });
        try {
            const result = await viewer.save([{ sheetIndex: 0, cells: decoded }], { storedCellKeys: [{ sheetIndex: 0, keys: [] }] }) as {
                success: boolean;
                lifecycle: TerminalCsvSaveLifecycle;
            };
            expect(result).toMatchObject({ success: true });
            const echoed = (result.lifecycle as { readonly operation: CsvSaveOperation }).operation;
            expect(csv_save_operations_equal(echoed, sent(echoed, decoded))).toBe(true);
            expect(terminal_csv_save_settles_operation(result.lifecycle, sent(echoed, decoded))).toBe(true);
            const sheet = part_text(viewer.file.bytes, SHEET_PATH)!;
            expect(sheet).toContain('<c r="A1" t="e"><v>#DIV/0!</v></c>');
            expect(sheet).toContain(`<c r="A${count}"><v>${count - 1}.50</v></c>`);
        } finally {
            viewer.dispose();
        }
    }, 120_000);

    it('still accounts for the worksheet fields and unversioned edits beside a restore', () => {
        const cells = restores(1);
        const publication = (length: number) => ({
            ...SHEET, cells: { ...cells, '1:0': make_dirty_entry('x'.repeat(length), '') },
            formatTemplates: [], appendedRows: [], tailRemovals: [], conflicts: [],
        });
        const empty = publication(0);
        const size = Buffer.byteLength(JSON.stringify({ ...empty, cells: { '1:0': empty.cells['1:0'] } }));
        const limit = MAX_PENDING_USER_CHANGES_ENCODED_BYTES - size;
        expect(own_wire_pending_changes(publication(limit))?.cells['0:0']).toEqual(cells['0:0']);
        expect(own_wire_pending_changes(publication(limit + 1))).toBeUndefined();
    });

    it('writes a same-text restore when its stored cell changes', () => {
        const restore = make_dirty_entry('1', '1.0', undefined, undefined, undefined, undefined, {
            formattingKnown: true,
            observedBase: { value: '1' },
            storedValue: { value: '1', cell: { v: '1' }, over: { v: '1.0' } },
        });
        expect(dirty_entry_writes_value(restore)).toBe(true);
    });
});
