// @vitest-environment jsdom

// A cut of a cell holding literal text, from the grid to the saved file.
//
// GridShell turns the cut into edit-store entries the way the data editor
// hands it one (source cleared, destination written with `movedFrom` and the
// copy's literal mark read off the source cell). The entries the stores then
// hold are posted, as Save posts them, to the real host controller, which
// writes the file. Each text has to stay the text it was: no Markdown runs in
// the grid, no `<f>` in the workbook, the exact field in the CSV.

import { readFileSync } from 'node:fs';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RowWindow } from '../data-source/interface';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { create_edit_session_store, type EditSessionStore } from '../webview/edit-session-store';
import { create_pending_row_store, type PendingRowStore } from '../webview/pending-row-store';
import { collect_save_payload } from '../webview/csv-save-model';
import { copied_cell_text } from '../webview/grid-copy-model';
import { parse_xlsx } from '../parse-xlsx';
import { content_digest } from '../content-digest';
import { own_saved_stored_cells, stored_cell_writes_for } from '../stored-cell-receipt';
import { csv_table_profile, simulate_process_restart_for_tests } from '../viewer-controller';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';
import { open_xlsx, part_text } from './helpers/xlsx-viewer';
import * as vscode_mock from './mocks/vscode';
import { fake_viewer_host } from './mocks/host-ports';
import { run_xlsx_workbook_write_job } from '../xlsx-workbook-write-job';

type GridItem = {
    location: [number, number];
    value: { kind: string; data: string };
    copiedFrom?: { literal?: true | 'string' };
    targetRowIdentity?: unknown;
    targetSourceColumn?: number;
    movedFrom?: [number, number];
    movedFromRowIdentity?: unknown;
};

type ClipboardData = {
    location: [number, number];
    gridLocation: [number, number];
    rowIdentity: unknown;
    literal?: true | 'string';
    clone?: { format?: unknown; content?: unknown; plain?: true; parsed?: unknown };
};

const grid_mock = vi.hoisted(() => ({
    props: null as null | {
        onCellsEdited?: (items: readonly unknown[], source: string) => boolean | 'refused' | void;
        getCellContent?: (cell: [number, number]) => {
            data?: string;
            clipboardData?: unknown;
        };
    },
    // The source rows as the file's own reader gives them.
    rows: [] as unknown[][],
    // What the grid posts to the host.
    posted: [] as unknown[],
    // Render the grid again with these props changed.
    rerender: null as null | ((changes: Record<string, unknown>) => Promise<void>),
}));

vi.mock('../webview/glide-data-grid', () => {
    const React = require('react') as typeof import('react');
    const empty_selection = {
        length: 0,
        toArray: () => [],
        toRanges: () => [],
        first: () => undefined,
        last: () => undefined,
        hasIndex: () => false,
        equals: (other: unknown) => other === empty_selection,
        add: () => empty_selection,
        remove: () => empty_selection,
        *[Symbol.iterator]() {},
    };
    return {
        CompactSelection: {
            empty: () => empty_selection,
            fromSingleSelection: () => empty_selection,
        },
        direction: () => 'ltr',
        DataEditor: React.forwardRef((props: unknown, ref: React.ForwardedRef<unknown>) => {
            grid_mock.props = props as typeof grid_mock.props;
            React.useImperativeHandle(ref, () => ({
                updateCells: vi.fn(),
                scrollTo: vi.fn(),
                dismissOverlay: vi.fn(),
                openOverlay: vi.fn(() => true),
                focus: vi.fn(),
            }));
            return React.createElement(
                'div',
                { className: 'data-editor-stub' },
                React.createElement('div', { className: 'dvn-scroller' }),
            );
        }),
        GridCellKind: { Text: 'text' },
    };
});

vi.mock('../webview/use-row-loader', () => {
    const source_row = (display_row: number) => (
        display_row < grid_mock.rows.length ? display_row : undefined
    );
    return {
        use_row_loader: () => ({
            ensure_rows: vi.fn(),
            ensure_row_intervals: vi.fn(),
            pin_rows: () => Symbol('pin'),
            unpin_rows: vi.fn(),
            trim_rows: vi.fn(),
            ensure_rows_loaded: async () => true,
            repage_count: () => 0,
            rows_unavailable: () => false,
            is_row_withheld: () => false,
            row_bytes: 0,
            get_row_bytes: () => 0,
            get_row: (display_row: number) => {
                const row = source_row(display_row);
                return row === undefined ? undefined : grid_mock.rows[row];
            },
            get_source_row: source_row,
            get_cell_raw_for_source: (row: number, col: number) => {
                const found = grid_mock.rows[row]?.[col] as { raw?: unknown } | null | undefined;
                if (grid_mock.rows[row] === undefined) return undefined;
                return found == null ? '' : String(found.raw ?? '');
            },
            get_cell_for_source: (row: number, col: number) => {
                if (grid_mock.rows[row] === undefined) return undefined;
                return grid_mock.rows[row][col] ?? null;
            },
            has_source_row: (row: number) => grid_mock.rows[row] !== undefined,
            // Identity projection: every source row is resident at its own display row.
            get_display_row_for_source: (row: number) => (
                grid_mock.rows[row] === undefined ? undefined : row
            ),
            get_compare_status: () => undefined,
            get_compare_base: () => undefined,
            get_page_size: () => 100,
            resident_row_ranges: () => [{ start: 0, end: grid_mock.rows.length }],
            sample_loaded_rows: (max: number) => grid_mock.rows.slice(0, max)
                .map((cells, row) => ({ cells, source_row: row })),
            present_saved_cells: vi.fn(),
            restore_saved_cells: () => false,
            saved_cells_active: () => false,
            loaded_generation: () => 1,
            version: 0,
        }),
    };
});

vi.mock('../webview/vscode-theme', () => ({
    use_vscode_theme: () => ({
        theme: {},
        highContrast: false,
        dirtyBg: 'rgba(204, 167, 0, 0.16)',
        conflictBg: 'rgba(229, 75, 75, 0.22)',
    }),
    theme_font_size_px: () => 13,
    tint_from_color: (_c: string, _a: number, fallback: string) => fallback,
}));

vi.mock('../webview/row-resize-overlay', () => ({
    RowResizeOverlay: React.forwardRef((_props: unknown, ref: React.ForwardedRef<unknown>) => {
        React.useImperativeHandle(ref, () => ({ set_target: vi.fn() }));
        return null;
    }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

/** Unmount the grid and close every viewer, as between tests: also to open another file within one. */
function tear_down() {
    act(() => { root?.unmount(); });
    root = null;
    container?.remove();
    container = null;
    grid_mock.props = null;
    grid_mock.rows = [];
    grid_mock.posted = [];
    grid_mock.rerender = null;
    vi.unstubAllGlobals();
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
    simulate_process_restart_for_tests();
}

afterEach(tear_down);

const SESSION = 'session-1';

/** Render GridShell over `rows`, editable, with Markdown edit syntax. */
async function render_grid(
    rows: RowWindow['rows'],
    column_count: number,
    stores: { edit_session: EditSessionStore; pending_row_store?: PendingRowStore },
    show_formatting = false,
    /** The content digest of the file shown, which a copy records. */
    source_digest?: string,
) {
    grid_mock.rows = rows.map((cells) => [...cells]);
    vi.resetModules();
    vi.stubGlobal('acquireVsCodeApi', () => ({
        postMessage: (message: unknown) => { grid_mock.posted.push(message); },
        getState: vi.fn(),
        setState: vi.fn(),
    }));
    const { GridShell } = await import('../webview/grid-shell');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const columns = Array.from({ length: column_count }, (_, index) => index);
    const props = {
        sheet_meta: {
            name: 'Sheet1',
            rowCount: rows.length,
            sourceRowCount: rows.length,
            columnCount: column_count,
            merges: [],
            hasFormatting: false,
        },
        sheet_index: 0,
        generation: 1,
        source_generation: 1,
        ...(source_digest === undefined ? {} : { source_digest }),
        show_formatting,
        edit_activation_id: 1,
        column_projection: {
            visible_to_source: columns,
            source_to_visible: columns,
            hidden_count: 0,
        },
        column_widths: {},
        row_heights: {},
        on_columns_resized: vi.fn(),
        on_row_resize: vi.fn(),
        merges: [],
        editing_session_held: true,
        csv_editable: true,
        edit_session_id: SESSION,
        edit_syntax: 'markdown' as const,
        on_save_request: () => undefined,
        editing_ref: React.createRef(),
        ...stores,
    };
    await act(async () => {
        root!.render(React.createElement(GridShell, props as never));
    });
    grid_mock.rerender = async (changes) => {
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...props, ...changes } as never));
        });
    };
}

/** A cell's clipboard record, as a copy taken now reads it. */
function clipboard_data(col: number, display_row: number): ClipboardData {
    const content = grid_mock.props!.getCellContent!([col, display_row]);
    return { ...(content.clipboardData as ClipboardData) };
}

/**
 * Cut one cell onto another, as the data editor reports a matched cut: the
 * cleared source first, then the destination with the source's location,
 * row identity, and literal mark.
 */
async function cut_cell(from: [number, number], to: [number, number], text: string) {
    const source = clipboard_data(...from);
    const destination = clipboard_data(...to);
    const items: GridItem[] = [
        {
            location: source.gridLocation,
            targetRowIdentity: source.rowIdentity,
            targetSourceColumn: source.location[0],
            value: { kind: 'text', data: '' },
        },
        {
            location: destination.gridLocation,
            value: { kind: 'text', data: text },
            ...(source.literal === undefined ? {} : { copiedFrom: { literal: source.literal } }),
            targetRowIdentity: destination.rowIdentity,
            targetSourceColumn: destination.location[0],
            movedFrom: source.location,
            movedFromRowIdentity: source.rowIdentity,
        },
    ];
    let result: unknown;
    await act(async () => {
        result = grid_mock.props!.onCellsEdited!(items, 'paste');
    });
    expect(result).not.toBe('refused');
    return source;
}

/** What `=1+1` is kept as when it is text, not a formula; the Markdown text needs no runs. */
function literal_runs(text: string) {
    return text.startsWith('=') ? { runs: [{ text }] } : undefined;
}

/** The `<c>` element for `ref` in sheet 1, or undefined when the cell is absent. */
function cell_xml(bytes: Uint8Array, ref: string): string | undefined {
    const xml = part_text(bytes, 'xl/worksheets/sheet1.xml')!;
    return new RegExp(`<c r="${ref}"(?:[^>]*/>|[^>]*>[\\s\\S]*?</c>)`).exec(xml)?.[0];
}

async function expect_saved_text(bytes: Uint8Array, ref: string, row: number, col: number, text: string) {
    const xml = cell_xml(bytes, ref);
    expect(xml).toBeDefined();
    expect(xml).not.toContain('<f');
    const parsed = (await parse_xlsx(bytes)).data.sheets[0].rows[row][col];
    expect(parsed?.raw).toBe(text);
    expect(parsed?.formula).toBeUndefined();
    expect(parsed?.richText?.runs.some((run) => run.style !== undefined) ?? false).toBe(false);
}

async function expect_saved_empty(bytes: Uint8Array, ref: string, row: number, col: number) {
    const xml = cell_xml(bytes, ref);
    if (xml !== undefined) {
        expect(xml).not.toContain('<f');
        expect(xml).not.toContain('<v>');
        expect(xml).not.toContain('<t');
    }
    const parsed = (await parse_xlsx(bytes)).data.sheets[0].rows[row]?.[col];
    expect(parsed?.raw ?? null).toBeNull();
}

const TEXTS = [
    ['Markdown-looking text', 'Budget *draft* v2'],
    ['a formula-looking string', '=1+1'],
] as const;

