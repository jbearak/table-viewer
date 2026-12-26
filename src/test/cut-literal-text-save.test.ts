// @vitest-environment jsdom

// A cut of a cell holding literal text, from the grid to the saved file.
//
// GridShell turns the cut into edit-store entries the way the data editor
// hands it one (source cleared, destination written with `movedFrom` and the
// copy's literal mark read off the source cell). The entries the stores then
// hold are posted, as Save posts them, to the real host controller, which
// writes the file. Each text has to stay the text it was: no Markdown runs in
// the grid, no `<f>` in the workbook, the exact field in the CSV.

import { content_digest } from '../content-digest';
import { row_of_cells } from '../webview/loaded-row';
import type { GridCell } from '../webview/glide-data-grid';
import { readFileSync } from 'node:fs';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RowWindow } from '../data-source/interface';
import { build_source_from_buffer } from '../data-source/from-buffer';
import { create_edit_session_store, type EditSessionStore } from '../webview/edit-session-store';
import { create_pending_row_store, type PendingRowStore } from '../webview/pending-row-store';
import { collect_save_payload } from '../webview/csv-save-model';
import { CopiedCellVersions, type CopiedVersions } from '../webview/copied-cell-versions';
import { copied_cell_text } from '../webview/grid-copy-model';
import { parse_xlsx } from '../parse-xlsx';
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
};