describe('a cut of literal text stays literal in the grid and the saved file', () => {
    it.each(TEXTS)('from a stored XLSX string cell: %s', async (_kind, text) => {
        const bytes = build_fixture_xlsx({
            sheets: [{
                name: 'Data',
                body: `<sheetData>${row(1, [cell('A1', { s: 0 }), cell('B1', { s: 1 })])}</sheetData>`,
            }],
            sharedStrings: [text, 'Old'],
        });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const source = await build_source_from_buffer(bytes, 'cut.xlsx');
        const store = create_edit_session_store({ session_id: SESSION });
        await render_grid(source.read_rows(0, 0, 1).rows, 2, { edit_session: store });

        // A1 → B1.
        const copied = await cut_cell([0, 0], [1, 0], text);
        expect(copied.literal).toBe('string');

        const destination = store.snapshot().get('0:1');
        expect(destination).toMatchObject({
            value: text,
            base: 'Old',
            movedFrom: { row: 0, col: 0, content: { row: 0, col: 0 } },
        });
        expect(destination?.valueRuns).toEqual(literal_runs(text));
        expect(store.snapshot().get('0:0')).toMatchObject({ value: '', base: text });

        const payload = collect_save_payload(store.snapshot());
        if (payload.status !== 'ready') throw new Error('Save payload was blocked.');
        const saved = await viewer.save([{ sheetIndex: 0, cells: payload.dirtyEdits as never }]);
        expect(saved).toMatchObject({ success: true });

        await expect_saved_text(viewer.file.bytes, 'B1', 0, 1, text);
        await expect_saved_empty(viewer.file.bytes, 'A1', 0, 0);
    });

    // A stored string that reads like a number moves as the string it is:
    // Save carries the stored cell rather than classifying the text.
    it.each([['leading zeros', '00123'], ['padded digits', ' 123 ']])(
        'from a stored XLSX string cell that reads like a number: %s',
        async (_kind, text) => {
            const bytes = build_fixture_xlsx({
                sheets: [{
                    name: 'Data',
                    body: `<sheetData>${row(1, [cell('A1', { s: 0 }), cell('B1', { s: 1 })])}</sheetData>`,
                }],
                sharedStrings: [text, 'Old'],
            });
            const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
            const source = await build_source_from_buffer(bytes, 'cut.xlsx');
            const store = create_edit_session_store({ session_id: SESSION });
            await render_grid(source.read_rows(0, 0, 1).rows, 2, { edit_session: store });

            await cut_cell([0, 0], [1, 0], text);
            const payload = collect_save_payload(store.snapshot());
            if (payload.status !== 'ready') throw new Error('Save payload was blocked.');
            const saved = await viewer.save([{ sheetIndex: 0, cells: payload.dirtyEdits as never }]);
            expect(saved).toMatchObject({ success: true });

            await expect_saved_text(viewer.file.bytes, 'B1', 0, 1, text);
            // A string cell, not a number: a shared or inline string type.
            expect(cell_xml(viewer.file.bytes, 'B1')).toMatch(/\st="(?:s|inlineStr)"/);
            await expect_saved_empty(viewer.file.bytes, 'A1', 0, 0);
        },
    );

    it.each(TEXTS)('from a Pending Row cell: %s', async (_kind, text) => {
        const bytes = build_fixture_xlsx({
            sheets: [{
                name: 'Data',
                body: `<sheetData>${row(1, [cell('A1', 'Keep'), cell('B1', 'Old')])}</sheetData>`,
            }],
        });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const append = await viewer.append('append', 1);
        expect(append).toMatchObject({ granted: true });
        await viewer.settle('append', true);
        const pending_id = append.rowIds![0]!;

        const store = create_edit_session_store({ session_id: SESSION });
        const pending = create_pending_row_store({ session_id: SESSION });
        expect(pending.append_rows(SESSION, [pending_id], append.formatTemplate!, 1, append.appendBasis))
            .toBe(true);
        const source = await build_source_from_buffer(bytes, 'pending.xlsx');
        await render_grid(source.read_rows(0, 0, 1).rows, 2, {
            edit_session: store,
            pending_row_store: pending,
        });

        // The pending value: the text pasted into A2 from a copy of plain text,
        // so it holds the literal characters and was never saved.
        const pending_a2 = clipboard_data(0, 1);
        expect(pending_a2.rowIdentity).toEqual({ kind: 'pending', pendingRowId: pending_id });
        await act(async () => {
            grid_mock.props!.onCellsEdited!([{
                location: [0, 1],
                value: { kind: 'text', data: text },
                copiedFrom: { literal: true },
                targetRowIdentity: pending_a2.rowIdentity,
                targetSourceColumn: 0,
            }], 'paste');
        });
        expect(pending.snapshot().appendedRows[0].cells[0]).toMatchObject({ value: text });

        // A2 (pending) → B1.
        const copied = await cut_cell([0, 1], [1, 0], text);
        expect(copied.literal).toBeDefined();

        const destination = store.snapshot().get('0:1');
        expect(destination).toMatchObject({
            value: text,
            base: 'Old',
            movedFrom: { rowIdentity: { kind: 'pending', pendingRowId: pending_id } },
        });
        expect(destination?.valueRuns).toEqual(literal_runs(text));
        expect(pending.snapshot().appendedRows[0].cells[0]?.value ?? '').toBe('');

        const payload = collect_save_payload(store.snapshot());
        if (payload.status !== 'ready') throw new Error('Save payload was blocked.');
        const structural = pending.snapshot();
        expect(await viewer.publish(0, { ...structural, cells: payload.dirtyEdits as never })).toBe(true);
        const saved = await viewer.save([{
            sheetIndex: 0,
            structural,
            cells: payload.dirtyEdits as never,
        }]);
        expect(saved).toMatchObject({ success: true });

        await expect_saved_text(viewer.file.bytes, 'B1', 0, 1, text);
        await expect_saved_empty(viewer.file.bytes, 'A2', 1, 0);
    });

    it.each(TEXTS)('from a CSV cell: %s', async (_kind, text) => {
        const csv = `name,note\n${text},Old\n`;
        const bytes = new TextEncoder().encode(csv);
        const viewer = await open_xlsx(bytes, { profile: csv_table_profile() });
        const source = await build_source_from_buffer(bytes, 'cut.csv');
        const store = create_edit_session_store({ session_id: SESSION });
        await render_grid(source.read_rows(0, 0, 1).rows, 2, { edit_session: store });

        await cut_cell([0, 0], [1, 0], text);

        const destination = store.snapshot().get('0:1');
        expect(destination).toMatchObject({ value: text, base: 'Old', movedFrom: { row: 0, col: 0 } });
        expect(destination?.valueRuns).toEqual(literal_runs(text));
        expect(store.snapshot().get('0:0')).toMatchObject({ value: '', base: text });

        const payload = collect_save_payload(store.snapshot());
        if (payload.status !== 'ready') throw new Error('Save payload was blocked.');
        const saved = await viewer.save([{ sheetIndex: 0, cells: payload.dirtyEdits as never }]);
        expect(saved).toMatchObject({ success: true });

        expect(new TextDecoder().decode(viewer.file.bytes)).toBe(`name,note\n,${text}\n`);
    });
});

// openpyxl wrote B3:D5 with eight strings, one validation and one CF rule.
// There is no <c> for the interior C4 or the destination C8.
it('keeps a blank-to-blank move in the saved rectangle of rules', async () => {
    const bytes = new Uint8Array(readFileSync('src/test/fixtures/cut-rules-empty.xlsx'));
    const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Sheet1: 'off' } } });
    const source = await build_source_from_buffer(bytes, 'blank.xlsx');
    const store = create_edit_session_store({ session_id: SESSION });
    await render_grid(source.read_rows(0, 0, 10).rows, 5, { edit_session: store });
    const clears: GridItem[] = [], writes: GridItem[] = [];
    for (let row = 2; row <= 4; row++) {
        for (let col = 1; col <= 3; col++) {
            const from = clipboard_data(col, row), to = clipboard_data(col, row + 4);
            const text = grid_mock.props!.getCellContent!([col, row]).data!;
            clears.push({
                location: from.gridLocation, value: { kind: 'text', data: '' },
                targetRowIdentity: from.rowIdentity, targetSourceColumn: col,
            });
            writes.push({
                location: to.gridLocation, value: { kind: 'text', data: text },
                targetRowIdentity: to.rowIdentity, targetSourceColumn: col,
                movedFrom: from.location, movedFromRowIdentity: from.rowIdentity,
                copiedFrom: { literal: from.literal },
            });
        }
    }
    await act(async () => {
        expect(grid_mock.props!.onCellsEdited!([...clears, ...writes], 'paste')).not.toBe('refused');
    });
    const payload = collect_save_payload(store.snapshot());
    if (payload.status !== 'ready') throw new Error('Save payload was blocked.');
    expect(payload.dirtyEdits['7:2']).toMatchObject({ base: '', value: '', movedFrom: { row: 3, col: 2 } });
    expect((await viewer.save([{ sheetIndex: 0, cells: payload.dirtyEdits as never }])).success).toBe(true);
    const xml = part_text(viewer.file.bytes, 'xl/worksheets/sheet1.xml')!;
    expect(xml).toContain('<conditionalFormatting sqref="B7:D9">');
    expect(xml).toContain('<formula>B7="red"</formula>');
    expect(xml).toContain('<dataValidation sqref="B7:D9"');
});

// openpyxl wrote each case's source in column B and gave column C (blank)
// the destination's number format: see fixtures/move-stored-type/generate.py.
// Rows 15-17 have no B cell; a one-cell link supplies the label.
const MOVED_TYPES = 'src/test/fixtures/move-stored-type/moved-types.xlsx';
const MOVED_ISO = 'src/test/fixtures/move-stored-type/moved-iso.xlsx';

/** The `t` (`n` when absent), `s` and `<v>` of a saved cell, or null where it has no `<c>`. */
function stored(bytes: Uint8Array, ref: string): { t: string | null; s: string | null; v: string | null } | null {
    const xml = cell_xml(bytes, ref);
    if (xml === undefined) return null;
    const open = /^<c\b[^>]*>/.exec(xml)![0];
    return {
        t: / t="([^"]*)"/.exec(open)?.[1] ?? 'n',
        s: / s="([^"]*)"/.exec(open)?.[1] ?? null,
        v: /<v>([^<]*)<\/v>/.exec(xml)?.[1] ?? null,
    };
}

/** The file digest the viewer's latest delivery gives the grid, which a copy records. */
function delivered_digest(viewer: Awaited<ReturnType<typeof open_xlsx>>): string | undefined {
    const snapshot = viewer.messages().filter((message) => message.type === 'workbookSnapshot').at(-1) as
        unknown as { snapshot: { sourceDigest?: string } } | undefined;
    return snapshot?.snapshot.sourceDigest;
}

/** Take up editing after a Save, once the saved file is the one delivered, as the webview does. */
async function after_save(viewer: Awaited<ReturnType<typeof open_xlsx>>) {
    await vi.waitFor(() => expect(delivered_digest(viewer)).toBe(content_digest(viewer.file.bytes)));
    await viewer.acknowledge();
}

/**
 * What the latest Save did to the stored cells of sheet 0, as its result
 * reports it and the app hands it to `saved_history_cells`.
 */
/**
 * The last Save's receipts for sheet 0, as the app reads them from its
 * result: the files it read and wrote and the cells it may have changed, and
 * how each cell it wrote was stored before and after (`stored`).
 */
function sheet_receipt(viewer: Awaited<ReturnType<typeof open_xlsx>>) {
    const result = viewer.messages().filter((message) => message.type === 'saveResult').at(-1) as unknown as {
        cells?: import('../types').SavedCellsReceipt;
        storedCells?: unknown;
    };
    const sheet = result.cells?.worksheets.find((worksheet) => worksheet.sheetIndex === 0);
    const stored = stored_cell_writes_for(
        result.storedCells === undefined ? undefined : own_saved_stored_cells(result.storedCells),
        { sheetIndex: 0, sheetName: 'Data' },
    );
    return result.cells === undefined || sheet === undefined
        ? undefined
        : { before: result.cells.before, after: result.cells.after, sheet, stored, styles: result.cells.styles };
}

/**
 * Save the store, and record that Save as the app does from its result: the
 * files it read and wrote and the cells it changed (see own-save-transitions).
 */
async function save_recorded(
    viewer: Awaited<ReturnType<typeof open_xlsx>>,
    store: EditSessionStore,
    transitions: import('../webview/own-save-transitions').OwnSaveTransitions,
) {
    const { own_save_transition } = await import('../webview/own-save-transitions');
    const payload = collect_save_payload(store.snapshot());
    if (payload.status !== 'ready') throw new Error('Save payload was blocked.');
    await save_store(viewer, store);
    const result = viewer.messages().filter((message) => message.type === 'saveResult').at(-1) as unknown as {
        cells?: import('../types').SavedCellsReceipt;
    };
    const transition = own_save_transition(result.cells, [{ sheetIndex: 0, sheetName: 'Data' }], (target) => target.sheetIndex);
    if (transition !== undefined) transitions.record(transition);
    const receipt = sheet_receipt(viewer);
    await act(async () => { store.install({ session_id: SESSION }, {}); });
    await after_save(viewer);
    await grid_mock.rerender!({ source_digest: delivered_digest(viewer), own_save_transitions: transitions });
    return { payload, receipt, transition };
}

/** Open `path`, show its first `rows` rows, and hand back the viewer and store. */
async function open_moves(path: string, rows: number, show_formatting = false) {
    const bytes = new Uint8Array(readFileSync(path));
    const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
    const source = await build_source_from_buffer(bytes, 'moves.xlsx');
    const loaded = source.read_rows(0, 0, rows).rows;
    const store = create_edit_session_store({ session_id: SESSION });
    await render_grid(loaded, 3, { edit_session: store }, show_formatting, delivered_digest(viewer));
    return { bytes, viewer, store, loaded };
}

/** Open a one-row workbook built from `body`, shown as `columns` columns. */
async function open_body(body: string, columns = 2, show_formatting = false) {
    const bytes = build_fixture_xlsx({ sheets: [{ name: 'Data', body: `<sheetData>${body}</sheetData>` }] });
    const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
    const source = await build_source_from_buffer(bytes, 'body.xlsx');
    const loaded = source.read_rows(0, 0, 1).rows;
    const store = create_edit_session_store({ session_id: SESSION });
    await render_grid(loaded, columns, { edit_session: store }, show_formatting, delivered_digest(viewer));
    return { bytes, viewer, store, loaded };
}

async function save_store(viewer: Awaited<ReturnType<typeof open_xlsx>>, store: EditSessionStore) {
    const payload = collect_save_payload(store.snapshot());
    if (payload.status !== 'ready') throw new Error('Save payload was blocked.');
    expect(await viewer.save([{ sheetIndex: 0, cells: payload.dirtyEdits as never }]))
        .toMatchObject({ success: true });
}

/** The text Copy puts on the clipboard for a loaded cell. */
function copy_text(loaded: RowWindow['rows'], row: number, col: number, show_formatting = false): string {
    return copied_cell_text(loaded[row][col] as never, show_formatting);
}

describe('typing over a cell styled by its font', () => {
    // The editor commit as the data editor reports it, Saved through the host.
    it('saves a typed number as the number, in the cell\'s own bold', async () => {
        const { bytes, viewer, store } = await open_moves(MOVED_TYPES, 19);
        await act(async () => {
            grid_mock.props!.onCellsEdited!([{ location: [1, 17], value: { kind: 'text', data: '5' } }], 'edit');
        });
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'B18')).toEqual({ t: 'n', s: stored(bytes, 'B18')!.s, v: '5' });
    });
});

describe('a cut keeps the stored type and value of what it moves, and its formatting', () => {
    // [row, case]: a number, boolean or date moves as the file stores it,
    // whatever the clipboard text reads as, and takes its own style along, as
    // Excel's Cut does: the destination's style is replaced and the source's
    // goes back to the default.
    it.each([
        [1, 'a percentage'],
        [2, 'sixteen digits'],
        [3, 'a decimal past fifteen digits'],
        [4, 'TRUE'],
        [5, 'FALSE'],
        [6, 'a date into a General cell'],
        [7, 'serial 60, Excel\'s 1900-02-29'],
        [8, 'a date with sub-millisecond time'],
        [9, 'a number into a text-format cell'],
        // Already kept as the number before: the clipboard text reads as it.
        [14, 'a plain number'],
        [18, 'a bold, filled, bordered number into an italic cell'],
    ].flatMap(([row, name]) => [[row, name, false], [row, name, true]] as [number, string, boolean][]))(
        'row %i: %s, Formatting on: %s', async (row, _case, show_formatting) => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, show_formatting);
        // With Formatting on the clipboard holds what the cell shows: 33.33%, 2024-03-15.
        await cut_cell([1, row - 1], [2, row - 1], copy_text(loaded, row - 1, 1, show_formatting));
        await save_store(viewer, store);
        const before = stored(bytes, `B${row}`)!;
        expect(stored(viewer.file.bytes, `C${row}`)).toEqual(before);
        expect(stored(viewer.file.bytes, `B${row}`)).toMatchObject({ s: null, v: null });
    });

    it('moves a formula with its formatting', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19);
        await cut_cell([1, 18], [2, 18], loaded[18][1]!.formula!);
        await save_store(viewer, store);
        expect(cell_xml(viewer.file.bytes, 'C19')).toContain('<f>B14*2</f>');
        expect(stored(viewer.file.bytes, 'C19')?.s).toBe(stored(bytes, 'B19')!.s);
        expect(stored(viewer.file.bytes, 'B19')?.s ?? null).toBeNull();
    });

    it('moves a stored ISO date as the date it is', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_ISO, 1);
        await cut_cell([1, 0], [2, 0], copy_text(loaded, 0, 1));
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C1')).toEqual(stored(bytes, 'B1'));
    });

    it('moves only the formatting of a styled cell with no value', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19);
        expect(copy_text(loaded, 12, 1)).toBe('');
        await cut_cell([1, 12], [2, 12], '');
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C13')).toEqual({ ...stored(bytes, 'B13')!, v: null });
        expect(stored(viewer.file.bytes, 'B13')?.s ?? null).toBeNull();
    });

    // A cut that an earlier cut filled moves the formatting it brought.
    it('moves the formatting a chain of cuts brought', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19);
        await cut_cell([1, 0], [2, 0], copy_text(loaded, 0, 1));
        await cut_cell([2, 0], [2, 13], copy_text(loaded, 0, 1));
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C14')).toEqual(stored(bytes, 'B1'));
        expect(stored(viewer.file.bytes, 'C1')?.s ?? null).toBeNull();
        expect(stored(viewer.file.bytes, 'B1')?.s ?? null).toBeNull();
    });

    // The first cut left B18 with the default formatting; what is typed there
    // after has it, and a second cut moves that, not B18's original bold.
    it('moves the default a cut left, once the source is written again and cut again', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19);
        await cut_cell([1, 17], [2, 17], copy_text(loaded, 17, 1));
        await act(async () => {
            grid_mock.props!.onCellsEdited!([{ location: [1, 17], value: { kind: 'text', data: '5' } }], 'edit');
        });
        await cut_cell([1, 17], [2, 13], '5');
        expect(store.snapshot().get('13:2')?.movedFrom?.format).toEqual({});
        const font = (cell: unknown) => (cell as { themeOverride?: { baseFontStyle?: string } }).themeOverride?.baseFontStyle ?? '';
        expect(font(grid_mock.props!.getCellContent!([2, 13]))).not.toContain('600');
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C14')?.s ?? null).toBeNull();
        expect(cell_xml(viewer.file.bytes, 'C14')).toContain('>5<');
        expect(stored(viewer.file.bytes, 'C18')).toEqual(stored(bytes, 'B18'));
        expect(stored(viewer.file.bytes, 'B18')?.s ?? null).toBeNull();
    });

    it('fits a column to a cut value in the font the cut moved with it', async () => {
        // A canvas whose bold glyphs are far wider than its plain ones.
        const context = {
            font: '',
            measureText(text: string) { return { width: text.length * (/\b600\b/.test(this.font) ? 30 : 7) }; },
        };
        const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue(context as unknown as CanvasRenderingContext2D);
        try {
            const bytes = new Uint8Array(readFileSync(MOVED_TYPES));
            const source = await build_source_from_buffer(bytes, 'moves.xlsx');
            const loaded = source.read_rows(0, 0, 19).rows;
            const store = create_edit_session_store({ session_id: SESSION });
            const auto_fit_ref: { current: (() => Record<number, number> | null) | null } = { current: null };
            await render_grid(loaded, 3, { edit_session: store, auto_fit_ref } as never, true);
            // B18 is bold; C18, where it lands, is italic and not bold.
            await cut_cell([1, 17], [2, 17], copy_text(loaded, 17, 1, true));
            expect(painted(2, 17)).toBe('7.3');
            expect(auto_fit_ref.current!()![2]).toBe('7.3'.length * 30 + 16);
        } finally {
            canvas.mockRestore();
        }
    });

    it('shows a cut value in the formatting Save gives it', async () => {
        const { store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        // The date's own format, not C6's General; C18's 0.000 and italic give way to 0.0 and bold.
        await cut_cell([1, 5], [2, 5], copy_text(loaded, 5, 1, true));
        expect(painted(2, 5)).toBe('2024-03-15');
        await cut_cell([1, 17], [2, 17], copy_text(loaded, 17, 1, true));
        expect(painted(2, 17)).toBe('7.3');
        const font = (col: number, row: number) => {
            const cell = grid_mock.props!.getCellContent!([col, row]) as { themeOverride?: { baseFontStyle?: string } };
            return cell.themeOverride?.baseFontStyle ?? '';
        };
        expect(font(2, 17)).toContain('600');
        expect(font(2, 17)).not.toContain('italic');
        expect(store.snapshot().get('17:2')?.movedFrom?.format)
            .toEqual({ numberFormat: { code: '0.0' }, bold: true });
    });

    // A draft cut from before cuts moved formatting keeps its source's style
    // when a newer cut lands on its destination: only the newer cut moves any.
    it('leaves an older draft cut\'s source style alone when a new cut lands on its destination', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        await cut_cell([1, 0], [2, 0], copy_text(loaded, 0, 1, true));
        const previous = store.get('0:2')!;
        const { format: _format, ...legacy_move } = previous.movedFrom!;
        await act(async () => {
            store.install({ session_id: SESSION }, {
                ...Object.fromEntries(store.snapshot()),
                '0:2': { ...previous, movedFrom: legacy_move },
            });
        });
        expect(store.get('0:2')?.movedFrom?.format).toBeUndefined();
        await cut_cell([1, 17], [2, 0], copy_text(loaded, 17, 1, true));
        expect(store.get('0:2')?.movedFrom?.previous?.[0]?.format).toBeUndefined();
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'B1')).toMatchObject({ s: stored(bytes, 'B1')?.s, v: null });
        // The new cut still moves its own source's style and clears it.
        expect(stored(viewer.file.bytes, 'C1')).toEqual(stored(bytes, 'B18'));
        expect(stored(viewer.file.bytes, 'B18')?.s ?? null).toBeNull();
    });

    // A link with no cell of its own shows its display text, which a cut
    // moves as that text with the link, not as the number it reads as.
    it.each([[15, 'B15', '1e3'], [16, 'B16:B16', '1e3'], [17, 'B17', '123']])(
        'row %i: the label of a one-cell link %s',
        async (row, _ref, label) => {
            const { viewer, store, loaded } = await open_moves(MOVED_TYPES, 19);
            expect(copy_text(loaded, row - 1, 1)).toBe(label);
            await cut_cell([1, row - 1], [2, row - 1], label);
            await save_store(viewer, store);
            const saved = stored(viewer.file.bytes, `C${row}`);
            expect(saved?.t).toBe('inlineStr');
            await expect_saved_text(viewer.file.bytes, `C${row}`, row - 1, 2, label);
            const reopened = (await parse_xlsx(viewer.file.bytes)).data.sheets[0].rows[row - 1];
            expect(reopened[2]?.hyperlink).toMatchObject({ location: 'Data!A1' });
            expect(reopened[1]?.hyperlink).toBeUndefined();
        },
    );
});

/** Paste `text` into a cell as the data editor reports a paste: from this app's copy when `literal` is given. */
async function paste_cell(to: [number, number], text: string, literal?: true | 'string', source: 'paste' | 'edit' = 'paste') {
    const destination = clipboard_data(...to);
    await act(async () => {
        expect(grid_mock.props!.onCellsEdited!([{
            location: destination.gridLocation,
            value: { kind: 'text', data: text },
            ...(literal === undefined ? {} : { copiedFrom: { literal } }),
            targetRowIdentity: destination.rowIdentity,
            targetSourceColumn: destination.location[0],
        }], source)).not.toBe('refused');
    });
}

/** What the grid paints for a cell: its display text. */
function painted(col: number, display_row: number): string | undefined {
    return (grid_mock.props!.getCellContent!([col, display_row]) as { displayData?: string }).displayData;
}

describe('a cut string stays the string it was, before Save too', () => {
    it('shows a cut string as its text before Save, Formatting on', async () => {
        const { viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        await cut_cell([1, 9], [2, 9], copy_text(loaded, 9, 1));
        expect(painted(2, 9)).toBe('1e3');
        await cut_cell([1, 10], [2, 10], copy_text(loaded, 10, 1));
        expect(painted(2, 10)).toBe(' 123 ');
        await cut_cell([1, 11], [2, 11], copy_text(loaded, 11, 1));
        expect(painted(2, 11)).toBe('2024-03-15');
        await save_store(viewer, store);
        for (const [ref, row, text] of [['C10', 9, '1e3'], ['C11', 10, ' 123 '], ['C12', 11, '2024-03-15']] as const) {
            await expect_saved_text(viewer.file.bytes, ref, row, 2, text);
        }
    });

    it('shows a cut string as text when it lands on a cell showing the same text', async () => {
        const bytes = build_fixture_xlsx({
            sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>1e3</t></is></c>'
                + '<c r="B1" t="inlineStr"><is><t>1e3</t></is></c></row></sheetData>' }],
        });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const source = await build_source_from_buffer(bytes, 'cut-same-text.xlsx');
        const store = create_edit_session_store({ session_id: SESSION });
        await render_grid(source.read_rows(0, 0, 1).rows, 2, { edit_session: store }, true);
        await cut_cell([0, 0], [1, 0], '1e3');
        expect(store.get('0:1')?.valueKind).toBe('t');
        expect(painted(1, 0)).toBe('1e3');
        await save_store(viewer, store);
        await expect_saved_text(viewer.file.bytes, 'B1', 0, 1, '1e3');
    });

    it('reads typed or outside text as typed input, as before', async () => {
        const { viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        // A cut string retyped by hand, and text from another program.
        await cut_cell([1, 9], [2, 9], copy_text(loaded, 9, 1));
        await paste_cell([2, 9], '1e3', undefined, 'edit');
        expect(store.snapshot().get('9:2')?.valueKind).toBeUndefined();
        expect(painted(2, 9)).toBe('1000');
        await paste_cell([2, 10], '1e3');
        await save_store(viewer, store);
        // The number 1000, spelled as typed.
        expect(stored(viewer.file.bytes, 'C10')).toMatchObject({ t: 'n', v: '1e3' });
        expect(stored(viewer.file.bytes, 'C11')).toMatchObject({ t: 'n', v: '1e3' });
    });
});

/**
 * Paste the app's own copy of one cell on this sheet onto another, as the
 * data editor reports it once the copy's token matches: the copied cell, its
 * literal mark and what its paste clones, as the copy recorded them.
 */
async function paste_copy(
    from: [number, number],
    to: [number, number],
    text: string,
    /** What was copied, when that was before later gestures. */
    copied: ClipboardData = clipboard_data(...from),
    /** The text the clipboard holds, where the paste writes another (a formula, moved). */
    clipboard = text,
) {
    const destination = clipboard_data(...to);
    await act(async () => {
        expect(grid_mock.props!.onCellsEdited!([{
            location: destination.gridLocation,
            value: { kind: 'text', data: text },
            copiedFrom: {
                ...(copied.literal === undefined ? {} : { literal: copied.literal }),
                // As the data editor hands it on, with the cell's clipboard text.
                ...(copied.clone === undefined ? {} : { clone: { ...copied.clone, clipboard } }),
                cell: { sourceColumn: copied.location[0], rowIdentity: copied.rowIdentity },
            },
            targetRowIdentity: destination.rowIdentity,
            targetSourceColumn: destination.location[0],
        }], 'paste')).not.toBe('refused');
    });
}

/** The `<c>` element for `ref` without its own reference: what a clone writes. */
function cell_body(bytes: Uint8Array, ref: string): string | undefined {
    return cell_xml(bytes, ref)?.replace(/ r="[^"]*"/, '');
}