const grid_mock = vi.hoisted(() => ({
    props: null as null | {
        captureCopyVersions?: (request: {
            rows: { start: number; end: number }[]; columns: number[];
        }) => Promise<CopiedVersions> | undefined;
        onCellsEdited?: (items: readonly unknown[], source: string) => boolean | 'refused' | void;
        getCellContent?: (cell: [number, number]) => {
            data?: string;
            copyNumber?: string;
            clipboardData?: unknown;
        };
    },
    // The source rows as the file's own reader gives them.
    rows: [] as unknown[][],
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
                const cells = row === undefined ? undefined : grid_mock.rows[row];
                return cells && row_of_cells(cells as never);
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
                .map((cells, row) => ({ cells: row_of_cells(cells as never), source_row: row })),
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

afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    container?.remove();
    container = null;
    grid_mock.props = null;
    grid_mock.rows = [];
    vi.unstubAllGlobals();
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
    simulate_process_restart_for_tests();
});

const SESSION = 'session-1';

/** Render GridShell over `rows`, editable, with Markdown edit syntax. */
async function render_grid(
    rows: RowWindow['rows'],
    column_count: number,
    stores: {
        edit_session: EditSessionStore; pending_row_store?: PendingRowStore;
        copied_versions?: CopiedCellVersions; source_generation?: number; xlsx_digest?: string;
    },
    show_formatting = false,
) {
    grid_mock.rows = rows.map((cells) => [...cells]);
    vi.resetModules();
    vi.stubGlobal('acquireVsCodeApi', () => ({
        postMessage: vi.fn(),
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
            copyRawNumbers: true,
        },
        sheet_index: 0,
        generation: 1,
        source_generation: 1,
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
}

function clipboard_data(col: number, display_row: number): ClipboardData {
    const content = grid_mock.props!.getCellContent!([col, display_row]);
    return content.clipboardData as ClipboardData;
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

/** Open `path`, show its first `rows` rows, and hand back the viewer and store. */
async function open_moves(path: string, rows: number, show_formatting = false) {
    const bytes = new Uint8Array(readFileSync(path));
    const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
    const source = await build_source_from_buffer(bytes, 'moves.xlsx');
    const loaded = source.read_rows(0, 0, rows).rows;
    const store = create_edit_session_store({ session_id: SESSION });
    const copied_versions = new CopiedCellVersions((request) => {
        void viewer.capture(request).then((message) => copied_versions.receive(message));
    });
    await render_grid(loaded, 3, {
        edit_session: store, copied_versions, source_generation: viewer.generation(),
    }, show_formatting);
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

it('keeps an ordinary edit tied to the original stored kind across a foreign refresh', async () => {
    const book = (typed: boolean) => build_fixture_xlsx({ sheets: [{
        name: 'Data',
        body: '<sheetData><row r="1">' + (typed
            ? '<c r="A1" t="inlineStr"><is><t>42</t></is></c>'
            : '<c r="A1"><v>42</v></c>') + '</row></sheetData>',
    }] });
    const raw = book(false);
    const source = await build_source_from_buffer(raw, 'ordinary.xlsx');
    const viewer = await open_xlsx(raw, { state: { excelFirstRowHeaders: { Data: 'off' } } });
    const store = create_edit_session_store({ session_id: SESSION });
    try {
        await render_grid(source.read_rows(0, 0, 1).rows, 1, { edit_session: store });
        await paste_cell([0, 0], '71', undefined, 'edit');
        const payload = collect_save_payload(store.snapshot());
        expect(payload.status).toBe('ready');
        if (payload.status !== 'ready') return;
        await viewer.change(book(true));
        await viewer.renew_session();
        const result = await viewer.save([{ sheetIndex: 0, cells: payload.dirtyEdits as never }]);
        expect(result).toMatchObject({ success: false, rejection: {
            reason: 'baseMismatch', observedBases: { '0:0': { value: '42', kind: 't' } },
        } });
        expect(stored(viewer.file.bytes, 'A1')?.t).toBe('inlineStr');
    } finally {
        viewer.dispose();
        source.close();
    }
});

it('binds a first edit to its gesture, before a refresh that reuses the same style index', async () => {
    const book = (code: string) => build_fixture_xlsx({
        sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1" s="4"><v>42</v></c></row></sheetData>' }],
        numberFormats: [code],
    });
    const raw = book('0.0');
    const next = book('0.00');
    const source = await build_source_from_buffer(raw, 'ordinary.xlsx');
    const viewer = await open_xlsx(raw, { state: { excelFirstRowHeaders: { Data: 'off' } } });
    const store = create_edit_session_store({ session_id: SESSION });
    try {
        await render_grid(source.read_rows(0, 0, 1).rows, 1, {
            edit_session: store, xlsx_digest: content_digest(raw),
        });
        await paste_cell([0, 0], '71', undefined, 'edit');
        await paste_cell([0, 0], '72', undefined, 'edit');
        const edited = store.get('0:0')!;
        expect(edited.baseDigest).toBe(content_digest(raw));
        // The host has not seen either publication when the new file lands.
        await viewer.change(next);
        await viewer.renew_session();
        const cells = { '0:0': edited };
        const result = await viewer.save([{ sheetIndex: 0, cells }]);
        expect(result).toMatchObject({ success: false, rejection: {
            reason: 'baseMismatch', observedBases: { '0:0': { value: '42', kind: 'n' } },
        } });
        expect(viewer.file.writes).toHaveLength(0);
        await act(async () => {
            store.observe_file_bases(SESSION, new Map([['0:0', { value: '42', kind: 'n' }]]),
                { read_by_host: true, digest: content_digest(next) });
        });
        expect(store.get('0:0')).toMatchObject({ fileKindUnknown: true, baseDigest: content_digest(raw) });
        await act(async () => { store.acknowledge_reported_kinds(SESSION); });
        expect(store.get('0:0')!.baseDigest).toBe(content_digest(next));
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'A1')).toEqual({ t: 'n', s: '4', v: '72' });
    } finally {
        viewer.dispose();
        source.close();
    }
});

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

async function paste_version(versions: CopiedVersions, row: number, to_row = row) {
    const copy = clipboard_data(1, row);
    const destination = clipboard_data(2, to_row);
    const version = versions.get(row + ':1');
    const number = grid_mock.props!.getCellContent!([1, row]).copyNumber;
    expect(version).toBeDefined();
    await act(async () => {
        expect(grid_mock.props!.onCellsEdited!([{
            location: destination.gridLocation,
            value: { kind: 'text', data: version!.parsed.text },
            copiedFrom: {
                cell: { sourceColumn: 1, rowIdentity: copy.rowIdentity },
                literal: copy.literal, version,
                ...(number !== undefined ? { copiedNumber: true } : {}),
            },
            targetRowIdentity: destination.rowIdentity,
            targetSourceColumn: destination.location[0],
        }], 'paste')).not.toBe('refused');
    });
}

describe('version-backed in-app copies', () => {
    it.each([
        ['row', '1.2345'], ['column', '1.2345'],
        ['row', '0.3333333333333333'], ['column', '0.3333333333333333'],
    ] as const)('pastes into a pending %s and reports how it kept %s', async (axis, value) => {
        const bytes = build_fixture_xlsx({ numberFormats: ['0.00'], sheets: [{ name: 'Data', body:
            '<sheetData><row r="1"><c r="A1" s="4"><v>1.2345</v></c><c r="B1"><v>2</v></c></row></sheetData>' }] });
        const viewer = await open_xlsx(bytes, {
            state: { excelFirstRowHeaders: { Data: 'off' } },
            host: { ...fake_viewer_host, xlsxWorkbookWriter: { write: async job => run_xlsx_workbook_write_job(job) } },
        });
        const pending = create_pending_row_store({ session_id: SESSION });
        if (axis === 'row') {
            const append = await viewer.append('row', 1);
            expect(append.granted).toBe(true);
            await viewer.settle('row', true);
            expect(pending.append_rows(SESSION, append.rowIds!, append.formatTemplate!, 1, append.appendBasis)).toBe(true);
        } else {
            const insert = await viewer.insertColumns({ requestId: 'column', anchor: 1, side: 'after' });
            expect(insert.granted).toBe(true);
            await viewer.settle('column', true);
            const id = insert.columnIds![0]!;
            const before = pending.snapshot();
            pending.stage_replace(SESSION, before, {
                ...before, structuralBasis: insert.structuralBasis,
                columnLayout: {
                    columns: [{ kind: 'source', sourceColumn: 0 }, { kind: 'source', sourceColumn: 1 },
                        { kind: 'pending', pendingColumnId: id }],
                    removedSourceColumns: [], discardedPendingColumns: [],
                },
                pendingColumns: [{ id, header: 'New', cells: {}, format: { kind: 'source', sourceColumn: 1 }, createdOrder: 1 }],
            })!.commit();
        }
        const source = await build_source_from_buffer(bytes, 'precision.xlsx');
        const loaded = source.read_rows(0, 0, 1).rows;
        const copied_versions = new CopiedCellVersions(request => {
            void viewer.capture(request).then(message => copied_versions.receive(message));
        });
        await render_grid(loaded, 2, { edit_session: create_edit_session_store({ session_id: SESSION }),
            pending_row_store: pending, copied_versions, source_generation: viewer.generation() }, true);
        const versions = await grid_mock.props!.captureCopyVersions!({ rows: [{ start: 0, end: 0 }], columns: [0] });
        const version = versions!.get('0:0')!;
        const from_other_sheet = value !== '1.2345';
        expect(version.parsed.text).toBe('1.2345');
        expect(copy_text(loaded, 0, 0, true)).toBe('1.23');
        const { host_bridge } = await import('../webview/host-bridge');
        const post = vi.spyOn(host_bridge, 'postMessage');
        await act(async () => {
            expect(grid_mock.props!.onCellsEdited!([{
                location: axis === 'row' ? [1, 1] : [2, 0],
                value: { kind: 'text', data: from_other_sheet ? value : '1.23' },
                copiedFrom: from_other_sheet ? { copiedNumber: true } : { version, literal: true },
                ...(axis === 'row' ? { targetRowIdentity: clipboard_data(1, 1).rowIdentity, targetSourceColumn: 1 } : {}),
            }], 'paste')).not.toBe('refused');
        });
        const structural = pending.snapshot();
        const next = axis === 'row' ? structural.appendedRows[0]?.cells[1] : structural.pendingColumns?.[0]?.cells['s:0'];
        expect(next?.value).toBe(value);
        expect(post).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringMatching(from_other_sheet ? /^1 number was pasted as text/ : /^1 cell was pasted as a value/),
        });
        expect(await viewer.publish(0, structural)).toBe(true);
        expect(await viewer.save([{ sheetIndex: 0, structural }])).toMatchObject({ success: true });
        const xml = cell_xml(viewer.file.bytes, axis === 'row' ? 'B2' : 'C1');
        expect(xml).toContain(from_other_sheet ? '>' + value + '</t>' : '<v>' + value + '</v>');
        source.close();
        viewer.dispose();
    });

    it('keeps the stored kind, precision and style through a Save with an unrelated cut', async () => {
        const { bytes, viewer, store, loaded } = await open_moves(MOVED_TYPES, 19, true);
        const versions = (await grid_mock.props!.captureCopyVersions!({
            rows: [{ start: 0, end: 18 }], columns: [1],
        }))!;
        expect(versions.has('18:1')).toBe(false); // Formula copy translates instead.
        const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 18];
        await cut_cell([1, 13], [2, 13], copy_text(loaded, 13, 1));
        for (const row of rows) {
            expect(versions.get((row - 1) + ':1')?.image).toHaveProperty('version');
            await paste_version(versions, row - 1);
        }
        await save_store(viewer, store);
        for (const row of rows) {
            expect(stored(viewer.file.bytes, 'C' + row), 'C' + row).toEqual(stored(bytes, 'B' + row));
            expect(stored(viewer.file.bytes, 'B' + row)).toEqual(stored(bytes, 'B' + row));
        }
        await expect_saved_text(viewer.file.bytes, 'C10', 9, 2, '1e3');
    });

    it('copies a pending typed value without warning about losing a stored version', async () => {
        const { store } = await open_moves(MOVED_TYPES, 19, true);
        await paste_cell([1, 0], 'hello', undefined, 'edit');
        const versions = (await grid_mock.props!.captureCopyVersions!({
            rows: [{ start: 0, end: 0 }], columns: [1],
        }))!;
        const { host_bridge } = await import('../webview/host-bridge');
        const post = vi.spyOn(host_bridge, 'postMessage');
        await paste_version(versions, 0, 1);
        expect(store.get('1:2')).toMatchObject({ value: 'hello' });
        expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'showWarning' }));
    });

    it.each([
        ['capture', '1.2345'], ['paste', '1.2345'],
        ['capture', '1.234567890123456'], ['paste', '1.234567890123456'],
    ])('keeps a styled number when %s exceeds the budget for %s', async (stage, number) => {
        const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body:
            `<sheetData><row r="1"><c r="A1"><v>0</v></c><c r="B1" s="1"><v>${number}</v></c>`
            + '<c r="C1"><v>0</v></c></row></sheetData>' }] });
        const viewer = await open_xlsx(raw, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const source = await build_source_from_buffer(raw, 'copy.xlsx');
        const store = create_edit_session_store({ session_id: SESSION });
        const copied_versions = new CopiedCellVersions(request => {
            void viewer.capture(request).then(message => copied_versions.receive(
                stage === 'capture' ? { ...message, cells: {} } : message,
            ));
        });
        await render_grid(source.read_rows(0, 0, 1).rows, 3, {
            edit_session: store, copied_versions, source_generation: viewer.generation(),
        }, true);
        const versions = (await grid_mock.props!.captureCopyVersions!({
            rows: [{ start: 0, end: 0 }], columns: [1],
        }))!;
        expect(versions.get('0:1')?.parsed.rich).toBeDefined();
        if (stage === 'paste') {
            expect(versions.get('0:1')?.image).toBeDefined();
            const pending = await import('../pending-changes');
            vi.spyOn(pending, 'copy_entry_budget').mockReturnValue(() => false);
        }
        const { host_bridge } = await import('../webview/host-bridge');
        const post = vi.spyOn(host_bridge, 'postMessage');
        await paste_version(versions, 0);
        expect(store.get('0:2')?.storedValue).toBeUndefined();
        expect(post).toHaveBeenCalledWith({ type: 'showWarning', message: expect.stringMatching(/^1 cell was pasted as a value/) });
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C1')).toMatchObject({ t: 'n', v: number });
        source.close();
        viewer.dispose();
    });

    it('keeps the first copy when a later paste exhausts the version budget and counts only the fallback', async () => {
        const { bytes, viewer, store } = await open_moves(MOVED_TYPES, 19, true);
        const versions = (await grid_mock.props!.captureCopyVersions!({
            rows: [{ start: 0, end: 9 }], columns: [1],
        }))!;
        await paste_version(versions, 1);
        const admitted = store.get('1:2')!;
        expect(admitted.storedValue).toBeDefined();
        const capacity = Buffer.byteLength(JSON.stringify({ '1:2': admitted }));
        const pending = await import('../pending-changes');
        const budget = pending.copy_entry_budget;
        vi.spyOn(pending, 'copy_entry_budget').mockImplementation((entries) => budget(entries, capacity));
        const { host_bridge } = await import('../webview/host-bridge');
        const post = vi.spyOn(host_bridge, 'postMessage');
        await paste_version(versions, 9);
        expect(store.get('1:2')).toEqual(admitted);
        expect(store.get('9:2')).toMatchObject({ value: '1e3', valueKind: 't' });
        expect(store.get('9:2')?.storedValue).toBeUndefined();
        expect(painted(2, 9)).toBe('1e3');
        expect(post).toHaveBeenCalledWith({ type: 'showWarning', message: expect.stringMatching(/^1 cell was pasted as a value/) });
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C2')).toEqual(stored(bytes, 'B2'));
        await expect_saved_text(viewer.file.bytes, 'C10', 9, 2, '1e3');
    });

    it.each(['1.2345', '0.3333333333333333'])('replaces matching stored text with the number %s', async (value) => {
        const bytes = build_fixture_xlsx({ sheets: [{ name: 'Data', body:
            '<sheetData>' + row(1, [cell('A1', value)]) + '</sheetData>' }] });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const source = await build_source_from_buffer(bytes, 'digits.xlsx');
        const store = create_edit_session_store({ session_id: SESSION });
        await render_grid(source.read_rows(0, 0, 1).rows, 1, { edit_session: store }, true);
        await act(async () => {
            grid_mock.props!.onCellsEdited!([{
                location: [0, 0], value: { kind: 'text', data: value }, copiedFrom: { copiedNumber: true },
            }], 'paste');
        });
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'A1')).toMatchObject({ t: 'n', v: value });
        source.close();
        viewer.dispose();
    });

    it.each([
        [false, '1.2345'], [true, '1.2345'],
        [false, '1.234567890123456'], [true, '1.234567890123456'],
    ] as const)('copies a pending Text-formatted cell as text (format moved by Cut %s, value %s)', async (move, text) => {
        const bytes = build_fixture_xlsx({ numberFormats: ['@'], sheets: [{ name: 'Data', body:
            '<sheetData>' + row(1, [cell('A1', 0, 4), cell('B1', 0), cell('C1', 0)]) + '</sheetData>' }] });
        const viewer = await open_xlsx(bytes, { state: { excelFirstRowHeaders: { Data: 'off' } } });
        const source = await build_source_from_buffer(bytes, 'copy.xlsx');
        const store = create_edit_session_store({ session_id: SESSION });
        await render_grid(source.read_rows(0, 0, 1).rows, 3, { edit_session: store }, true);
        if (move) await cut_cell([0, 0], [1, 0], '0');
        const column = move ? 1 : 0;
        await act(async () => {
            grid_mock.props!.onCellsEdited!([0, 1].map(index => ({
                location: [index, 0], value: { kind: 'text', data: text }, copiedFrom: { copiedNumber: true },
            })), 'paste');
        });
        expect(store.get('0:' + column)?.valueKind).toBe('t');
        expect(store.get('0:' + (1 - column))?.valueKind).toBeUndefined();
        const cp = await import('../webview/glide-data-grid/data-editor/copy-paste');
        const token = cp.beginClipboardOperation();
        const target = grid_mock.props!.getCellContent!([column, 0]) as GridCell;
        const { textPlain, textHtml } = cp.getCopyBufferContents([[target]], [column], 'copy', token);
        const copiedFrom = cp.verifiedCopyOrigin(cp.resolveTextCopy(textHtml, textPlain)![0][0], 'Other', token);
        expect(copiedFrom).toEqual({ literal: 'string' });
        await act(async () => {
            grid_mock.props!.onCellsEdited!([{ location: [2, 0], value: { kind: 'text', data: textPlain }, copiedFrom }], 'paste');
        });
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, move ? 'B1' : 'A1')).toMatchObject({ t: 'inlineStr', s: '4' });
        expect(stored(viewer.file.bytes, move ? 'A1' : 'B1')).toMatchObject({ t: 'n', v: text });
        await expect_saved_text(viewer.file.bytes, 'C1', 0, 2, text);
        source.close();
        viewer.dispose();
    });

    it('keeps the number through a cut before Save while matching external digits stay text', async () => {
        const { store, viewer } = await open_moves(MOVED_TYPES, 4, true);
        const text = '1.234567890123456';
        const cp = await import('../webview/glide-data-grid/data-editor/copy-paste');
        const html = cp.recordTextCopy(text, 'Other', [[text]], [{ displayRow: 0 }],
            [{ displayColumn: 0 }], Uint8Array.of(cp.COPIED_NUMBER));
        const token = cp.currentClipboardOperationId();
        const cell = cp.resolveTextCopy(html, text)![0][0];
        const copiedFrom = cp.verifiedCopyOrigin(cell, 'Here', token);
        expect(copiedFrom).toEqual({ copiedNumber: true });
        expect(cp.resolveTextCopy(html, '1.23')).toBeUndefined();
        expect(cp.verifiedCopyOrigin(cell, 'Here', cp.beginClipboardOperation())).toBeUndefined();
        await act(async () => {
            grid_mock.props!.onCellsEdited!([{ location: [2, 0], value: { kind: 'text', data: text }, copiedFrom }], 'paste');
        });
        expect(store.get('0:2')?.copiedNumber).toBe(true);
        await cut_cell([2, 0], [2, 1], text);
        await paste_cell([2, 2], text);
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C2')).toMatchObject({ t: 'n', v: text });
        await expect_saved_text(viewer.file.bytes, 'C3', 2, 2, text);
    });

    it('cuts the numeric value of a fixed restore without moving its metadata', async () => {
        const { viewer, store } = await open_moves(MOVED_TYPES, 4);
        const value = '0.3333333333333333';
        await act(async () => {
            store.commit(SESSION, '0:2', {
                value, base: '0',
                storedValue: { value, cell: { version: 'a'.repeat(43), kind: 'n', fixed: true } },
            });
        });
        await cut_cell([2, 0], [2, 1], value);
        expect(store.get('1:2')?.storedValue).toBeUndefined();
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C2')).toMatchObject({ t: 'n', v: value });
    });

    it('cuts a pending copy as the stored cell, including a 16-digit number', async () => {
        const { bytes, viewer, store } = await open_moves(MOVED_TYPES, 19);
        const versions = (await grid_mock.props!.captureCopyVersions!({
            rows: [{ start: 1, end: 1 }], columns: [1],
        }))!;
        await paste_version(versions, 1, 0);
        await cut_cell([2, 0], [2, 17], versions.get('1:1')!.parsed.text);
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'C18')).toEqual(stored(bytes, 'B2'));
    });

    it('copies the pending Undo version even when the file still holds another value', async () => {
        const { bytes, viewer, store } = await open_moves(MOVED_TYPES, 19);
        const old = (await grid_mock.props!.captureCopyVersions!({
            rows: [{ start: 17, end: 17 }], columns: [1],
        }))!.get('17:1')!;
        await act(async () => {
            store.commit(SESSION, '0:1', {
                value: old.parsed.text, base: '0.3333333333333333',
                storedValue: { value: old.parsed.text, cell: old.image! },
                valueRuns: old.parsed.rich,
            });
        });
        const versions = (await grid_mock.props!.captureCopyVersions!({
            rows: [{ start: 0, end: 0 }], columns: [1],
        }))!;
        expect(versions.get('0:1')?.image).toEqual(old.image);
        await paste_version(versions, 0, 1);
        await save_store(viewer, store);
        expect(stored(viewer.file.bytes, 'B1')).toEqual(stored(bytes, 'B18'));
        expect(stored(viewer.file.bytes, 'C2')).toEqual(stored(bytes, 'B18'));
    });
});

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