describe('a paste of the app\'s own copy clones the copied cell, as Excel\'s paste does', () => {
    it('gives the grid the digest of the file each delivery shows, which Save compares a copy\'s with', async () => {
        const { bytes, viewer } = await open_moves(MOVED_TYPES, 1);
        expect(delivered_digest(viewer)).toBe(content_digest(bytes));
        // A delivery from a committed change of the view, not of the file.
        const before = viewer.messages().length;
        const delivered = viewer.messages().filter((message) => message.type === 'workbookSnapshot').at(-1) as
            unknown as { snapshot: { generation: number; sourceGeneration: number } };
        const panel = vscode_mock.__getPanels()[0] as unknown as { __receive(message: unknown): Promise<void> };
        await panel.__receive({
            type: 'setExcelFirstRowHeader', sheetIndex: 0, sheetName: 'Data', enabled: true, requestId: 'header',
            generation: delivered.snapshot.generation, sourceGeneration: delivered.snapshot.sourceGeneration,
        });
        await vi.waitFor(() => expect(viewer.messages().slice(before)
            .some((message) => message.type === 'workbookSnapshot')).toBe(true));
        expect(delivered_digest(viewer)).toBe(content_digest(bytes));
        // A delivery of the file another program wrote.
        const { write_xlsx_workbook_cell_edits } = await import('../xlsx-package');
        const next = write_xlsx_workbook_cell_edits(bytes, [{ sheetIndex: 0, edits: [{ row: 1, col: 2, value: 'x' }] }]);
        await viewer.change(next);
        expect(delivered_digest(viewer)).toBe(content_digest(next));
    });

    it('writes a date stored as an ISO date as that date', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_ISO, 1);
        await paste_copy([1, 0], [2, 0], copy_text(loaded, 0, 1));
        await save_store(viewer, store);
        expect(stored(bytes, 'B1')?.t).toBe('d');
        expect(cell_body(viewer.file.bytes, 'C1')).toBe(cell_body(bytes, 'B1'));
    });

    it('writes an error as the error it is', async () => {
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" t="e"><v>#DIV/0!</v></c><c r="B1" t="inlineStr"><is><t>old</t></is></c></row>',
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0));
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('writes a number past fifteen digits exactly as stored', async () => {
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1"><v>9007199254740993</v></c><c r="B1" t="inlineStr"><is><t>old</t></is></c></row>',
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0));
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('writes a bold number over another bold value as that number', async () => {
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="1"><v>42</v></c><c r="B1" s="1"><v>7</v></c></row>',
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0));
        expect(store.get('0:1')?.valueRuns).toBeUndefined();
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('keeps a bold string that reads as a number a string', async () => {
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="1" t="inlineStr"><is><t>1e3</t></is></c><c r="B1" t="inlineStr"><is><t>old</t></is></c></row>',
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('keeps the runs of rich text', async () => {
        const { viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" t="inlineStr"><is><r><rPr><b/></rPr><t>Red</t></r><r><rPr><i/></rPr><t> Blue</t></r></is></c>'
            + '<c r="B1"><v>7</v></c></row>',
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        await save_store(viewer, store);
        const [reopened] = (await parse_xlsx(viewer.file.bytes)).data.sheets[0].rows;
        expect(reopened[0]?.richText?.runs).toMatchObject([
            { text: 'Red', style: { bold: true } }, { text: ' Blue', style: { italic: true } },
        ]);
        expect(reopened[1]?.richText).toEqual(reopened[0]?.richText);
    });

    it('brings the style the copied cell had when copied, through a chain of copies', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        // B1 is 1/3 in 0.00%, C18 italic 0.000, B18 bold 0.0.
        await paste_copy([1, 0], [2, 17], copy_text(loaded, 0, 1, true));
        await paste_copy([2, 17], [2, 13], '33.33%');
        await paste_copy([1, 17], [2, 17], copy_text(loaded, 17, 1, true));
        expect(painted(2, 13)).toBe('33.33%');
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'C14')).toBe(cell_body(bytes, 'B1'));
    });

    it('brings the default style from a cell a cut took its style away from', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        await cut_cell([1, 0], [2, 0], copy_text(loaded, 0, 1, true));
        await paste_cell([1, 0], '7', undefined, 'edit');
        await paste_copy([1, 0], [2, 17], '7');
        expect(painted(2, 17)).toBe('7');
        await save_store(viewer, store);
        expect(stored(bytes, 'B1')?.s).not.toBeNull();
        expect(stored(viewer.file.bytes, 'C18')).toMatchObject({ v: '7', s: null });
    });

    it('clones the cell as it was copied, though a cut lands on it before the paste', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        const copied = clipboard_data(1, 0);
        await cut_cell([1, 13], [1, 0], copy_text(loaded, 13, 1, true));
        await paste_copy([1, 0], [2, 13], copy_text(loaded, 0, 1, true), copied);
        expect(painted(2, 13)).toBe('33.33%');
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'C14')).toBe(cell_body(bytes, 'B1'));
    });

    it('shows a copied date with Formatting off as the reloaded file shows it', async () => {
        const { viewer, store, loaded } = await open_moves(MOVED_TYPES, 19);
        await paste_copy([1, 6], [2, 6], copy_text(loaded, 6, 1));
        const preview = painted(2, 6);
        await save_store(viewer, store);
        const reopened = await build_source_from_buffer(viewer.file.bytes, 'reopened.xlsx');
        const loaded_copy = reopened.read_rows(0, 6, 1).rows[0][2]!;
        expect(stored(viewer.file.bytes, 'C7')?.v).toBe('60');
        expect(preview).toBe(copied_cell_text(loaded_copy, false));
    });

    it('reads a value typed over a pasted copy in the copied cell\'s format', async () => {
        const { viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        // A date in a dated cell, onto a General one, then a new date typed.
        await paste_copy([1, 5], [2, 5], copy_text(loaded, 5, 1, true));
        await paste_cell([2, 5], '2024-03-16', undefined, 'edit');
        expect(painted(2, 5)).toBe('2024-03-16');
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C6')).toMatchObject({ t: 'n', v: '45367' });
    });

    it('moves a pasted copy on with a cut, as the cell it clones', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        await paste_copy([1, 0], [2, 17], copy_text(loaded, 0, 1, true));
        await cut_cell([2, 17], [2, 13], '33.33%');
        expect(painted(2, 13)).toBe('33.33%');
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'C14')).toBe(cell_body(bytes, 'B1'));
        // The cut leaves the cell it came from in the default style.
        expect(stored(viewer.file.bytes, 'C18')?.s ?? null).toBeNull();
    });

    it('keeps a copy taken before the app\'s own Save a clone when that Save wrote none of its cells', async () => {
        const { create_own_save_transitions } = await import('../webview/own-save-transitions');
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        const copied = clipboard_data(1, 0);
        await paste_cell([2, 1], 'x');
        await save_recorded(viewer, store, create_own_save_transitions());
        await paste_copy([1, 0], [2, 13], copy_text(loaded, 0, 1, true), copied);
        expect(store.get('13:2')?.clonedFrom?.revision).toBe(delivered_digest(viewer));
        expect(grid_mock.posted).not.toContainEqual({ type: 'showWarning', message: expect.stringContaining('pasted as text') });
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'C14')).toBe(cell_body(bytes, 'B1'));
    });

    it('pastes a copy taken before the app\'s own Save that wrote its cell as its text, and says so', async () => {
        const { create_own_save_transitions } = await import('../webview/own-save-transitions');
        const { viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        const copied = clipboard_data(1, 0);
        await paste_cell([1, 0], '5', undefined, 'edit');
        await save_recorded(viewer, store, create_own_save_transitions());
        // The Save wrote the copied cell: the paste is the text it showed, as
        // from another program.
        await paste_copy([1, 0], [2, 13], copy_text(loaded, 0, 1, true), copied);
        expect(store.get('13:2')?.clonedFrom).toBeUndefined();
        await vi.waitFor(() => expect(grid_mock.posted)
            .toContainEqual({ type: 'showWarning', message: expect.stringContaining('pasted as text') }));
        await paste_cell([2, 12], '33.33%');
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'C14')).toBe(cell_body(viewer.file.bytes, 'C13'));
    });

    it('saves a pasted copy as the text it showed when the file changes before the Save, and says so', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        await paste_copy([1, 0], [2, 13], copy_text(loaded, 0, 1, true));
        expect(store.get('13:2')?.clonedFrom).toBeDefined();
        // Another program writes the file.
        const { write_xlsx_workbook_cell_edits } = await import('../xlsx-package');
        await viewer.change(write_xlsx_workbook_cell_edits(bytes, [{ sheetIndex: 0, edits: [{ row: 1, col: 2, value: 'x' }] }]));
        await viewer.acknowledge();
        await grid_mock.rerender!({ source_digest: delivered_digest(viewer), show_formatting: false });
        // What Save writes now, with Formatting off too.
        expect(painted(2, 13)).toBe('33.33%');
        await paste_cell([2, 12], '33.33%');
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'C14')).toBe(cell_body(viewer.file.bytes, 'C13'));
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('copied from an earlier version of this file'));
    });

    it('keeps a pasted clone through the wire, a restart\'s restore and history, and saves it', async () => {
        const { is_strict_wire_dirty_entry, sanitized_dirty_entry } = await import('../types');
        const { overlay_state_from_dirty_entry, dirty_entry_from_overlay_state } = await import('../webview/history-cell-state-model');
        const { wire_overlay_from_cell_overlay_state, cell_overlay_state_from_wire } = await import('../webview/history-replay-wire-model');
        const { sanitized_wire_cell_overlay_state } = await import('../history-replay-protocol');
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        await paste_copy([1, 0], [2, 13], copy_text(loaded, 0, 1, true));
        const entry = store.get('13:2')!;
        expect(entry.clonedFrom).toMatchObject({ row: 0, col: 1, content: { row: 0, col: 1 } });
        const wire = JSON.parse(JSON.stringify(entry)) as unknown;
        expect(is_strict_wire_dirty_entry(wire)).toBe(true);
        expect(sanitized_dirty_entry(wire as never)).toEqual(entry);
        const overlay = sanitized_wire_cell_overlay_state(JSON.parse(JSON.stringify(
            wire_overlay_from_cell_overlay_state(overlay_state_from_dirty_entry(entry) as never),
        )));
        expect(overlay).toBeDefined();
        const replayed = dirty_entry_from_overlay_state(cell_overlay_state_from_wire(overlay!) as never);
        expect(replayed?.clonedFrom).toEqual(entry.clonedFrom);
        if (replayed === undefined) throw new Error('No entry came back.');
        await act(async () => { store.install({ session_id: SESSION }, { '13:2': replayed }); });
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'C14')).toBe(cell_body(bytes, 'B1'));
    });

    it('reads text from another program as typed, in the cell\'s own style', async () => {
        const { bytes, viewer, store } = await open_moves(MOVED_TYPES, 19, true);
        await paste_cell([2, 0], '1e3');
        expect(store.get('0:2')?.clonedFrom).toBeUndefined();
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C1')).toMatchObject({ t: 'n', v: '1e3', s: stored(bytes, 'C1')?.s ?? null });
    });
});

describe('a copy that no longer clones pastes, shows and saves as its clipboard text from another program would', () => {
    /** Change the file as another program does, and deliver it to the grid. */
    async function change_outside(
        viewer: Awaited<ReturnType<typeof open_xlsx>>,
        bytes: Uint8Array,
        edit: { row: number; col: number; value: string },
        extra: Record<string, unknown> = {},
    ) {
        const { write_xlsx_workbook_cell_edits } = await import('../xlsx-package');
        await viewer.change(write_xlsx_workbook_cell_edits(bytes, [{ sheetIndex: 0, edits: [edit] }]));
        await viewer.acknowledge();
        await grid_mock.rerender!({ source_digest: delivered_digest(viewer), ...extra });
    }

    it('saves a paste of a copy taken with Formatting off as that text when the file changes before the Save', async () => {
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>9</v></c><c r="C1"><v>7</v></c></row>', 3,
        );
        const copied_text = copy_text(loaded, 0, 0);
        expect(copied_text).toBe('0.5');
        await paste_copy([0, 0], [1, 0], copied_text);
        await change_outside(viewer, bytes, { row: 0, col: 0, value: '0.75' });
        await paste_cell([2, 0], copied_text);
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(viewer.file.bytes, 'C1'));
    });

    it('saves a paste of rich text as its plain text, without the copied runs, when the file changes before the Save', async () => {
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" t="inlineStr"><is><r><rPr><b/></rPr><t>Red</t></r><r><rPr><i/></rPr><t> Blue</t></r></is></c>'
            + '<c r="B1"><v>7</v></c><c r="C1"><v>9</v></c></row>', 3, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        await change_outside(viewer, bytes, { row: 0, col: 0, value: '8' });
        await paste_cell([2, 0], 'Red Blue');
        const content = (col: number) => {
            const { location: _location, clipboardData: _clipboard, ...cell } =
                grid_mock.props!.getCellContent!([col, 0]) as Record<string, unknown>;
            return cell;
        };
        expect(content(1)).toEqual(content(2));
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(viewer.file.bytes, 'C1'));
    });

    it('shows such a paste in the cell\'s own format, as Save writes it', async () => {
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1"><v>0.5</v></c><c r="B1" s="2"><v>0.75</v></c><c r="C1"><v>7</v></c></row>', 3, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        expect(painted(1, 0)).toBe('0.5');
        await change_outside(viewer, bytes, { row: 0, col: 2, value: '8' });
        const display = painted(1, 0);
        await save_store(viewer, store);
        const reopened = await build_source_from_buffer(viewer.file.bytes, 'saved.xlsx');
        const value = reopened.read_rows(0, 0, 1).rows[0][1]!;
        expect(value.formatted).toBe('50%');
        expect(display).toBe(value.formatted);
    });

    it('keeps text that no formula can be a string, at the paste and at Save', async () => {
        const body = '<row r="1"><c r="A1" t="inlineStr"><is><t>=(</t></is></c><c r="B1"><v>1</v></c><c r="C1"><v>2</v></c><c r="D1"><v>3</v></c></row>';
        const { bytes, viewer, store } = await open_body(body, 4, true);
        // Pasted, then the file changes before the Save.
        await paste_copy([0, 0], [3, 0], '=(');
        const copied = clipboard_data(0, 0);
        await change_outside(viewer, bytes, { row: 0, col: 1, value: '5' });
        expect(painted(3, 0)).toBe('=(');
        // Copied before the change, pasted after it.
        await paste_copy([0, 0], [2, 0], '=(', copied);
        expect(store.get('0:2')).toMatchObject({ value: '=(' });
        expect(painted(2, 0)).toBe('=(');
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'D1')).toMatchObject({ t: 'inlineStr' });
        expect(cell_body(viewer.file.bytes, 'C1')).toBe(cell_body(viewer.file.bytes, 'D1'));
        expect(cell_body(viewer.file.bytes, 'D1')).toContain('=(');
    });

    it('saves a formula pasted from the app\'s own copy as its clipboard text when the file changes before the Save', async () => {
        const { bytes, viewer, store } = await open_body(
            '<row r="1"><c r="A1" s="1"><f>C1+1</f><v>11</v></c><c r="B1"><v>7</v></c><c r="C1"><v>10</v></c></row>', 3, true,
        );
        await paste_copy([0, 0], [1, 0], '=D1+1', clipboard_data(0, 0), '11');
        expect(store.get('0:1')).toMatchObject({ value: '=D1+1', clonedFrom: { clip: '11' } });
        await change_outside(viewer, bytes, { row: 0, col: 2, value: '12' });
        expect(painted(1, 0)).toBe('11');
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'B1')).toEqual({ t: 'n', s: null, v: '11' });
    });

    it('lands as text from another program would on a cell with its own font, at the paste and at Save', async () => {
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1" s="1"><v>7</v></c><c r="C1" s="1"><v>8</v></c>'
            + '<c r="D1" s="1"><v>9</v></c><c r="E1"><v>1</v></c></row>', 5, true,
        );
        const text = copy_text(loaded, 0, 0, true);
        const copied = clipboard_data(0, 0);
        // Pasted before the file changes, saved after.
        await paste_copy([0, 0], [3, 0], text);
        await change_outside(viewer, bytes, { row: 0, col: 4, value: '2' });
        // From another program, and copied before the change.
        await paste_cell([1, 0], text);
        await paste_copy([0, 0], [2, 0], text, copied);
        const content = (col: number) => {
            const { location: _location, clipboardData: _clipboard, ...cell } =
                grid_mock.props!.getCellContent!([col, 0]) as Record<string, unknown>;
            return cell;
        };
        expect(content(2)).toEqual(content(1));
        expect(content(3)).toEqual(content(1));
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'C1')).toBe(cell_body(viewer.file.bytes, 'B1'));
        expect(cell_body(viewer.file.bytes, 'D1')).toBe(cell_body(viewer.file.bytes, 'B1'));
        expect(stored(viewer.file.bytes, 'B1')).toMatchObject({ s: '1' });
    });

    it('pastes a copy of a pasted copy that no longer clones as the text that cell shows', async () => {
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>1</v></c><c r="C1"><v>7</v></c></row>', 3, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        await change_outside(viewer, bytes, { row: 0, col: 0, value: '0.75' });
        expect(painted(1, 0)).toBe('50%');
        // The copy of B1 names the file B1's paste was copied from.
        expect(clipboard_data(1, 0).clone).toMatchObject({ revision: content_digest(bytes) });
        await paste_copy([1, 0], [2, 0], '50%');
        expect(store.get('0:2')?.clonedFrom).toBeUndefined();
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        await save_store(viewer, store);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('A pasted cell was copied from an earlier version'));
        expect(cell_body(viewer.file.bytes, 'C1')).toBe(cell_body(viewer.file.bytes, 'B1'));
    });

    // Each stored type, pasted from the app's own copy and saved after
    // another program changed the file, against the same text pasted from
    // another program onto the same cell.
    const ROWS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 18];
    it.each(ROWS)('shows and saves row %i as text from another program would, or as the string it copied', async (r) => {
        const outside = await open_moves(MOVED_TYPES, 19, true);
        const text = copy_text(outside.loaded, r - 1, 1, true);
        const source = outside.loaded[r - 1][1]!;
        const string = source.rawType === 'string' || (source.rawType === undefined && typeof source.raw === 'string');
        await paste_cell([2, r - 1], text);
        const outside_preview = painted(2, r - 1);
        await save_store(outside.viewer, outside.store);
        const outside_body = cell_body(outside.viewer.file.bytes, `C${r}`);
        tear_down();
        const stale = await open_moves(MOVED_TYPES, 19, true);
        await paste_copy([1, r - 1], [2, r - 1], text);
        await change_outside(stale.viewer, stale.bytes, { row: 0, col: 3, value: 'x' }, { show_formatting: true });
        const preview = painted(2, r - 1);
        await save_store(stale.viewer, stale.store);
        if (!string) {
            expect(preview).toBe(outside_preview);
            expect(cell_body(stale.viewer.file.bytes, `C${r}`)).toBe(outside_body);
            return;
        }
        // The app's own copy of a string is that string.
        expect(preview).toBe(text);
        expect(stored(stale.viewer.file.bytes, `C${r}`)?.t).toBe('inlineStr');
        expect((await parse_xlsx(stale.viewer.file.bytes)).data.sheets[0].rows[r - 1][2]?.raw).toBe(text);
    });

    // Strings that read as a formula, as Markdown, or as a number: the app's
    // own copy of a string is that string where it no longer clones too, the
    // same at the paste and at Save.
    const STRINGS = '<row r="1"><c r="A1" t="inlineStr"><is><t>=1+1</t></is></c><c r="B1" t="inlineStr"><is><t>**x**</t></is></c>'
        + '<c r="C1" t="inlineStr"><is><t>1e3</t></is></c><c r="D1"><v>2</v></c><c r="E1"><v>1</v></c></row>';
    it.each([[0, '=1+1'], [1, '**x**'], [2, '1e3']] as const)('keeps the string in column %i a string once the file changed', async (col, text) => {
        // Copied before the file changed, pasted after.
        const at_paste = await open_body(STRINGS, 5, true);
        const copied = clipboard_data(col, 0);
        await change_outside(at_paste.viewer, at_paste.bytes, { row: 0, col: 4, value: '5' });
        await paste_copy([col, 0], [3, 0], text, copied);
        expect(at_paste.store.get('0:3')).toMatchObject({ value: text, valueKind: 't' });
        expect(at_paste.store.get('0:3')?.clonedFrom).toBeUndefined();
        expect(painted(3, 0)).toBe(text);
        await save_store(at_paste.viewer, at_paste.store);
        const at_paste_body = cell_body(at_paste.viewer.file.bytes, 'D1');
        expect(stored(at_paste.viewer.file.bytes, 'D1')?.t).toBe('inlineStr');
        expect((await parse_xlsx(at_paste.viewer.file.bytes)).data.sheets[0].rows[0][3]?.raw).toBe(text);
        tear_down();
        // Pasted before the file changed, saved after.
        const at_save = await open_body(STRINGS, 5, true);
        await paste_copy([col, 0], [3, 0], text);
        expect(at_save.store.get('0:3')?.clonedFrom).toBeDefined();
        await change_outside(at_save.viewer, at_save.bytes, { row: 0, col: 4, value: '5' });
        expect(painted(3, 0)).toBe(text);
        await save_store(at_save.viewer, at_save.store);
        expect(cell_body(at_save.viewer.file.bytes, 'D1')).toBe(at_paste_body);
    });

    // Text from another program reads as typed, as before.
    it('reads =1+1, **x** and 1e3 from another program as typed', async () => {
        const { viewer, store } = await open_body(STRINGS, 5, true);
        await paste_cell([3, 0], '=1+1');
        await paste_cell([4, 0], '1e3');
        expect(store.get('0:3')?.valueKind).toBeUndefined();
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'D1')).toContain('<f>1+1</f>');
        expect(stored(viewer.file.bytes, 'E1')).toMatchObject({ t: 'n', v: '1e3' });
    });
});

describe('a paste of the app\'s own copy onto a cell that reads the same still clones it', () => {
    it('saves a bold number pasted onto the same plain number bold', async () => {
        const { bytes, viewer, store, loaded } = await open_body('<row r="1"><c r="A1" s="1"><v>42</v></c><c r="B1"><v>42</v></c></row>');
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0));
        expect(store.get('0:1')?.clonedFrom).toMatchObject({ row: 0, col: 0, format: { bold: true } });
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('keeps a pasted copy\'s format when the cell\'s own value is typed back over it', async () => {
        const { viewer, store, loaded } = await open_body('<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>1</v></c></row>', 2, true);
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        await paste_cell([1, 0], '1', undefined, 'edit');
        expect(store.get('0:1')?.clonedFrom).toMatchObject({ row: 0, col: 0, content: null });
        expect(painted(1, 0)).toBe('100%');
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'B1')).toMatchObject({ s: '2', v: '1' });
    });

    it('leaves a cell alone when its text pastes onto it from another program, or from its own copy', async () => {
        const { store, loaded } = await open_body('<row r="1"><c r="A1" s="1"><v>42</v></c><c r="B1"><v>42</v></c></row>');
        await paste_cell([1, 0], '42');
        await paste_copy([0, 0], [0, 0], copy_text(loaded, 0, 0));
        expect(store.snapshot().size).toBe(0);
    });
});

describe('Undo after Save of a pasted copy', () => {
    it('puts back the value and the style the cell had, after another Save too, and Redo the pasted cell', async () => {
        const { saved_history_cells } = await import('../webview/csv-save-lifecycle');
        const { absent_overlay, build_cell_history_delta, history_value, overlay_state_from_dirty_entry, rebase_saved_cell_delta } =
            await import('../webview/history-cell-state-model');
        const { plan_history_replay } = await import('../webview/history-replay-model');
        const { wire_overlay_from_cell_overlay_state } = await import('../webview/history-replay-wire-model');
        // A1 is 0.5 in a percent style; B1 is 1 in its own.
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>1</v></c></row>', 2, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const worksheet = { sheetIndex: 0, sheetName: 'Data' };
        const delta = build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1,
            before: absent_overlay(), after: overlay_state_from_dirty_entry(store.get('0:1')!),
            persistedValue: history_value('1'), persistedHyperlink: null,
        })!;
        const payload = collect_save_payload(store.snapshot());
        if (payload.status !== 'ready') throw new Error('Save payload was blocked.');
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
        // The Save says how the cell was stored before and after it.
        const receipt = sheet_receipt(viewer)!;
        expect(receipt.sheet).toMatchObject({ changed: [{ row: 0, col: 1 }], exact: true });
        expect(receipt.stored?.get('0:1')).toMatchObject({ before: { v: '1' }, after: { v: '0.5', s: 2 } });
        const [saved] = saved_history_cells(
            { ...worksheet, ...payload } as never, worksheet, undefined, 'markdown', receipt.stored, receipt,
        );
        const rebased = rebase_saved_cell_delta(delta, saved)!;
        // Another Save, of another cell.
        await act(async () => { store.install({ session_id: SESSION }, {}); });
        await after_save(viewer);
        await paste_cell([0, 0], '0.75', undefined, 'edit');
        await save_store(viewer, store);
        await act(async () => { store.install({ session_id: SESSION }, {}); });
        await after_save(viewer);
        // Undo: the value and the style the cell had, through the host's replay.
        const read = () => ({ overlay: absent_overlay(), persisted: history_value('0.5'), persistedHyperlink: null });
        const undo = plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: rebased }] } as never, 'undo', read);
        if (undo.kind !== 'plan') throw new Error(JSON.stringify(undo));
        const [write] = undo.writes;
        expect(write.entry).toMatchObject({ value: '1', storedValue: { value: '1', cell: { v: '1' }, over: { v: '0.5', s: 2 } } });
        expect(write.entry?.clonedFrom).toBeUndefined();
        expect(await viewer.replay('undo-paste', [{
            ordinal: 0, worksheet, sourceRow: 0, sourceColumn: 1,
            overlay: wire_overlay_from_cell_overlay_state(absent_overlay()),
        }], [write.entry])).toBeDefined();
        const held = viewer.durable().pendingEdits?.[0]?.cells ?? {};
        expect(held['0:1']).toMatchObject({ value: '1', storedValue: { cell: { v: '1' } } });
        expect((await viewer.save([{ sheetIndex: 0, cells: held as never }])).success).toBe(true);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'B1'));
        // Redo is the saved cell itself.
        const redo = plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: rebased }] } as never, 'redo', () => ({
            overlay: overlay_state_from_dirty_entry(write.entry!), persisted: history_value('0.5'), persistedHyperlink: null,
        }));
        if (redo.kind !== 'plan') throw new Error(JSON.stringify(redo));
        expect(redo.writes[0].entry).toBeUndefined();
    });

    it('shows the style Undo puts back', async () => {
        const { saved_history_cells } = await import('../webview/csv-save-lifecycle');
        const { create_own_save_transitions } = await import('../webview/own-save-transitions');
        const { absent_overlay, build_cell_history_delta, history_value, overlay_state_from_dirty_entry, rebase_saved_cell_delta } =
            await import('../webview/history-cell-state-model');
        const { plan_history_replay } = await import('../webview/history-replay-model');
        // B1 is a plain 1; a copy of the percent A1 pasted over it and saved.
        const { viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>1</v></c></row>', 2, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const worksheet = { sheetIndex: 0, sheetName: 'Data' };
        const delta = build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1,
            before: absent_overlay(), after: overlay_state_from_dirty_entry(store.get('0:1')!),
            persistedValue: history_value('1'), persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, create_own_save_transitions());
        expect(saved.receipt?.styles).toEqual(expect.arrayContaining([{ index: 0, format: {} }]));
        const [cell] = saved_history_cells(
            { ...worksheet, ...saved.payload } as never, worksheet, undefined, 'markdown', saved.receipt?.stored, saved.receipt,
        );
        const undo = plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: rebase_saved_cell_delta(delta, cell)! }] } as never,
            'undo', () => ({ overlay: absent_overlay(), persisted: history_value('0.5'), persistedHyperlink: null }));
        if (undo.kind !== 'plan') throw new Error(JSON.stringify(undo));
        expect(undo.writes[0].entry?.storedValue).toMatchObject({ value: '1', cell: { v: '1' }, format: {} });
        // As the grid shows the saved file: B1 is the pasted percent.
        await act(async () => { store.install({ session_id: SESSION }, {}); });
        await after_save(viewer);
        const reloaded = (await build_source_from_buffer(viewer.file.bytes, 'saved.xlsx')).read_rows(0, 0, 1).rows;
        await render_grid(reloaded, 2, { edit_session: store }, true, delivered_digest(viewer));
        expect(painted(1, 0)).toBe('50%');
        await act(async () => { store.install({ session_id: SESSION }, { '0:1': undo.writes[0].entry! }); });
        // The plain 1 Undo puts back, as Save will write it.
        expect(painted(1, 0)).toBe('1');
    });
});

describe('a paste of the app\'s own copy too large to keep as clones', () => {
    /** Paste several cells of the app's own copy in one gesture. */
    async function paste_copies(pairs: readonly [[number, number], [number, number], string][]) {
        const items = pairs.map(([from, to, text]) => {
            const copied = clipboard_data(...from);
            const destination = clipboard_data(...to);
            return {
                location: destination.gridLocation,
                value: { kind: 'text', data: text },
                copiedFrom: {
                    ...(copied.literal === undefined ? {} : { literal: copied.literal }),
                    ...(copied.clone === undefined ? {} : { clone: { ...copied.clone, clipboard: text } }),
                    cell: { sourceColumn: copied.location[0], rowIdentity: copied.rowIdentity },
                },
                targetRowIdentity: destination.rowIdentity,
                targetSourceColumn: destination.location[0],
            };
        });
        let result: unknown;
        await act(async () => { result = grid_mock.props!.onCellsEdited!(items, 'paste'); });
        return result;
    }

    /**
     * Pending edits elsewhere that leave `room` bytes of what the grid's
     * pending changes may hold, measured by its own pending store.
     */
    function filler(pending: PendingRowStore, room: number): Record<string, { value: string; base: string }> {
        const encoded = (cells: object) => new TextEncoder().encode(JSON.stringify(cells)).byteLength;
        const one = (length: number) => ({ '99999:0': { value: 'x'.repeat(length), base: '' } });
        // The most the cells may encode to: the longest single value that fits.
        let low = 0;
        let high = 9_000_000;
        while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            if (pending.envelope_fits(one(mid) as never)) low = mid;
            else high = mid - 1;
        }
        const target = encoded(one(low)) - room;
        const cells: Record<string, { value: string; base: string }> = {};
        const chunk = 'x'.repeat(30_000);
        for (let row = 1000; row < 1000 + Math.floor(target / 30_100) - 1; row += 1) cells[`${row}:0`] = { value: chunk, base: '' };
        const rest = target - encoded({ ...cells, '99999:0': { value: '', base: '' } });
        cells['99999:0'] = { value: 'x'.repeat(rest), base: '' };
        expect(encoded(cells)).toBe(target);
        return cells;
    }

    async function open_with_pending(show_formatting = true) {
        const bytes = new Uint8Array(readFileSync(MOVED_TYPES));
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const source = await build_source_from_buffer(bytes, 'moves.xlsx');
        const loaded = source.read_rows(0, 0, 19).rows;
        const store = create_edit_session_store({ session_id: SESSION });
        const pending = create_pending_row_store({ session_id: SESSION });
        await render_grid(loaded, 3, { edit_session: store, pending_row_store: pending }, show_formatting, delivered_digest(viewer));
        return { store, pending };
    }

    const PASTE: [[number, number], [number, number], string][] = [
        [[1, 0], [2, 9], '33.33%'], [[1, 1], [2, 10], '1.23457E+15'], [[1, 2], [2, 11], '1.00'], [[1, 3], [2, 12], 'TRUE'],
    ];

    it('pastes as values, and says so, where the clones would not fit', async () => {
        const { store, pending } = await open_with_pending();
        // Room for the four cells as values, not as clones.
        const cells = filler(pending, 600);
        await act(async () => { store.install({ session_id: SESSION }, cells); });
        expect(await paste_copies(PASTE)).not.toBe('refused');
        await vi.waitFor(() => expect(grid_mock.posted)
            .toContainEqual({ type: 'showWarning', message: expect.stringContaining("Formatting wasn't copied") }));
        for (const key of ['9:2', '10:2', '11:2', '12:2']) {
            expect(store.get(key)).toBeDefined();
            expect(store.get(key)?.clonedFrom).toBeUndefined();
        }
        expect(store.get('9:2')?.value).toBe('33.33%');
    });

    it('pastes rich text as its plain text where the clones would not fit, without the copied runs', async () => {
        const bytes = build_fixture_xlsx({ sheets: [{ name: 'Data', body:
            '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><r><rPr><b/></rPr><t>Red</t></r><r><rPr><i/></rPr><t> Blue</t></r></is></c>'
            + '<c r="B1"><v>1</v></c><c r="C1"><v>2</v></c><c r="D1"><v>3</v></c><c r="E1"><v>4</v></c></row></sheetData>',
        }] });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const source = await build_source_from_buffer(bytes, 'body.xlsx');
        const loaded = source.read_rows(0, 0, 1).rows;
        const store = create_edit_session_store({ session_id: SESSION });
        const pending = create_pending_row_store({ session_id: SESSION });
        await render_grid(loaded, 5, { edit_session: store, pending_row_store: pending }, true, delivered_digest(viewer));
        const cells = filler(pending, 900);
        await act(async () => { store.install({ session_id: SESSION }, cells); });
        const pairs = [1, 2, 3, 4].map((column): [[number, number], [number, number], string] =>
            [[0, 0], [column, 0], 'Red Blue']);
        expect(await paste_copies(pairs)).not.toBe('refused');
        await vi.waitFor(() => expect(grid_mock.posted)
            .toContainEqual({ type: 'showWarning', message: expect.stringContaining('Formatting wasn\'t copied') }));
        expect(store.get('0:1')?.clonedFrom).toBeUndefined();
        expect(store.get('0:1')?.valueRuns).toBeUndefined();
        // A string copied stays that string.
        expect(store.get('0:1')?.valueKind).toBe('t');
        const kept = Object.fromEntries([...store.snapshot()].filter(([key]) => key.startsWith('0:')));
        await act(async () => { store.install({ session_id: SESSION }, kept); });
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).not.toContain('<rPr>');
    });

    it('pastes as values onto a cell with its own font as text from another program does', async () => {
        const bytes = build_fixture_xlsx({ sheets: [{ name: 'Data', body:
            '<sheetData><row r="1"><c r="A1" s="2"><v>0.5</v></c>'
            + '<c r="B1" s="1"><v>1</v></c><c r="C1" s="1"><v>2</v></c><c r="D1" s="1"><v>3</v></c><c r="E1" s="1"><v>4</v></c><c r="F1" s="1"><v>5</v></c></row></sheetData>',
        }] });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const source = await build_source_from_buffer(bytes, 'body.xlsx');
        const loaded = source.read_rows(0, 0, 1).rows;
        const store = create_edit_session_store({ session_id: SESSION });
        const pending = create_pending_row_store({ session_id: SESSION });
        await render_grid(loaded, 6, { edit_session: store, pending_row_store: pending }, true, delivered_digest(viewer));
        const text = copy_text(loaded, 0, 0, true);
        const cells = filler(pending, 900);
        await act(async () => { store.install({ session_id: SESSION }, cells); });
        const pairs = [1, 2, 3, 4].map((column): [[number, number], [number, number], string] => [[0, 0], [column, 0], text]);
        expect(await paste_copies(pairs)).not.toBe('refused');
        await vi.waitFor(() => expect(grid_mock.posted)
            .toContainEqual({ type: 'showWarning', message: expect.stringContaining('Formatting wasn\'t copied') }));
        expect(store.get('0:1')?.clonedFrom).toBeUndefined();
        const kept = Object.fromEntries([...store.snapshot()].filter(([key]) => key.startsWith('0:')));
        await act(async () => { store.install({ session_id: SESSION }, kept); });
        await paste_cell([5, 0], text);
        const content = (col: number) => {
            const { location: _location, clipboardData: _clipboard, ...cell } =
                grid_mock.props!.getCellContent!([col, 0]) as Record<string, unknown>;
            return cell;
        };
        expect(content(1)).toEqual(content(5));
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(viewer.file.bytes, 'F1'));
    });

    it('keeps them as clones where they fit', async () => {
        const { store, pending } = await open_with_pending();
        const cells = filler(pending, 5_000);
        await act(async () => { store.install({ session_id: SESSION }, cells); });
        expect(await paste_copies(PASTE)).not.toBe('refused');
        expect(grid_mock.posted).not.toContainEqual({ type: 'showWarning', message: expect.stringContaining("Formatting wasn't copied") });
        for (const key of ['9:2', '10:2', '11:2', '12:2']) expect(store.get(key)?.clonedFrom).toBeDefined();
    });
});

describe('Undo after Save of two pastes onto one cell, and of a paste saved as its text', () => {
    // A1 is 0.5 in a percent style, B1 is 1, C1 is a bold 42.
    const BODY = '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>1</v></c><c r="C1" s="1"><v>42</v></c></row>';

    async function two_pastes() {
        const { create_own_save_transitions } = await import('../webview/own-save-transitions');
        const { saved_history_cells } = await import('../webview/csv-save-lifecycle');
        const { absent_overlay, build_cell_history_delta, history_value, overlay_state_from_dirty_entry, rebase_saved_cell_delta } =
            await import('../webview/history-cell-state-model');
        const opened = await open_body(BODY, 3, true);
        const { store, loaded } = opened;
        const worksheet = { sheetIndex: 0, sheetName: 'Data' };
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const first = store.get('0:1')!;
        await paste_copy([2, 0], [1, 0], copy_text(loaded, 0, 2, true));
        const second = store.get('0:1')!;
        const deltas = [
            build_cell_history_delta({
                worksheet, sourceRow: 0, sourceColumn: 1, before: absent_overlay(), after: overlay_state_from_dirty_entry(first),
                persistedValue: history_value('1'), persistedHyperlink: null,
            })!,
            build_cell_history_delta({
                worksheet, sourceRow: 0, sourceColumn: 1,
                before: overlay_state_from_dirty_entry(first), after: overlay_state_from_dirty_entry(second),
                persistedValue: history_value('1'), persistedHyperlink: null,
            })!,
        ];
        return {
            ...opened, worksheet, first, deltas,
            save_and_rebase: async () => {
                const saved = await save_recorded(opened.viewer, store, create_own_save_transitions());
                const cells = saved_history_cells(
                    { ...worksheet, ...saved.payload } as never, worksheet, undefined, 'markdown', saved.receipt?.stored, saved.receipt,
                );
                const cell = cells.find((candidate) => candidate.sourceColumn === 1)!;
                return deltas.map((delta) => rebase_saved_cell_delta(delta, cell)!);
            },
        };
    }

    it('puts back the earlier paste exactly when the Save wrote none of its cells', async () => {
        const { absent_overlay, history_value } = await import('../webview/history-cell-state-model');
        const { plan_history_replay } = await import('../webview/history-replay-model');
        const { wire_overlay_from_cell_overlay_state } = await import('../webview/history-replay-wire-model');
        const { bytes, viewer, worksheet, save_and_rebase } = await two_pastes();
        const [, second] = await save_and_rebase();
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'C1'));
        // As the host reads the saved cell: a bold 42.
        const undo = plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: second }] } as never, 'undo', () => ({
            overlay: absent_overlay(), persisted: history_value('42', { runs: [{ text: '42', style: { bold: true } }] }),
            persistedHyperlink: null,
        }));
        if (undo.kind !== 'plan') throw new Error(JSON.stringify(undo));
        const [write] = undo.writes;
        // The first paste, as the clone it was, in the file the Save wrote.
        expect(write.entry?.clonedFrom).toMatchObject({ row: 0, col: 0, content: { row: 0, col: 0 }, revision: delivered_digest(viewer) });
        expect(await viewer.replay('undo-second', [{
            ordinal: 0, worksheet, sourceRow: 0, sourceColumn: 1,
            overlay: wire_overlay_from_cell_overlay_state(absent_overlay()),
        }], [write.entry])).toBeDefined();
        const held = viewer.durable().pendingEdits?.[0]?.cells ?? {};
        expect((await viewer.save([{ sheetIndex: 0, cells: held as never }])).success).toBe(true);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('refuses Undo of the later paste, with its message, when the Save wrote the earlier one\'s cell', async () => {
        const { absent_overlay, history_value } = await import('../webview/history-cell-state-model');
        const { plan_history_replay } = await import('../webview/history-replay-model');
        const { history_refusal_warning } = await import('../webview/history-command-model');
        const { store, save_and_rebase } = await two_pastes();
        // The Save also writes A1, the cell the first paste cloned.
        await paste_cell([0, 0], '0.75', undefined, 'edit');
        expect(store.get('0:0')).toBeDefined();
        const [first, second] = await save_and_rebase();
        const undo = plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: second }] } as never, 'undo', () => ({
            overlay: absent_overlay(), persisted: history_value('42'), persistedHyperlink: null,
        }));
        expect(undo).toMatchObject({ kind: 'refused', reason: 'conflict' });
        expect(history_refusal_warning('conflict', 'undo', undefined)).toBe(
            'Undo could not be completed because the workbook changed. No changes were applied.',
        );
        // The earlier paste's own step ends in that clone too: it is kept as
        // recorded, and refused the same way.
        expect(first.afterOverlay).toMatchObject({ kind: 'present', value: { clonedFrom: { row: 0, col: 0 } } });
    });

    it('records a paste saved as the text it showed as that text, so Undo and Redo hold', async () => {
        const { create_own_save_transitions } = await import('../webview/own-save-transitions');
        const { saved_history_cells } = await import('../webview/csv-save-lifecycle');
        const { absent_overlay, build_cell_history_delta, history_value, overlay_state_from_dirty_entry, rebase_saved_cell_delta } =
            await import('../webview/history-cell-state-model');
        const { plan_history_replay } = await import('../webview/history-replay-model');
        const { wire_overlay_from_cell_overlay_state } = await import('../webview/history-replay-wire-model');
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        const worksheet = { sheetIndex: 0, sheetName: 'Data' };
        await paste_copy([1, 0], [2, 13], copy_text(loaded, 0, 1, true));
        const delta = build_cell_history_delta({
            worksheet, sourceRow: 13, sourceColumn: 2, before: absent_overlay(),
            after: overlay_state_from_dirty_entry(store.get('13:2')!), persistedValue: history_value(''), persistedHyperlink: null,
        })!;
        // Another program writes the file, then the Save types what the copy showed.
        const { write_xlsx_workbook_cell_edits } = await import('../xlsx-package');
        await viewer.change(write_xlsx_workbook_cell_edits(bytes, [{ sheetIndex: 0, edits: [{ row: 1, col: 2, value: 'x' }] }]));
        await viewer.acknowledge();
        const saved = await save_recorded(viewer, store, create_own_save_transitions());
        expect(stored(viewer.file.bytes, 'C14')).toMatchObject({ t: 'inlineStr' });
        const [cell] = saved_history_cells(
            { ...worksheet, ...saved.payload } as never, worksheet, undefined, 'markdown', saved.receipt?.stored, saved.receipt,
        );
        expect(cell.value).toMatchObject({ text: '33.33%' });
        const rebased = rebase_saved_cell_delta(delta, cell)!;
        // Redo is the saved cell; Undo empties it again.
        expect(rebased.afterOverlay).toEqual({ kind: 'absent' });
        const undo = plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: rebased }] } as never, 'undo', () => ({
            overlay: absent_overlay(), persisted: history_value('33.33%'), persistedHyperlink: null,
        }));
        if (undo.kind !== 'plan') throw new Error(JSON.stringify(undo));
        expect(undo.writes[0].entry).toMatchObject({ value: '', base: '33.33%' });
        expect(await viewer.replay('undo-typed', [{
            ordinal: 0, worksheet, sourceRow: 13, sourceColumn: 2,
            overlay: wire_overlay_from_cell_overlay_state(absent_overlay()),
        }], [undo.writes[0].entry])).toBeDefined();
        const held = viewer.durable().pendingEdits?.[0]?.cells ?? {};
        expect((await viewer.save([{ sheetIndex: 0, cells: held as never }])).success).toBe(true);
        expect(stored(viewer.file.bytes, 'C14')?.v ?? null).toBeNull();
        expect((await parse_xlsx(viewer.file.bytes)).data.sheets[0].rows[13][2]?.raw ?? null).toBeNull();
    });
});

describe('Undo and Redo after Save put back exactly what the cell stored, as the Save\'s receipt says', () => {
    const worksheet = { sheetIndex: 0, sheetName: 'Data' };

    /** The history modules, imported after the grid's own. */
    async function history() {
        return {
            ...await import('../webview/history-cell-state-model'),
            ...await import('../webview/history-replay-model'),
            ...await import('../webview/history-replay-wire-model'),
            ...await import('../webview/csv-save-lifecycle'),
            ...await import('../webview/own-save-transitions'),
        };
    }

    /**
     * Rebase `delta` over the latest Save, as the app does with its receipt,
     * then replay `direction` through the host and Save that, as the app
     * would: what the cell holds after.
     */
    async function replay_saved(
        viewer: Awaited<ReturnType<typeof open_xlsx>>,
        delta: import('../webview/history-cell-state-model').CellHistoryDelta,
        saved: { payload: unknown; receipt: ReturnType<typeof sheet_receipt> },
        direction: 'undo' | 'redo',
        column = 1,
    ) {
        const h = await history();
        // What the grid reads of the saved cell, as the app's replay does.
        const { cell_edit_base } = await import('../cell-edit-model');
        const source = await build_source_from_buffer(viewer.file.bytes, 'read.xlsx');
        const loaded = source.read_rows(0, 0, 1).rows[0][column];
        const base = loaded == null ? { text: '' } : cell_edit_base(loaded as never, 'markdown');
        const persisted = h.history_value(base.text, base.rich, base.formula);
        const [cell] = h.saved_history_cells(
            { ...worksheet, ...(saved.payload as object) } as never, worksheet, undefined, 'markdown', saved.receipt?.stored, saved.receipt,
        );
        const rebased = h.rebase_saved_cell_delta(delta, cell);
        if (rebased === undefined) throw new Error('The Save dropped the step.');
        const plan = h.plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: rebased }] } as never, direction, () => ({
            overlay: h.absent_overlay(), persisted, persistedHyperlink: null,
        }));
        if (plan.kind !== 'plan') throw new Error(JSON.stringify(plan));
        expect(await viewer.replay(`${direction}-${Math.random()}`, [{
            ordinal: 0, worksheet, sourceRow: 0, sourceColumn: column,
            overlay: h.wire_overlay_from_cell_overlay_state(h.absent_overlay()),
        }], [plan.writes[0].entry])).toBeDefined();
        const held = viewer.durable().pendingEdits?.[0]?.cells ?? {};
        const payload = { status: 'ready' as const, edits: Object.fromEntries(Object.entries(held).map(([key, entry]) => [key, (entry as { value: string }).value])), dirtyEdits: held };
        expect((await viewer.save([{ sheetIndex: 0, cells: held as never }])).success).toBe(true);
        await after_save(viewer);
        return { rebased, entry: plan.writes[0].entry, payload, receipt: sheet_receipt(viewer) };
    }

    it('puts back the exact number a paste replaced', async () => {
        const h = await history();
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>9007199254740993</v></c></row>', 2, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!),
            persistedValue: h.history_value_with_kind(h.history_value(String(loaded[0][1]!.raw)), 'n'),
            persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        await replay_saved(viewer, delta, saved, 'undo');
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'B1'));
    });

    it('puts back the exact number typed over, as before this Save', async () => {
        const h = await history();
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>9007199254740993</v></c></row>', 2, true,
        );
        await paste_cell([1, 0], '5', undefined, 'edit');
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!),
            persistedValue: h.history_value(String(loaded[0][1]!.raw)), persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        await replay_saved(viewer, delta, saved, 'undo');
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'B1'));
    });

    it('undoes a typed edit across a Save whose stored-cell receipt was left out, as the text it showed', async () => {
        const h = await history();
        const { viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>9007199254740993</v></c></row>', 2, true,
        );
        const shown = String(loaded[0][1]!.raw);
        await paste_cell([1, 0], '5', undefined, 'edit');
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!),
            persistedValue: h.history_value(shown), persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        // As past its bounds: no receipt of how the cell was stored.
        const undone = await replay_saved(viewer, delta, { ...saved, receipt: { ...saved.receipt!, stored: undefined } }, 'undo');
        expect(undone.entry).toMatchObject({ value: shown });
        expect(undone.entry?.storedValue).toBeUndefined();
        // Written as that text, as without receipts: the number it showed is
        // past Excel's 15 digits, so it stays text.
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(`<c t="inlineStr"><is><t xml:space="preserve">${shown}</t></is></c>`);
    });

    it('writes a copy pasted over what Undo puts back, not that stored cell, though both read the same', async () => {
        // A1 is a bold 1; B1 is a percent 1 (100%) the Save left, and Undo
        // puts back the plain 1 it replaced.
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="1"><v>1</v></c><c r="B1" s="2"><v>1</v></c></row>', 2, true,
        );
        await act(async () => {
            store.install({ session_id: SESSION }, { '0:1': {
                value: '1', base: '1', writeValue: true, formattingKnown: true,
                storedValue: { value: '1', cell: { v: '1' }, over: { s: 2, v: '1' } },
            } });
        });
        expect(store.get('0:1')?.storedValue).toBeDefined();
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        expect(store.get('0:1')?.clonedFrom).toMatchObject({ row: 0, col: 0 });
        expect(store.get('0:1')?.storedValue).toBeUndefined();
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('puts back a cell with no `<c>` a paste filled as no value, without the pasted style', async () => {
        const h = await history();
        const { viewer, store, loaded } = await open_body('<row r="1"><c r="A1" s="2"><v>0.5</v></c></row>', 2, true);
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!), persistedValue: h.history_value(''), persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        expect(stored(viewer.file.bytes, 'B1')).toMatchObject({ s: '2', v: '0.5' });
        // The receipt names the style the empty cell showed: the default.
        expect(saved.receipt?.stored?.get('0:1')?.before).toEqual({});
        await replay_saved(viewer, delta, saved, 'undo');
        expect(cell_body(viewer.file.bytes, 'B1')).toBe('<c/>');
    });

    it('refuses Undo of a saved paste when the Save\'s receipt of how the cell was stored was left out', async () => {
        const h = await history();
        const { viewer, store, loaded } = await open_body('<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>7</v></c></row>', 2, true);
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!), persistedValue: h.history_value('7'), persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        // Its text alone would put back 7 in the pasted percent style.
        await expect(replay_saved(viewer, delta, { ...saved, receipt: { ...saved.receipt!, stored: undefined } }, 'undo'))
            .rejects.toThrow(/"kind":"refused","reason":"conflict"/);
    });

    it('saves an entry naming both a current copy and a stored cell as the copy, with no restore conflict', async () => {
        // A1 is a bold 1; B1 a plain 7. The entry's restore expects a B1 the
        // file no longer holds, which would be a conflict were it written.
        const { bytes, viewer } = await open_body('<row r="1"><c r="A1" s="1"><v>1</v></c><c r="B1"><v>7</v></c></row>');
        const cloned = {
            row: 0, col: 0, order: 1, revision: content_digest(bytes), format: { bold: true }, content: { row: 0, col: 0 },
        };
        const entry = {
            value: '1', base: '7', formattingKnown: true, valueEditOrder: 1, clonedFrom: cloned,
            storedValue: { value: '1', cell: { v: '1' }, over: { s: 3, v: '9' } },
        };
        const saved = await viewer.save([{ sheetIndex: 0, cells: { '0:1': entry } as never }]);
        expect(saved).toMatchObject({ success: true });
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('puts back a pasted copy typed over as the clone it was, exact value and all', async () => {
        const h = await history();
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1"><v>9007199254740993</v></c><c r="B1"><v>1</v></c></row>',
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0));
        const first = h.overlay_state_from_dirty_entry(store.get('0:1')!);
        await paste_cell([1, 0], '7', undefined, 'edit');
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: first,
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!),
            persistedValue: h.history_value('1'), persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        await replay_saved(viewer, delta, saved, 'undo');
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('keeps, and undoes, a paste that changed only how the cell stores the same text', async () => {
        const h = await history();
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" t="inlineStr"><is><t>42</t></is></c><c r="B1"><v>42</v></c></row>',
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0));
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!),
            persistedValue: h.history_value('42'), persistedHyperlink: null,
        })!;
        expect(delta).toBeDefined();
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        expect(stored(viewer.file.bytes, 'B1')?.t).toBe('inlineStr');
        await replay_saved(viewer, delta, saved, 'undo');
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'B1'));
    });

    it('puts back the style index the cell had, as the workbook defines it when Undo is saved', async () => {
        const h = await history();
        const { ZipPackage } = await import('../zip-package');
        const { viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1" s="1"><v>1</v></c></row>', 2, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!),
            persistedValue: h.history_value('1', { runs: [{ text: '1', style: { bold: true } }] }),
            persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        const [cell] = h.saved_history_cells({ ...worksheet, ...saved.payload } as never, worksheet, undefined, 'markdown', saved.receipt?.stored, saved.receipt);
        const undo = h.plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: h.rebase_saved_cell_delta(delta, cell)! }] } as never,
            'undo', () => ({ overlay: h.absent_overlay(), persisted: h.history_value('0.5'), persistedHyperlink: null }));
        if (undo.kind !== 'plan') throw new Error(JSON.stringify(undo));
        expect(undo.writes[0].entry?.storedValue?.cell).toMatchObject({ v: '1', s: 1 });
        expect(await viewer.replay('undo-style', [{
            ordinal: 0, worksheet, sourceRow: 0, sourceColumn: 1,
            overlay: h.wire_overlay_from_cell_overlay_state(h.absent_overlay()),
        }], [undo.writes[0].entry])).toBeDefined();
        // Another program redefines style 1.
        const zip = ZipPackage.open(viewer.file.bytes);
        expect(zip.replace('xl/styles.xml', Buffer.from(part_text(viewer.file.bytes, 'xl/styles.xml')!
            .replace('<b/><sz', '<i/><sz')))).toBe(true);
        await viewer.change(zip.write());
        await viewer.acknowledge();
        const held = viewer.durable().pendingEdits?.[0]?.cells ?? {};
        expect(held['0:1']).toMatchObject({ storedValue: { cell: { v: '1', s: 1 } } });
        expect((await viewer.save([{ sheetIndex: 0, cells: held as never }])).success).toBe(true);
        // The stored cell itself, its style index as recorded.
        expect(stored(viewer.file.bytes, 'B1')).toMatchObject({ v: '1', s: '1' });
    });

    it('shows the formatting the cell had after two Undos of two saved pastes', async () => {
        const h = await history();
        const { viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>1</v></c><c r="C1" s="1"><v>42</v></c></row>', 3, true,
        );
        const persistedValue = h.history_value('1');
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const first = h.overlay_state_from_dirty_entry(store.get('0:1')!);
        await paste_copy([2, 0], [1, 0], copy_text(loaded, 0, 2, true));
        const second = h.overlay_state_from_dirty_entry(store.get('0:1')!);
        const deltas = [[h.absent_overlay(), first], [first, second]].map(([before, after]) => h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before, after, persistedValue, persistedHyperlink: null,
        })!);
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        const [cell] = h.saved_history_cells({ ...worksheet, ...saved.payload } as never, worksheet, undefined, 'markdown', saved.receipt?.stored, saved.receipt);
        const [one, two] = deltas.map((delta) => h.rebase_saved_cell_delta(delta, cell)!);
        const read = (overlay: ReturnType<typeof h.absent_overlay> | typeof first) => () => ({
            overlay, persisted: h.history_value('42', { runs: [{ text: '42', style: { bold: true } }] }), persistedHyperlink: null,
        });
        const undo_two = h.plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: two }] } as never, 'undo', read(h.absent_overlay()));
        if (undo_two.kind !== 'plan') throw new Error(JSON.stringify(undo_two));
        const undo_one = h.plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: one }] } as never, 'undo',
            read(h.overlay_state_from_dirty_entry(undo_two.writes[0].entry!)));
        if (undo_one.kind !== 'plan') throw new Error(JSON.stringify(undo_one));
        await act(async () => { store.install({ session_id: SESSION }, { '0:1': undo_one.writes[0].entry! }); });
        expect(store.get('0:1')?.storedValue?.cell).toMatchObject({ v: '1' });
        expect(painted(1, 0)).toBe('1');
    });

    it('keeps Redo of a paste a clone across a Save of another cell', async () => {
        const h = await history();
        const { rebase_saved_cell_history } = await import('../webview/history-stack-model');
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>1</v></c><c r="C1"><v>2</v></c></row>', 3, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!), persistedValue: h.history_value('1'), persistedHyperlink: null,
        })!;
        // Undo, then a Save of another cell.
        await act(async () => { store.install({ session_id: SESSION }, {}); });
        await paste_cell([2, 0], '3', undefined, 'edit');
        const { transition } = await save_recorded(viewer, store, h.create_own_save_transitions());
        expect(transition).toBeDefined();
        const state = rebase_saved_cell_history({
            undoStack: [], redoStack: [{ id: 1, moves: 0, epoch: 0, action: { label: 'Paste', changes: [{ kind: 'cell', delta }] } }],
        } as never, [], undefined, { ...transition!, pending: new Map([[0, new Set<string>()]]) }) as unknown as {
            redoStack: { action: { changes: { delta: typeof delta }[] } }[];
        };
        const restamped = state.redoStack[0].action.changes[0].delta;
        const redo = h.plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: restamped }] } as never, 'redo', () => ({
            overlay: h.absent_overlay(), persisted: h.history_value('1'), persistedHyperlink: null,
        }));
        if (redo.kind !== 'plan') throw new Error(JSON.stringify(redo));
        expect(redo.writes[0].entry?.clonedFrom?.revision).toBe(delivered_digest(viewer));
        await act(async () => { store.install({ session_id: SESSION }, { '0:1': redo.writes[0].entry! }); });
        expect(painted(1, 0)).toBe('50%');
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });

    it('leaves the paste of a cell still pending after a Save of other cells as its entry is, so Undo holds', async () => {
        const h = await history();
        const { rebase_saved_cell_history } = await import('../webview/history-stack-model');
        const { viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>1</v></c><c r="C1"><v>2</v></c></row>', 3, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const entry = store.get('0:1')!;
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(entry), persistedValue: h.history_value('1'), persistedHyperlink: null,
        })!;
        // The Save writes C1 alone; B1's paste is still pending after it.
        await act(async () => { store.install({ session_id: SESSION }, {}); });
        await paste_cell([2, 0], '3', undefined, 'edit');
        const { transition } = await save_recorded(viewer, store, h.create_own_save_transitions());
        const state = rebase_saved_cell_history({
            undoStack: [{ id: 1, moves: 0, epoch: 0, action: { label: 'Paste', changes: [{ kind: 'cell', delta }] } }], redoStack: [],
        } as never, [], undefined, { ...transition!, pending: new Map([[0, new Set(['0:1'])]]) }) as unknown as {
            undoStack: { action: { changes: { delta: typeof delta }[] } }[];
        };
        const kept = state.undoStack[0].action.changes[0].delta;
        expect(kept).toBe(delta);
        const undo = h.plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: kept }] } as never, 'undo', () => ({
            overlay: h.overlay_state_from_dirty_entry(entry), persisted: h.history_value('1'), persistedHyperlink: null,
        }));
        expect(undo.kind).toBe('plan');
    });

    // A1 as each type, pasted over B1 (style 3) and saved; then Undo, saved;
    // then Redo, saved: the pasted cell again, as the Save first wrote it.
    const PASTED: [string, string, string][] = [
        ['a bold string that reads as a number', '<c r="A1" s="1" t="inlineStr"><is><t>1e3</t></is></c>', '1e3'],
        ['sixteen digits', '<c r="A1" s="1"><v>1234567890123456</v></c>', '1234567890123456'],
        ['an error', '<c r="A1" s="1" t="e"><v>#DIV/0!</v></c>', '#DIV/0!'],
        ['a percent', '<c r="A1" s="2"><v>0.5</v></c>', '0.5'],
    ];
    it.each(PASTED)('puts back a pasted copy of %s with Redo after its Undo was saved', async (_name, a1, text) => {
        const h = await history();
        const { viewer, store, loaded } = await open_body(`<row r="1">${a1}<c r="B1" s="3"><v>7</v></c></row>`, 2, true);
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const entry = store.get('0:1')!;
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(entry), persistedValue: h.history_value('7'), persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        const pasted = stored(viewer.file.bytes, 'B1');
        const undone = await replay_saved(viewer, delta, saved, 'undo');
        expect(stored(viewer.file.bytes, 'B1')).toEqual({ t: 'n', s: '3', v: '7' });
        await replay_saved(viewer, undone.rebased, undone, 'redo');
        expect(stored(viewer.file.bytes, 'B1')).toEqual(pasted);
        expect((await parse_xlsx(viewer.file.bytes)).data.sheets[0].rows[0][1]?.formatted)
            .toBe((await parse_xlsx(viewer.file.bytes)).data.sheets[0].rows[0][0]?.formatted);
        void text;
    });

    /** Rebase `delta` over the latest Save and plan `direction`, as the app does. */
    async function plan_saved(
        viewer: Awaited<ReturnType<typeof open_xlsx>>,
        delta: import('../webview/history-cell-state-model').CellHistoryDelta,
        saved: { payload: unknown; receipt: ReturnType<typeof sheet_receipt> },
        direction: 'undo' | 'redo',
    ) {
        const h = await history();
        const [cell] = h.saved_history_cells(
            { ...worksheet, ...(saved.payload as object) } as never, worksheet, undefined, 'markdown', saved.receipt?.stored, saved.receipt,
        );
        return h.plan_history_replay({ label: 'Paste', changes: [{ kind: 'cell', delta: h.rebase_saved_cell_delta(delta, cell)! }] } as never,
            direction, () => ({ overlay: h.absent_overlay(), persisted: h.history_value(''), persistedHyperlink: null }));
    }

    it('puts back a pasted copy of rich text with Redo once its Undo was saved, runs and all', async () => {
        const h = await history();
        const { viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" t="inlineStr"><is><r><rPr><b/><color rgb="FFFF0000"/></rPr><t>Red</t></r><r><rPr><vertAlign val="superscript"/></rPr><t> Blue</t></r></is></c>'
            + '<c r="B1" s="3"><v>7</v></c></row>', 2, true,
        );
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!), persistedValue: h.history_value('7'), persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        expect(cell_body(viewer.file.bytes, 'B1')).toContain('<vertAlign val="superscript"/>');
        const pasted = cell_body(viewer.file.bytes, 'B1');
        const undone = await replay_saved(viewer, delta, saved, 'undo');
        expect(stored(viewer.file.bytes, 'B1')).toEqual({ t: 'n', s: '3', v: '7' });
        expect(await plan_saved(viewer, undone.rebased, undone, 'redo')).toMatchObject({ kind: 'plan' });
        await replay_saved(viewer, undone.rebased, undone, 'redo');
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(pasted);
    });

    it('puts back a plain shared string a paste replaced, and a rich one, as the strings they were', async () => {
        const h = await history();
        const { ZipPackage } = await import('../zip-package');
        const fixture = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1" s="2"><v>0.5</v></c>'
            + '<c r="B1" s="3" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row></sheetData>' }], sharedStrings: ['1e3', 'rich'] });
        const zip = ZipPackage.open(fixture);
        zip.replace('xl/sharedStrings.xml', Buffer.from(part_text(fixture, 'xl/sharedStrings.xml')!
            .replace('<si><t>rich</t></si>', '<si><r><rPr><b/></rPr><t>ri</t></r><r><t>ch</t></r></si>')));
        const bytes = zip.write();
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const loaded = (await build_source_from_buffer(bytes, 'shared.xlsx')).read_rows(0, 0, 1).rows;
        const store = create_edit_session_store({ session_id: SESSION });
        await render_grid(loaded, 3, { edit_session: store }, true, delivered_digest(viewer));
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        await paste_copy([0, 0], [2, 0], copy_text(loaded, 0, 0, true));
        const deltas = [1, 2].map((col) => h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: col, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get(`0:${col}`)!),
            persistedValue: col === 1 ? h.history_value('1e3') : h.history_value('rich', { runs: [
                { text: 'ri', style: { bold: true } }, { text: 'ch' },
            ] }),
            persistedHyperlink: null,
        })!);
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        const [one, two] = h.saved_history_cells({ ...worksheet, ...saved.payload } as never, worksheet, undefined, 'markdown', saved.receipt?.stored, saved.receipt);
        const plan = (delta: typeof deltas[number], cell: typeof one) => h.plan_history_replay(
            { label: 'Paste', changes: [{ kind: 'cell', delta: h.rebase_saved_cell_delta(delta, cell)! }] } as never,
            'undo', () => ({ overlay: h.absent_overlay(), persisted: h.history_value('50%'), persistedHyperlink: null }));
        expect(plan(deltas[0], one)).toMatchObject({ kind: 'plan' });
        expect(plan(deltas[1], two)).toMatchObject({ kind: 'plan' });
        await replay_saved(viewer, deltas[0], saved, 'undo');
        // The shared string it was, in its style, while the table still holds it there.
        expect(stored(viewer.file.bytes, 'B1')).toMatchObject({ t: 's', s: '3' });
        expect((await parse_xlsx(viewer.file.bytes)).data.sheets[0].rows[0][1]?.raw).toBe('1e3');
    });

    // B1 as each type, a copy of the percent A1 pasted over it and saved,
    // then Undo saved: B1 as it was stored.
    const REPLACED: [string, string, string, 't' | 'n' | 'e'][] = [
        ['a string that reads as a number', '<c r="B1" s="3" t="inlineStr"><is><t>1e3</t></is></c>', '1e3', 't'],
        ['sixteen digits', '<c r="B1" s="3"><v>1234567890123456</v></c>', '1234567890123456', 'n'],
        ['an error', '<c r="B1" s="3" t="e"><v>#DIV/0!</v></c>', '#DIV/0!', 'e'],
    ];
    it.each(REPLACED)('puts back %s a paste replaced, after its Save', async (_name, b1, text, kind) => {
        const h = await history();
        const { bytes, viewer, store, loaded } = await open_body(`<row r="1"><c r="A1" s="2"><v>0.5</v></c>${b1}</row>`, 2, true);
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0, true));
        const delta = h.build_cell_history_delta({
            worksheet, sourceRow: 0, sourceColumn: 1, before: h.absent_overlay(),
            after: h.overlay_state_from_dirty_entry(store.get('0:1')!),
            persistedValue: h.history_value_with_kind(h.history_value(text), kind), persistedHyperlink: null,
        })!;
        const saved = await save_recorded(viewer, store, h.create_own_save_transitions());
        await replay_saved(viewer, delta, saved, 'undo');
        expect(stored(viewer.file.bytes, 'B1')).toEqual(stored(bytes, 'B1'));
        expect((await parse_xlsx(viewer.file.bytes)).data.sheets[0].rows[0][1]?.raw)
            .toEqual((await parse_xlsx(bytes)).data.sheets[0].rows[0][1]?.raw);
    });
});

describe('a copy through the app\'s own Save clones only when that Save left its cells as they were', () => {
    it('pastes a copy of a formula a cut\'s Save rewrote as its clipboard text, and says so', async () => {
        const { create_own_save_transitions } = await import('../webview/own-save-transitions');
        const { viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1"><v>10</v></c><c r="B1" s="1"><f>A1+1</f><v>11</v></c><c r="C1"><v>7</v></c><c r="D1"><v>9</v></c></row>', 4, true,
        );
        const copied = clipboard_data(1, 0);
        expect(copy_text(loaded, 0, 1, true)).toBe('11');
        await cut_cell([0, 0], [2, 0], '10');
        const { transition } = await save_recorded(viewer, store, create_own_save_transitions());
        // The cut rewrote B1's formula, which the Save does not list.
        expect(transition).toBeUndefined();
        expect(cell_body(viewer.file.bytes, 'B1')).toContain('<f>C1+1</f>');
        await paste_copy([1, 0], [3, 0], '=C1+1', copied, '11');
        expect(store.get('0:3')?.clonedFrom).toBeUndefined();
        await vi.waitFor(() => expect(grid_mock.posted)
            .toContainEqual({ type: 'showWarning', message: expect.stringContaining('pasted as text') }));
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'D1')).toMatchObject({ t: 'n', v: '11' });
        expect(cell_body(viewer.file.bytes, 'D1')).not.toContain('<f>');
    });

    it('lists the cells a Save wrote as the ones it may have changed', async () => {
        const { viewer, store } = await open_body('<row r="1"><c r="A1" s="1"><v>42</v></c><c r="B1"><v>7</v></c></row>');
        await paste_cell([1, 0], '8', undefined, 'edit');
        await act(async () => store.install({ session_id: SESSION }, {
            ...Object.fromEntries(store.snapshot()),
            '0:0': { value: '42', base: '42', link: { kind: 'external', target: 'https://example.com' }, baseLink: null },
        }));
        await save_store(viewer, store);
        // The link alone leaves A1's `<c>` as it was.
        expect(sheet_receipt(viewer)?.sheet).toMatchObject({ exact: true, changed: [{ row: 0, col: 1 }] });
    });

    it('keeps a copy a clone through the app\'s own Save of a link alone on the copied cell', async () => {
        const { create_own_save_transitions } = await import('../webview/own-save-transitions');
        const { bytes, viewer, store, loaded } = await open_body(
            '<row r="1"><c r="A1" s="1"><v>42</v></c><c r="B1"><v>7</v></c></row>',
        );
        const copied = clipboard_data(0, 0);
        await act(async () => store.install({ session_id: SESSION }, {
            '0:0': { value: '42', base: '42', link: { kind: 'external', target: 'https://example.com' }, baseLink: null },
        }));
        await save_recorded(viewer, store, create_own_save_transitions());
        expect(cell_body(viewer.file.bytes, 'A1')).toBe(cell_body(bytes, 'A1'));
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0), copied);
        expect(store.get('0:1')?.clonedFrom).toBeDefined();
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'B1')).toBe(cell_body(bytes, 'A1'));
    });
});

describe('a Save copies at most 128 MB of pasted cells as stored, and the rest as their values', () => {
    it.each(['in this thread', 'through a writer port'])('saves entries that would copy one large cell over and over, the cells past it as values, and says how many, %s', async (where) => {
        const { MAX_CARRIED_CELL_BYTES } = await import('../xlsx-package');
        const text = 'x'.repeat(32_000);
        const rows = 4_300;
        const bytes = build_fixture_xlsx({ sheets: [{ name: 'Data', body: `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${text}</t></is></c></row>`
            + `${Array.from({ length: rows }, (_, i) => `<row r="${i + 2}"><c r="A${i + 2}"><v>${i}</v></c></row>`).join('')}</sheetData>` }] });
        const viewer = await open_xlsx(bytes, {
            state: { excelFirstRowHeaders: { Data: 'off' } },
            ...(where === 'in this thread' ? {} : {
                host: { ...fake_viewer_host, xlsxWorkbookWriter: { async write(job) { return run_xlsx_workbook_write_job(structuredClone(job)); } } },
            }),
        });
        const revision = content_digest(bytes);
        const cells: Record<string, unknown> = {};
        for (let i = 0; i < rows; i += 1) {
            cells[`${i + 1}:1`] = {
                value: '', base: '', formattingKnown: true, valueEditOrder: 1,
                clonedFrom: { row: 0, col: 0, order: 1, revision, format: {}, content: { row: 0, col: 0 } },
            };
        }
        // What each clone would copy: A1's `<is>` and its `t`.
        const a1 = cell_xml(bytes, 'A1')!;
        const each = /^<c[^>]*>([\s\S]*)<\/c>$/.exec(a1)![1].length + ' t="inlineStr"'.length;
        const carried = Math.floor(MAX_CARRIED_CELL_BYTES / each);
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');
        const result = await viewer.save([{ sheetIndex: 0, cells: cells as never }]);
        expect(result.success).toBe(true);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining(
            `${(rows - carried).toLocaleString()} pasted cells were saved as their values`,
        ));
        // The first clones copy A1; the last is its value, nothing.
        expect(cell_body(viewer.file.bytes, 'B2')).toBe(cell_body(bytes, 'A1'));
        expect(cell_body(viewer.file.bytes, `B${rows + 1}`) ?? '').not.toContain('<is>');
    }, 60_000);

    // Copies of A1 and a filler A2 fill what is left of the budget to one
    // byte short, so the second copies of each cell below are past it: written as that cell's value,
    // which must stay the kind it was, in the copied style.
    it('saves a copy past the budget as the value it copied, of its kind, in its style', async () => {
        const { MAX_CARRIED_CELL_BYTES } = await import('../xlsx-package');
        const padded = (value: string): string => `${value}${' '.repeat(70)}`;
        // Each source's attributes past `s`, then `>` and its inner XML; the
        // text the grid shows; and the cell its copy past the budget must be.
        const kinds = [
            ['><v>0.3333333333333333</v>', 3, '0.3333333333333333', '><v>0.3333333333333333</v>'],
            [' t="b"><v>1</v>', 1, 'TRUE', ' t="b"><v>1</v>'],
            [' t="b"><v>' + padded('1') + '</v>', 1, 'TRUE', ' t="b"><v>1</v>'],
            [' t="e"><v>#DIV/0!</v>', 2, '#DIV/0!', ' t="e"><v>#DIV/0!</v>'],
            ['><v>44927</v>', 4, '2023-01-01', '><v>44927</v>'],
            [' t="d"><v>2023-01-01T00:00:00Z</v>', 4, '2023-01-01', ' t="d"><v>2023-01-01T00:00:00Z</v>'],
            [' t="inlineStr"><is><t>1e3</t></is>', 1, '1e3', ' t="inlineStr"><is><t xml:space="preserve">1e3</t></is>'],
            [' t="inlineStr"><is><t>007</t></is>', 3, '007', ' t="inlineStr"><is><t xml:space="preserve">007</t></is>'],
            [' t="inlineStr"><is><t>2023-01-01</t></is>', 4, '2023-01-01',
                ' t="inlineStr"><is><t xml:space="preserve">2023-01-01</t></is>'],
        ] as const;
        // What the B copies take first: each source's attributes and inner XML.
        const left = MAX_CARRIED_CELL_BYTES - 1 - kinds.reduce((sum, [xml]) => sum + xml.length - 1, 0);
        const overhead = '<is><t></t></is>'.length + ' t="inlineStr"'.length;
        const each = 32_000 + overhead;
        let copies = Math.floor(left / each);
        if (left - copies * each < overhead + 1) copies -= 1;
        const filler = left - copies * each - overhead;
        const rows = copies + 1 + kinds.length;
        const source = (row: number): string => row === 1
            ? `<c r="A1" t="inlineStr"><is><t>${'x'.repeat(32_000)}</t></is></c>`
            : row === 2
                ? `<c r="A2" t="inlineStr"><is><t>${'x'.repeat(filler)}</t></is></c>`
                : row - 3 < kinds.length ? `<c r="A${row}" s="${kinds[row - 3][1]}"${kinds[row - 3][0]}</c>` : '';
        const bytes = build_fixture_xlsx({
            numberFormats: ['yyyy-mm-dd'],
            sheets: [{ name: 'Data', body: `<sheetData>${Array.from({ length: rows }, (_, i) =>
                `<row r="${i + 1}">${source(i + 1)}<c r="D${i + 1}"><v>0</v></c></row>`).join('')}</sheetData>` }],
        });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const revision = content_digest(bytes);
        const cells: Record<string, unknown> = {};
        const copy = (row: number, col: number, from: number, value: string): void => {
            cells[`${row}:${col}`] = {
                value, base: '', formattingKnown: true, valueEditOrder: 1,
                clonedFrom: { row: from, col: 0, order: 1, revision, format: {}, content: { row: from, col: 0 } },
            };
        };
        // Each kind once within the budget (B), then the copies that fill it,
        // and each kind once past it (C). A Save copies in this order.
        kinds.forEach(([, , shown], index) => copy(index + 2, 1, index + 2, shown));
        for (let i = 0; i < copies; i += 1) copy(i, 2, 0, '');
        copy(copies, 2, 1, '');
        kinds.forEach(([, , shown], index) => copy(copies + 1 + index, 2, index + 2, shown));
        const warning = vi.spyOn(vscode_mock.window, 'showWarningMessage');

        const result = await viewer.save([{ sheetIndex: 0, cells: cells as never }]);

        expect(result.success).toBe(true);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining(
            `${kinds.length.toLocaleString()} pasted cells were saved as their values`,
        ));
        kinds.forEach(([stored_xml, style, , written], index) => {
            expect(cell_body(viewer.file.bytes, `B${index + 3}`)).toBe(`<c s="${style}"${stored_xml}</c>`);
            expect(cell_body(viewer.file.bytes, `C${copies + 2 + index}`)).toBe(`<c s="${style}"${written}</c>`);
        });
    }, 120_000);
});

describe('copies around the app\'s own Save, on their origin, and of formatted blanks', () => {
    it('pastes a same-text copy from before a Save that wrote its cell as text, and says so', async () => {
        const { create_own_save_transitions } = await import('../webview/own-save-transitions');
        const { viewer, store, loaded } = await open_body('<row r="1"><c r="A1" s="1"><v>42</v></c><c r="B1"><v>42</v></c></row>');
        const copied = clipboard_data(0, 0);
        await paste_cell([0, 0], '7', undefined, 'edit');
        await save_recorded(viewer, store, create_own_save_transitions());
        await paste_copy([0, 0], [1, 0], copy_text(loaded, 0, 0), copied);
        expect(store.get('0:1')).toBeUndefined();
        await vi.waitFor(() => expect(grid_mock.posted)
            .toContainEqual({ type: 'showWarning', message: expect.stringContaining('pasted as text') }));
    });

    it('puts back the copied style when a copy is pasted back on its origin after an equal-value paste', async () => {
        const { bytes, viewer, store, loaded } = await open_body('<row r="1"><c r="A1" s="1"><v>42</v></c><c r="B1"><v>42</v></c></row>');
        const bold = clipboard_data(0, 0);
        await paste_copy([1, 0], [0, 0], copy_text(loaded, 0, 1));
        expect(store.get('0:0')?.clonedFrom).toMatchObject({ row: 0, col: 1 });
        await paste_copy([0, 0], [0, 0], copy_text(loaded, 0, 0), bold);
        await save_store(viewer, store);
        expect(cell_body(viewer.file.bytes, 'A1')).toBe(cell_body(bytes, 'A1'));
    });

    it('brings a formatted blank\'s column style with a copy of it', async () => {
        const bytes = build_fixture_xlsx({ sheets: [{ name: 'Data', body:
            '<cols><col min="1" max="1" width="8" style="1"/></cols>'
            + '<sheetData><row r="1"><c r="B1"><v>9</v></c></row></sheetData>',
        }] });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const source = await build_source_from_buffer(bytes, 'body.xlsx');
        const loaded = source.read_rows(0, 0, 1).rows;
        const store = create_edit_session_store({ session_id: SESSION });
        await render_grid(loaded, 2, { edit_session: store }, true, delivered_digest(viewer));
        await paste_copy([0, 0], [1, 0], '');
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'B1')).toMatchObject({ s: '1', v: null });
    });
});
