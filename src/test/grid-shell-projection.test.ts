// @vitest-environment jsdom

import React, { act } from 'react';
import { pack_row_page } from '../row-page-codec';
import { flushSync } from 'react-dom';
import { ROWS_NOT_LOADED_MESSAGE, STRUCTURE_BUSY_MESSAGE } from '../webview/row-structure-model';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { max_copy_rows_for_columns } from '../webview/grid-copy-model';
import type {
    AppendRowsAdmission,
    EditingHandle,
    GridFocusHandle,
    HighlightSelectionHandle,
    GridShellProps,
    StructuralInsertAdmission,
    StructuralInsertRequest,
} from '../webview/grid-shell';
import { matches_filter } from '../table-transform';
import type { CsvSaveOperation, FilterEntry, SheetTransformState, WebviewMessage } from '../types';
import type { DataSource } from '../data-source/interface';
import { ViewerPanelCore } from '../panel-core';
import { CsvDataSource } from '../data-source/csv-source';
import { row_of_cells } from '../webview/loaded-row';
import {
    create_edit_session_store,
    type DirtyEntry,
} from '../webview/edit-session-store';
import { create_history_store, type HistoryStore } from '../webview/history-store';
import { peek_history } from '../webview/history-stack-model';
import { webview_formula_workbook } from '../webview/formula-anchor-model';
import { EMPTY_PENDING_STRUCTURAL_CHANGES, inserted_rows, own_pending_structural_changes, type PendingColumn, type PendingRowCell, type StructuralBasis } from '../pending-changes';
import { plan_pending_row_history_replay } from '../webview/pending-row-history';
import { create_pending_row_store, discard_layout_changes, keep_inserted_rows_at_end } from '../webview/pending-row-store';
import { commit_staged_transaction } from '../webview/staged-mutation';
import {
    LAST_COLUMN_RESIZE_GUTTER_PX,
    MAX_AUTO_FIT_COLUMN_WIDTH_PX,
    MAX_COLUMN_WIDTH_PX,
} from '../webview/grid-model';
import { highlight_rgba, history_flash_rgba } from '../webview/highlight-theme';
import { HISTORY_FLASH_DURATION_MS } from '../webview/history-focus-model';
import { button, field, find_button, set_input_value } from './helpers/dom-interaction';
import {
    MAX_ROW_HEIGHT_PX,
    default_row_height_for_font,
    line_height_for_font,
    natural_row_height,
} from '../webview/row-heights';

// Array-backed CompactSelection stand-in with just enough surface for the
// selection models (add/remove/hasIndex/equals) used by drag sweeps.
const make_compact = vi.hoisted(() => {
    type Compact = {
        length: number;
        toArray: () => number[];
        toRanges: () => readonly [number, number][];
        hasIndex: (index: number) => boolean;
        first: () => number | undefined;
        last: () => number | undefined;
        add: (value: number | readonly [number, number]) => Compact;
        remove: (value: number) => Compact;
        equals: (other: { toArray?: () => number[] }) => boolean;
        [Symbol.iterator]: () => Iterator<number>;
    };
    const make = (values: number[]): Compact => {
        const sorted = [...new Set(values)].sort((a, b) => a - b);
        return {
            length: sorted.length,
            toArray: () => [...sorted],
            toRanges: () => {
                const ranges: [number, number][] = [];
                for (const value of sorted) {
                    const last = ranges.at(-1);
                    if (last !== undefined && last[1] === value) last[1] = value + 1;
                    else ranges.push([value, value + 1]);
                }
                return ranges;
            },
            hasIndex: (index: number) => sorted.includes(index),
            first: () => sorted[0],
            last: () => sorted[sorted.length - 1],
            add: (value: number | readonly [number, number]) => {
                const added = typeof value === 'number'
                    ? [value]
                    : Array.from(
                        { length: value[1] - value[0] },
                        (_, offset) => value[0] + offset,
                    );
                return make([...sorted, ...added]);
            },
            remove: (value: number) => make(sorted.filter((index) => index !== value)),
            equals: (other) => {
                const other_values = other.toArray?.() ?? [];
                return other_values.length === sorted.length
                    && other_values.every((index, at) => index === sorted[at]);
            },
            *[Symbol.iterator]() { yield* sorted; },
        };
    };
    return make;
});

/**
 * Drive one cell through the grid's batch edit callback.
 *
 * The shell takes edits as batches now — that is what makes a paste one
 * undoable gesture — so a test that means "the user typed into this cell"
 * sends a one-item batch tagged 'edit'.
 */
function edit_one(
    on_cells_edited: unknown,
): (cell: [number, number], value: { kind: string; data: string }) => void {
    const handler = on_cells_edited as (
        items: readonly { location: [number, number]; value: { kind: string; data: string } }[],
        source: string,
    ) => void;
    return (cell, value) => handler([{ location: cell, value }], 'edit');
}

const grid_mock = vi.hoisted(() => ({
    // The loader's page size, as `get_page_size` reports it.
    page_size: 100,
    // Display rows the host answered without their cells.
    withheld_rows: new Set<number>(),
    props: null as null | Record<string, unknown>,
    row_resize_props: null as null | Record<string, unknown>,
    row_resize_set_target: vi.fn(),
    update_cells: vi.fn(),
    scroll_to: vi.fn(),
    focus: vi.fn(),
    dismiss_overlay: vi.fn(),
    get_bounds: vi.fn((): { x: number; y: number; width: number; height: number } | undefined => ({
        x: 30, y: 10, width: 100, height: 36,
    })),
    real_loader: undefined as typeof import('../webview/use-row-loader').use_row_loader | undefined,
    loader_enabled: [] as boolean[],
    loader_version: 0,
    // Git compare sidecar state, keyed by display row (status) and
    // `row:col` (per-cell base text). Empty = everything unchanged.
    compare_status: {} as Record<number, 'added' | 'deleted' | 'moved' | undefined>,
    compare_base: {} as Record<string, string | undefined>,
    // Display row → canonical source row; null means identity, which is what a
    // CSV with no transform installed reports. Overridable so a test can make the
    // two row spaces diverge — the only condition under which an assertion about
    // durable edit-key row space is non-vacuous.
    source_row_for_display: null as null | ((display_row: number) => number | undefined),
    // Source rows whose cells read as not loaded, though a display row claims them.
    unloaded_source_rows: new Set<number>(),
    // The display rows the loader reports holding. Every row by default, so
    // a fit walks its selection row by row unless a test says otherwise.
    resident_row_ranges: [{ start: 0, end: 1_000_000 }] as { start: number; end: number }[],
    // How many display rows, from 0, auto-fit samples as resident.
    sampled_row_count: 0,
    ensure_rows: vi.fn(),
    ensure_row_intervals: vi.fn(),
    ensure_rows_loaded: vi.fn(async (_start?: number, _end?: number, _on_repage?: 'keep' | 'abandon') => true),
    // The loader's repage counter and row weight (see RowLoader.on_row_page_size).
    repage_count: 0,
    // Whether the host answered rows `unavailable` (the file changed on disk).
    rows_unavailable: false,
    row_bytes: 0,
    // The cells a Save wrote, while the loader shows them.
    saved_cells: undefined as import('../webview/row-loader').SavedCellPatches | undefined,
    trim_rows: vi.fn(),
    // Eviction holds. Recorded rather than simulated: what the loader does with a
    // pin is pinned by use-row-loader.test.ts; what matters here is that GridShell
    // takes one when an overlay opens and gives it back when the overlay closes.
    pin_rows: vi.fn((_start: number, _end: number) => Symbol('test-pin')),
    unpin_rows: vi.fn((_token: symbol) => {}),
    post_message: vi.fn(),
    get_row: vi.fn((_row?: number) => [
        { raw: 'source-a', formatted: 'source-a', bold: false, italic: false },
        { raw: 'hidden-b', formatted: 'hidden-b', bold: false, italic: false },
        { raw: 'source-c', formatted: 'source-c', bold: false, italic: false },
    ] as any),
}));

vi.mock('../webview/glide-data-grid', () => {
    const React = require('react') as typeof import('react');
    return {
        CompactSelection: {
            empty: () => make_compact([]),
            fromSingleSelection: (value: number | readonly [number, number]) =>
                typeof value === 'number'
                    ? make_compact([value])
                    : make_compact(Array.from(
                        { length: value[1] - value[0] },
                        (_, offset) => value[0] + offset,
                    )),
        },
        DataEditor: React.forwardRef((props: unknown, ref: React.ForwardedRef<unknown>) => {
            grid_mock.props = props as Record<string, unknown>;
            React.useImperativeHandle(ref, () => ({
                updateCells: grid_mock.update_cells,
                scrollTo: grid_mock.scroll_to,
                focus: grid_mock.focus,
                dismissOverlay: grid_mock.dismiss_overlay,
                getBounds: grid_mock.get_bounds,
            }));
            return React.createElement('div', {
                className: 'data-editor-stub',
                tabIndex: 0,
            });
        }),
        GridCellKind: { Text: 'text', Custom: 'custom' },
        direction: () => 'ltr',
        getDefaultTheme: () => ({
            lineHeight: 1.4,
            cellHorizontalPadding: 8,
            cellVerticalPadding: 3,
            baseFontStyle: '13px',
            fontFamily: 'sans-serif',
        }),
        // Both measure with the context's current font, which must be the one named.
        getEmHeight: (ctx: { font: string }, font: string) => {
            if (ctx.font !== font) throw new Error(`em measured in ${ctx.font}, not ${font}`);
            return 13;
        },
        // 7px per character ("i" 2px): hard lines, each wrapped at whole characters.
        splitMultiLineText: (ctx: { font: string }, data: string, font: string, width: number) => {
            if (ctx.font !== font) throw new Error(`text measured in ${ctx.font}, not ${font}`);
            return data.split('\n').flatMap((line) => {
                const parts: string[] = [];
                let current = '';
                let current_width = 0;
                for (const glyph of line) {
                    const glyph_width = glyph === 'i' ? 2 : 7;
                    if (current !== '' && current_width + glyph_width > width) {
                        parts.push(current);
                        current = '';
                        current_width = 0;
                    }
                    current += glyph;
                    current_width += glyph_width;
                }
                parts.push(current);
                return parts;
            });
        },
    };
});

// Lowest display row claiming `source_row`, or undefined if none does. Scanning a
// bounded display window stands in for the loader's source→page index; the harness
// only ever renders a handful of rows.
const SCANNED_DISPLAY_ROWS = vi.hoisted(() => 64);
const additionally_loaded_source_rows = vi.hoisted(() => new Map<number, number>());
const resident_display_row = vi.hoisted(() => (source_row: number): number | undefined => {
    for (let display_row = 0; display_row < SCANNED_DISPLAY_ROWS; display_row++) {
        const claimed = grid_mock.source_row_for_display
            ? grid_mock.source_row_for_display(display_row)
            : display_row;
        if (claimed === source_row) return display_row;
    }
    return undefined;
});

// Stable across renders, as the real loader's `useCallback`s are: a fresh
// closure per render would rebuild every memo keyed on them and hide a memo
// that misses a dependency.
// Identity unless a test installs a permutation. See the knob's declaration:
// with display === source, a display-keyed and a source-keyed implementation
// cannot be told apart.
const mock_get_source_row = vi.hoisted(() => (display_row: number) => (
    grid_mock.source_row_for_display
        ? grid_mock.source_row_for_display(display_row)
        : display_row
));
function mock_loaded_row(row: number) {
    const cells = grid_mock.get_row(row);
    return cells && row_of_cells(cells);
}
const mock_get_display_row_for_source = vi.hoisted(() => (source_row: number) => (
    additionally_loaded_source_rows.has(source_row)
        ? additionally_loaded_source_rows.get(source_row)
        : resident_display_row(source_row)
));

vi.mock('../webview/use-row-loader', () => ({
    use_row_loader: (
        _sheet: number,
        _rows: number,
        _generation: number,
        enabled: boolean,
        _columns?: number,
        estimated_row_bytes = 0,
    ) => {
        if (grid_mock.real_loader) {
            return grid_mock.real_loader(_sheet, _rows, _generation, enabled, _columns, estimated_row_bytes);
        }
        grid_mock.loader_enabled.push(enabled);
        // As the real loader: the sheet's estimate, or the host's raise.
        const row_bytes = () => Math.max(estimated_row_bytes, grid_mock.row_bytes);
        return {
            ensure_rows: grid_mock.ensure_rows,
            ensure_row_intervals: grid_mock.ensure_row_intervals,
            ensure_rows_loaded: grid_mock.ensure_rows_loaded,
            repage_count: () => grid_mock.repage_count,
            rows_unavailable: () => grid_mock.rows_unavailable,
            is_row_withheld: (row: number) => grid_mock.withheld_rows.has(row),
            row_bytes: row_bytes(),
            get_row_bytes: row_bytes,
            trim_rows: grid_mock.trim_rows,
            pin_rows: grid_mock.pin_rows,
            unpin_rows: grid_mock.unpin_rows,
            get_row: mock_loaded_row,
            get_source_row: mock_get_source_row,
            // Residency as the real loader's source→page index defines it: a source
            // row is readable exactly when some display row in the window claims it.
            get_cell_raw_for_source: (source_row: number, col: number) => {
                if (grid_mock.unloaded_source_rows.has(source_row)) return undefined;
                const display_row = resident_display_row(source_row);
                if (display_row === undefined) return undefined;
                const cell = grid_mock.get_row(display_row)?.[col];
                return cell ? String(cell.raw ?? '') : '';
            },
            get_cell_for_source: (source_row: number, col: number) => {
                if (grid_mock.unloaded_source_rows.has(source_row)) return undefined;
                const display_row = resident_display_row(source_row);
                if (display_row === undefined) return undefined;
                return grid_mock.get_row(display_row)?.[col] ?? null;
            },
            has_source_row: (source_row: number) => (
                additionally_loaded_source_rows.has(source_row)
                || resident_display_row(source_row) !== undefined
            ),
            get_display_row_for_source: mock_get_display_row_for_source,
            get_compare_status: (row: number) => grid_mock.compare_status[row],
            get_compare_base: (row: number, col: number) =>
                grid_mock.compare_base[`${row}:${col}`],
            sample_loaded_rows: (max: number) => Array.from(
                { length: Math.min(max, grid_mock.sampled_row_count) },
                (_, display_row) => ({
                    cells: mock_loaded_row(display_row),
                    source_row: mock_get_source_row(display_row),
                }),
            ),
            get_page_size: () => grid_mock.page_size,
            shown_saved_cells: () => grid_mock.saved_cells,
            get_max_resident_pages: () => 50,
            resident_row_ranges: () => grid_mock.resident_row_ranges,
            present_saved_cells: () => {},
            restore_saved_cells: () => false,
            saved_cells_active: () => false,
            loaded_generation: () => 1,
            version: grid_mock.loader_version,
        };
    },
}));

// The copy model as it is, with a count of the rows its row generator
// yields, so a test can tell a capped copy from one that lists every row.
const copy_rows_pulled = vi.hoisted(() => ({ count: 0 }));
vi.mock('../webview/grid-copy-model', async (import_original) => {
    const original = await import_original<typeof import('../webview/grid-copy-model')>();
    return {
        ...original,
        *display_row_indices(intervals: Parameters<typeof original.display_row_indices>[0]) {
            for (const row of original.display_row_indices(intervals)) {
                copy_rows_pulled.count += 1;
                yield row;
            }
        },
    };
});

// The structure planners as they are, counting what the Move items and row
// drops do: reads of a row selection's listed rows, run-based Move dry runs,
// and column Move plans.
const move_work = vi.hoisted(() => ({ identity_reads: 0, row_probes: 0, column_moves: 0 }));
vi.mock('../webview/row-structure-model', async (import_original) => {
    const original = await import_original<typeof import('../webview/row-structure-model')>();
    return {
        ...original,
        resolve_row_structure_selection(...args: Parameters<typeof original.resolve_row_structure_selection>) {
            return new Proxy(original.resolve_row_structure_selection(...args), {
                get(target, key, receiver) {
                    if (key === 'identities') move_work.identity_reads += 1;
                    return Reflect.get(target, key, receiver);
                },
            });
        },
    };
});
vi.mock('../webview/pending-row-store', async (import_original) => {
    const original = await import_original<typeof import('../webview/pending-row-store')>();
    return {
        ...original,
        probe_row_move_runs(...args: Parameters<typeof original.probe_row_move_runs>) {
            move_work.row_probes += 1;
            return original.probe_row_move_runs(...args);
        },
        move_columns(...args: Parameters<typeof original.move_columns>) {
            move_work.column_moves += 1;
            return original.move_columns(...args);
        },
    };
});

// The configured font size, settable per test (reset after each).
const theme_mock = vi.hoisted(() => ({ font_size_px: 13 }));
vi.mock('../webview/vscode-theme', () => ({
    use_vscode_theme: () => ({
        theme: {},
        highContrast: false,
        dirtyBg: 'rgba(204, 167, 0, 0.16)',
        conflictBg: 'rgba(229, 75, 75, 0.22)',
        diffDeletedFg: '#c74e39',
        diffAddedFg: '#81b88b',
        diffMovedFg: '#9333ea',
    }),
    theme_font_size_px: () => theme_mock.font_size_px,
    // Echoes the color rather than the fallback, which is what the real one
    // does for any parseable color. Returning the fallback unconditionally
    // made every band that shares a fallback look identical here.
    tint_from_color: (color: string, alpha: number, fallback: string) =>
        (color ? `${color}@${alpha}` : fallback),
}));

vi.mock('../webview/row-resize-overlay', () => ({
    RowResizeOverlay: React.forwardRef((props: unknown, ref: React.ForwardedRef<unknown>) => {
        grid_mock.row_resize_props = props as Record<string, unknown>;
        React.useImperativeHandle(ref, () => ({
            set_target: grid_mock.row_resize_set_target,
        }));
        return React.createElement('div', { className: 'row-resize-overlay-stub' });
    }),
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;

function compact(values: number[]) {
    return make_compact(values);
}

/**
 * A menu button by its label. The row menu keeps Insert and Move in
 * submenus, so an "Insert …" or "Move …" item not shown yet opens its
 * submenu first.
 */
function find_menu_item(label: string): HTMLButtonElement | undefined {
    const find = () => Array.from(document.querySelectorAll('button'))
        .find((candidate) => candidate.textContent === label);
    const found = find();
    if (found !== undefined) return found;
    const parent = /^(Insert|Move)\b/.exec(label)?.[1];
    const trigger = parent === undefined ? undefined : Array.from(document.querySelectorAll('button'))
        .filter((candidate) => candidate.getAttribute('aria-haspopup') === 'menu'
            && candidate.querySelector('.context-menu-label')?.textContent === parent)
        .at(-1); // the menu opened last, should an earlier one still be up
    if (trigger === undefined) return undefined;
    // flushSync, not act: callers often look an item up inside their own act,
    // where a nested act would not render the submenu until it returns.
    flushSync(() => trigger.click());
    return find();
}

function menu_button_labels(): string[] {
    return Array.from(document.querySelectorAll('button'))
        .map((button) => button.textContent ?? '');
}

function props(overrides: Partial<GridShellProps> = {}): GridShellProps {
    return {
        sheet_meta: {
            name: 'Sheet1',
            rowCount: 1,
            sourceRowCount: 1,
            columnCount: 3,
            columnNames: ['A name', 'B name', 'C name'],
            merges: [],
            hasFormatting: false,
        },
        sheet_index: 0,
        generation: 1,
        source_generation: 1,
        show_formatting: false,
        edit_activation_id: 0,
        column_projection: {
            visible_to_source: [0, 2],
            source_to_visible: [0, undefined, 1],
            hidden_count: 1,
        },
        column_widths: { 0: 100, 1: 150, 2: 200 },
        on_columns_resized: vi.fn(),
        row_heights: {},
        on_row_resize: vi.fn(),
        merges: [],
        ...overrides,
    };
}

// Mount the overlay editor Glide would portal into `.gdg-clip-region`, for the
// currently rendered grid. Selecting the cell first is load-bearing: the capture
// reads the selection, exactly as Glide's overlay does (it owns the overlay's
// coordinates and our hook's editing_cell stays null). A separate React root
// stands in for the portal; the component still closes over this GridShell's
// refs, which is all the capture needs.
async function open_tracking_overlay(
    cell: [number, number],
    text: string,
    on_finished_editing: (...args: unknown[]) => void = () => {},
) {
    const on_selection_change = grid_mock.props!.onGridSelectionChange as
        (selection: unknown) => void;
    await act(async () => on_selection_change({
        columns: compact([]),
        rows: compact([]),
        current: {
            cell,
            range: { x: cell[0], y: cell[1], width: 1, height: 1 },
            rangeStack: [],
        },
    }));
    const value = { kind: 'text', data: text, displayData: text, allowOverlay: true };
    const provide_editor = grid_mock.props!.provideEditor as
        (cell: unknown) => { editor: React.ComponentType<any> } | undefined;
    const provided = provide_editor(value);
    if (!provided) throw new Error('No overlay editor provided');
    const clip = document.createElement('div');
    clip.className = 'gdg-clip-region';
    document.body.appendChild(clip);
    const overlay_root = createRoot(clip);
    await act(async () => {
        overlay_root.render(React.createElement(provided.editor, {
            value,
            onChange: () => {},
            onFinishedEditing: on_finished_editing,
        }));
    });
    return async function close_overlay() {
        await act(async () => overlay_root.unmount());
        clip.remove();
    };
}

async function render_grid(initial: GridShellProps, real_loader = false) {
    vi.resetModules();
    vi.stubGlobal('acquireVsCodeApi', () => ({
        postMessage: grid_mock.post_message,
        getState: vi.fn(),
        setState: vi.fn(),
    }));
    if (real_loader) {
        const actual = await vi.importActual<typeof import('../webview/use-row-loader')>('../webview/use-row-loader');
        grid_mock.real_loader = actual.use_row_loader;
    }
    const { GridShell } = await import('../webview/grid-shell');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
        root!.render(React.createElement(GridShell, initial));
    });
    return GridShell;
}

afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    document.body.innerHTML = '';
    grid_mock.props = null;
    grid_mock.real_loader = undefined;
    // Back to identity: a leaked permutation would silently change which source
    // row every later test's edits land on.
    grid_mock.source_row_for_display = null;
    additionally_loaded_source_rows.clear();
    grid_mock.sampled_row_count = 0;
    grid_mock.page_size = 100;
    grid_mock.withheld_rows.clear();
    grid_mock.resident_row_ranges = [{ start: 0, end: 1_000_000 }];
    grid_mock.row_resize_props = null;
    grid_mock.row_resize_set_target.mockReset();
    theme_mock.font_size_px = 13;
    grid_mock.update_cells.mockReset();
    grid_mock.scroll_to.mockReset();
    grid_mock.focus.mockReset();
    grid_mock.dismiss_overlay.mockReset();
    grid_mock.get_bounds.mockReset();
    grid_mock.get_bounds.mockImplementation(() => ({
        x: 30, y: 10, width: 100, height: 36,
    }));
    grid_mock.ensure_rows.mockReset();
    grid_mock.ensure_row_intervals.mockReset();
    grid_mock.ensure_rows_loaded.mockReset();
    grid_mock.ensure_rows_loaded.mockImplementation(async () => true);
    grid_mock.repage_count = 0;
    grid_mock.rows_unavailable = false;
    grid_mock.row_bytes = 0;
    grid_mock.saved_cells = undefined;
    grid_mock.trim_rows.mockReset();
    grid_mock.pin_rows.mockReset();
    grid_mock.pin_rows.mockImplementation(() => Symbol('test-pin'));
    grid_mock.unpin_rows.mockReset();
    grid_mock.post_message.mockReset();
    grid_mock.get_row.mockReset();
    grid_mock.get_row.mockImplementation(() => [
        { raw: 'source-a', formatted: 'source-a', bold: false, italic: false },
        { raw: 'hidden-b', formatted: 'hidden-b', bold: false, italic: false },
        { raw: 'source-c', formatted: 'source-c', bold: false, italic: false },
    ] as any);
    grid_mock.loader_enabled = [];
    grid_mock.loader_version = 0;
    grid_mock.compare_status = {};
    grid_mock.compare_base = {};
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'clipboard');
    vi.useRealTimers();
});

describe('GridShell cell wrapping', () => {
    it('shows physical Excel row numbers after header promotion and row reordering', async () => {
        grid_mock.source_row_for_display = (display_row: number) => [8, 1, 4][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 100_001,
                excelFirstRowHeader: {
                    mode: 'on',
                    detected: false,
                    active: true,
                    available: true,
                    sourceRow: 0,
                },
            },
            row_count: 3,
        }));

        const row_markers = grid_mock.props!.rowMarkers as {
            kind: string;
            width: number;
            getRowNumber(row: number): number;
        };
        expect(row_markers.kind).toBe('clickable-number');
        expect(row_markers.width).toBe(48);
        expect([0, 1, 2].map(row_markers.getRowNumber)).toEqual([9, 2, 5]);
    });

    it('uses projection-aware physical row markers for non-Excel sources', async () => {
        grid_mock.source_row_for_display = (display_row: number) => [6, 2, 9][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 10,
            },
            row_count: 3,
        }));

        const row_markers = grid_mock.props!.rowMarkers as {
            kind: string;
            getRowNumber(row: number): number;
        };
        expect(row_markers.kind).toBe('clickable-number');
        expect([0, 1, 2].map(row_markers.getRowNumber)).toEqual([7, 3, 10]);
    });

    it('renders pending XLSX rows with inherited font style and row height', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const template = {
            id: 'xlsx-template',
            format: {
                kind: 'xlsx' as const,
                templateSourceRow: 0,
                styleFingerprint: 'style-fingerprint',
                cellStyleIndexes: [1, 0, 0],
                cellFontStyles: [
                    { bold: true, italic: true },
                    { bold: false, italic: false },
                    { bold: false, italic: false },
                ],
                viewerRowHeight: 60,
            },
        };
        pending.append_rows('session', ['pending-row-1'], template, 1);
        pending.set_cell('session', 'pending-row-1', 0, { value: 'Styled' });
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));

        const cell = (grid_mock.props!.getCellContent as (
            location: [number, number],
        ) => { displayData: string; themeOverride?: { baseFontStyle?: string } })([0, 1]);
        expect(cell.displayData).toBe('Styled');
        expect(cell.themeOverride?.baseFontStyle).toContain('italic');
        expect(cell.themeOverride?.baseFontStyle).toContain('600');
        expect((grid_mock.props!.rowHeight as (row: number) => number)(1)).toBe(60);
    });

    it('marks a plain Pending Column cell literal for the native Ctrl+C copy', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const before = pending.snapshot();
        pending.stage_replace('session', before, {
            ...before,
            columnLayout: {
                columns: [
                    { kind: 'source', sourceColumn: 0 },
                    { kind: 'pending', pendingColumnId: 'c1' },
                    { kind: 'pending', pendingColumnId: 'c2' },
                    { kind: 'source', sourceColumn: 1 },
                    { kind: 'source', sourceColumn: 2 },
                ],
                removedSourceColumns: [],
                discardedPendingColumns: [],
            },
            pendingColumns: [{
                id: 'c1',
                header: 'New column',
                cells: { 's:0': { value: 'a*b*c' } },
                format: { kind: 'none' },
                createdOrder: 1,
            }, {
                id: 'c2',
                header: 'Styled column',
                cells: {
                    's:0': { value: 'abc', valueRuns: { runs: [{ text: 'abc', style: { bold: true } }] } },
                },
                format: { kind: 'none' },
                createdOrder: 2,
            }],
        })!.commit();
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        const content = grid_mock.props!.getCellContent as (
            location: [number, number],
        ) => { copyLiteral?: true };
        expect(content([1, 0]).copyLiteral).toBe(true);
        // Formatted text is not literal.
        expect(content([2, 0]).copyLiteral).toBeUndefined();
    });

    it('uses the retargeted pending formula for editing and clipboard metadata', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-row-1'], {
            id: 'xlsx-template',
            format: {
                kind: 'xlsx',
                templateSourceRow: 0,
                styleFingerprint: 'style-fingerprint',
                cellStyleIndexes: [null, null, null],
            },
        }, 1);
        pending.set_cell('session', 'pending-row-1', 0, {
            value: '=A1',
            valueEditOrder: 7,
        });
        const retarget = vi.fn((_formula: string, _sheet: number, order?: number) => (
            order === 7 ? '=B1' : '=A1'
        ));
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            edit_session_id: 'session',
            pending_row_store: pending,
            formula_move_retargeter: retarget,
        }));

        const cell = (grid_mock.props!.getCellContent as (
            location: [number, number],
        ) => {
            data?: { edit_value?: string };
            clipboardData?: { formula?: string };
        })([0, 1]);
        expect(cell.data?.edit_value).toBe('=B1');
        expect(cell.clipboardData?.formula).toBe('=B1');
        expect(retarget).toHaveBeenCalledWith('=A1', 0, 7);
    });

    it('preserves pending cut provenance when its destination is edited', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-row-1'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        const movedFrom = {
            row: 0,
            col: 0,
            order: 4,
            rowIdentity: { kind: 'source' as const, sourceRow: 0 },
        };
        pending.set_cell('session', 'pending-row-1', 0, { value: 'moved', movedFrom });
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));

        await act(async () => edit_one(grid_mock.props!.onCellsEdited)(
            [0, 1],
            { kind: 'text', data: 'retyped' },
        ));
        expect(pending.snapshot().appendedRows[0].cells[0]).toMatchObject({
            value: 'retyped',
            movedFrom,
        });
    });

    it('discards a source-to-pending cut and its formula conflict atomically', async () => {
        const cells = create_edit_session_store({ session_id: 'session' }, {
            '0:0': { value: '', base: 'source-a', valueEditOrder: 4 },
        });
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.install({ session_id: 'session' }, {
            formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
            appendedRows: [{
                id: 'pending-row-1',
                formatTemplateId: 'plain',
                createdOrder: 1,
                cells: { 0: { value: '=A1', movedFrom: {
                    row: 0,
                    col: 0,
                    order: 4,
                    rowIdentity: { kind: 'source', sourceRow: 0 },
                } } },
            }],
            tailRemovals: [],
            conflicts: [{
                reason: 'ambiguousPendingFormula',
                pendingRowIds: ['pending-row-1'],
                tailRemovalIds: [],
                formulaCells: [{
                    rowIdentity: { kind: 'pending', pendingRowId: 'pending-row-1' },
                    sourceColumn: 0,
                }],
            }],
        });
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            edit_session: cells,
            pending_row_store: pending,
        }));
        const on_context = grid_mock.props!.onCellContextMenu as (
            cell: [number, number], event: Record<string, unknown>,
        ) => void;
        await act(async () => on_context([0, 1], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 24, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        const discard = find_button((text) =>
            text === 'Discard all pending edits in 2 related cells');
        expect(discard).toBeDefined();
        await act(async () => discard!.click());

        expect(cells.snapshot()).toEqual(new Map());
        expect(pending.snapshot().appendedRows[0].cells).toEqual({});
        expect(pending.snapshot().conflicts).toEqual([]);
    });

    it('loads and sizes source rows through a compressed tail-removal gap', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.install({ session_id: 'session' }, {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [{
                appendHistoryId: 'saved-tail',
                sourceRow: 4,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }],
            conflicts: [],
        });
        // The physical suffix row is currently sorted into raw display row 1.
        grid_mock.source_row_for_display = (display_row: number) => [0, 4, 1, 2, 3][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 5,
                sourceRowCount: 5,
            },
            row_count: 5,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
            row_heights: { 2: 48 },
        }));

        grid_mock.ensure_row_intervals.mockClear();
        const on_visible = grid_mock.props!.onVisibleRegionChanged as (
            range: { x: number; y: number; width: number; height: number },
        ) => void;
        act(() => on_visible({ x: 0, y: 1, width: 2, height: 2 }));
        // Compressed rows 1–2 are raw source-display rows 2–3, not 1–2.
        expect(grid_mock.ensure_row_intervals).toHaveBeenCalledWith([{ start: 2, end: 3 }]);
        // Past the file's rows only Pending Rows are on screen.
        act(() => on_visible({ x: 0, y: 40, width: 2, height: 2 }));
        expect(grid_mock.ensure_row_intervals).toHaveBeenLastCalledWith([]);
        const row_height = grid_mock.props!.rowHeight as (row: number) => number;
        expect(row_height(1)).toBe(48);
    });

    it('changes the paste topology when a transformed tail removal resolves', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-a'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        pending.replace_tail_removals('session', [{
            appendHistoryId: 'saved-tail',
            sourceRow: 0,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: {}, format: { kind: 'none' } },
        }]);
        grid_mock.source_row_for_display = () => undefined;
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows',
        ));
        const request = grid_mock.post_message.mock.calls
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows');
        const before = grid_mock.props!.pasteTopologyKey;
        expect(grid_mock.props!.rows).toBe(2);

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: [0],
            displayRows: [0],
        } })));
        await vi.waitUntil(() => grid_mock.props!.pasteTopologyKey !== before);

        expect(grid_mock.props!.rows).toBe(1);
    });

    it('changes the paste topology when natural-order pending rows are removed', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-a', 'pending-b'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        const before = grid_mock.props!.pasteTopologyKey;

        act(() => {
            pending.remove_rows('session', new Set(['pending-a']));
        });
        await vi.waitUntil(() => grid_mock.props!.pasteTopologyKey !== before);

        expect(grid_mock.props!.rows).toBe(2);
    });

    it('keeps the selected pending-row identity when replay inserts before it', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-a', 'pending-b', 'pending-c'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        const before_removal = pending.snapshot();
        pending.remove_rows('session', new Set(['pending-b']));
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: {
                cell: [0, 2],
                range: { x: 0, y: 2, width: 1, height: 1 },
                rangeStack: [],
            },
        }));

        await act(async () => {
            expect(pending.install({ session_id: 'session' }, before_removal)).toBe(true);
        });

        expect((grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell).toEqual([0, 3]);
    });

    it('clears a selected final append when replay removes its identity', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-final'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: {
                cell: [0, 1],
                range: { x: 0, y: 1, width: 1, height: 1 },
                rangeStack: [],
            },
        }));

        await act(async () => {
            expect(pending.install({ session_id: 'session' }, {
                formatTemplates: [],
                appendedRows: [],
                tailRemovals: [],
                conflicts: [],
            })).toBe(true);
        });

        expect((grid_mock.props!.gridSelection as { current?: unknown }).current)
            .toBeUndefined();
    });

    it('keeps an active interior pending row inside the range when the endpoint is removed', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-a', 'pending-b', 'pending-c'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: {
                cell: [0, 2],
                range: { x: 0, y: 1, width: 1, height: 3 },
                rangeStack: [],
            },
        }));
        const before = pending.snapshot();

        await act(async () => {
            expect(pending.install({ session_id: 'session' }, {
                ...before,
                appendedRows: before.appendedRows.slice(0, 2),
            })).toBe(true);
        });

        expect((grid_mock.props!.gridSelection as {
            current?: { cell: [number, number]; range: unknown };
        }).current).toEqual({
            cell: [0, 2],
            range: { x: 0, y: 1, width: 1, height: 2 },
            rangeStack: [],
        });
    });

    it('keeps surviving row-marker identities when the selected endpoint is removed', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-a', 'pending-b', 'pending-c'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([1, 2, 3]),
        }));
        const before = pending.snapshot();

        await act(async () => {
            expect(pending.install({ session_id: 'session' }, {
                ...before,
                appendedRows: before.appendedRows.slice(0, 2),
            })).toBe(true);
        });

        expect((grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
        }).rows.toArray()).toEqual([1, 2]);
    });

    it('keeps an interior sorted source row when it moves into the deletion band', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        // Source 2 starts between the selected endpoints in display order even
        // though it is the physical suffix row that the replay removes.
        grid_mock.source_row_for_display = (display_row) => [0, 2, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([0, 1, 2]),
            current: {
                cell: [0, 0],
                range: { x: 0, y: 0, width: 1, height: 3 },
                rangeStack: [],
            },
        }));

        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-tail',
                sourceRow: 2,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([0, 1, 2]);
        expect(selection.current?.range).toEqual({ x: 0, y: 0, width: 1, height: 3 });
    });

    it('keeps both selections when a deletion row coalesces into a replacement', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        expect(pending.replace_tail_removals('session', [{
            appendHistoryId: 'saved-tail',
            sourceRow: 2,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: {}, format: { kind: 'none' } },
        }])).toBe(true);
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([2]),
            current: {
                cell: [0, 2],
                range: { x: 0, y: 2, width: 1, height: 1 },
                rangeStack: [],
            },
        }));

        await act(async () => {
            expect(pending.append_rows('session', ['pending-a'], {
                id: 'plain', format: { kind: 'none' },
            }, 1)).toBe(true);
        });

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { cell: [number, number]; range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([2]);
        expect(selection.current).toEqual({
            cell: [0, 2],
            range: { x: 0, y: 2, width: 1, height: 1 },
            rangeStack: [],
        });
    });

    it('keeps a nonresident sorted tail row when its inverse lookup resolves', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        // The selected endpoints are resident, but source 2's interior display
        // position is known only to the host until the inverse response lands.
        grid_mock.source_row_for_display = (display_row) => [0, undefined, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([0, 1, 2]),
            current: {
                cell: [0, 0],
                range: { x: 0, y: 0, width: 1, height: 3 },
                rangeStack: [],
            },
        }));
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-tail',
                sourceRow: 2,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows',
        ));
        const request = grid_mock.post_message.mock.calls
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows');

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: [2],
            displayRows: [1],
        } })));
        await vi.waitUntil(() => grid_mock.props!.rows === 3);

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([0, 1, 2]);
        expect(selection.current?.range).toEqual({ x: 0, y: 0, width: 1, height: 3 });
    });

    it('keeps a nonresident tail row selected when it moves from an endpoint', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        grid_mock.source_row_for_display = (display_row) => [0, undefined, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([1]),
            current: {
                cell: [0, 1],
                range: { x: 0, y: 1, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-endpoint',
                sourceRow: 2,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows',
        ));
        const request = grid_mock.post_message.mock.calls
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows');

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: [2],
            displayRows: [1],
        } })));
        await vi.waitUntil(() => grid_mock.props!.rows === 3);

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { cell: [number, number]; range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([2]);
        expect(selection.current).toEqual({
            cell: [0, 2],
            range: { x: 0, y: 2, width: 1, height: 1 },
            rangeStack: [],
        });
    });

    it('keeps a range ending at a nonresident tail row after inverse lookup', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        grid_mock.source_row_for_display = (display_row) => [0, undefined, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([0, 1]),
            current: {
                cell: [0, 0],
                range: { x: 0, y: 0, width: 1, height: 2 },
                rangeStack: [],
            },
        }));
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-range-end',
                sourceRow: 2,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows',
        ));
        const request = grid_mock.post_message.mock.calls
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows');

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: [2],
            displayRows: [1],
        } })));
        await vi.waitUntil(() => grid_mock.props!.rows === 3);

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([0, 1, 2]);
        expect(selection.current?.range).toEqual({ x: 0, y: 0, width: 1, height: 3 });
    });

    it('does not overwrite Tab navigation when a delayed inverse arrives', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        grid_mock.source_row_for_display = (display_row) => [0, undefined, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: {
                cell: [0, 0],
                range: { x: 0, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-delayed-tab',
                sourceRow: 2,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows',
        ));
        const request = grid_mock.post_message.mock.calls
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows');
        const on_key_down = grid_mock.props!.onKeyDown as
            (args: Record<string, unknown>) => void;
        await act(async () => on_key_down({
            key: 'Tab',
            altKey: false,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            rawEvent: { code: 'Tab', target: document.createElement('canvas') },
            cancel: vi.fn(),
            preventDefault: vi.fn(),
        }));
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([1, 0]);

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: [2],
            displayRows: [1],
        } })));
        await vi.waitUntil(() => grid_mock.props!.rows === 3);
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([1, 0]);
    });

    it('keeps the earliest selection through sequential unresolved removals', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        grid_mock.source_row_for_display = (display_row) =>
            [0, undefined, undefined, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 4,
                sourceRowCount: 4,
            },
            row_count: 4,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([1]),
            current: {
                cell: [0, 1],
                range: { x: 0, y: 1, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-later-tail',
                sourceRow: 3,
                savedFingerprint: 'fingerprint-3',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-earlier-tail',
                sourceRow: 2,
                savedFingerprint: 'fingerprint-2',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }, {
                appendHistoryId: 'saved-later-tail',
                sourceRow: 3,
                savedFingerprint: 'fingerprint-3',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows'
                && message.sourceRows.length === 2,
        ));
        const request = [...grid_mock.post_message.mock.calls]
            .reverse()
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows'
                && message.sourceRows.length === 2);

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: [2, 3],
            displayRows: [2, 1],
        } })));
        await vi.waitUntil(() => grid_mock.props!.rows === 4);

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { cell: [number, number]; range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([3]);
        expect(selection.current).toEqual({
            cell: [0, 3],
            range: { x: 0, y: 3, width: 1, height: 1 },
            rangeStack: [],
        });
    });

    it('restores an unresolved endpoint when its removal is cancelled', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        grid_mock.source_row_for_display = (display_row) => [0, undefined, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([1]),
            current: {
                cell: [0, 1],
                range: { x: 0, y: 1, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-cancelled-before-inverse',
                sourceRow: 2,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows',
        ));
        await act(async () => {
            expect(pending.replace_tail_removals('session', [])).toBe(true);
        });

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { cell: [number, number]; range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([1]);
        expect(selection.current).toEqual({
            cell: [0, 1],
            range: { x: 0, y: 1, width: 1, height: 1 },
            rangeStack: [],
        });
    });

    it('restores a partially cancelled unresolved tail row', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        grid_mock.source_row_for_display = (display_row) =>
            [0, undefined, undefined, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 4,
                sourceRowCount: 4,
            },
            row_count: 4,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([2]),
            current: {
                cell: [0, 2],
                range: { x: 0, y: 2, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        // First remove source 3, then source 2. Both inverse positions remain
        // held by the host. Cancelling source 2 leaves source 3 pending, so the
        // original source-2 endpoint must stay in the deferred candidate set.
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-source-3',
                sourceRow: 3,
                savedFingerprint: 'fingerprint-3',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-source-2',
                sourceRow: 2,
                savedFingerprint: 'fingerprint-2',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }, {
                appendHistoryId: 'saved-source-3',
                sourceRow: 3,
                savedFingerprint: 'fingerprint-3',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-source-3',
                sourceRow: 3,
                savedFingerprint: 'fingerprint-3',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows'
                && message.sourceRows.includes(2)
                && message.sourceRows.includes(3),
        ));
        const request = [...grid_mock.post_message.mock.calls]
            .reverse()
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows'
                && message.sourceRows.includes(2)
                && message.sourceRows.includes(3));

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: request.sourceRows,
            displayRows: request.sourceRows.map((sourceRow: number) =>
                sourceRow === 2 ? 2 : 1),
        } })));
        await vi.waitUntil(() => grid_mock.props!.rows === 4);

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { cell: [number, number]; range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([1]);
        expect(selection.current).toEqual({
            cell: [0, 1],
            range: { x: 0, y: 1, width: 1, height: 1 },
            rangeStack: [],
        });
    });

    it('keeps an unrelated unloaded selection when a removal inverse is null', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        // Raw row 1 is selected but not resident. The removed physical tail row
        // is filtered out entirely, so its host inverse resolves to null.
        grid_mock.source_row_for_display = (display_row) => [0, undefined, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([1]),
            current: {
                cell: [0, 1],
                range: { x: 0, y: 1, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-filtered-tail',
                sourceRow: 2,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows',
        ));
        const request = grid_mock.post_message.mock.calls
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows');

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: [2],
            displayRows: [null],
        } })));
        // The null inverse filters source row 2 out of the source band, but its
        // saved-filtered-tail removal still adds one deletion row after the
        // three retained source rows.
        await vi.waitUntil(() => grid_mock.props!.rows === 4);

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { cell: [number, number]; range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([1]);
        expect(selection.current).toEqual({
            cell: [0, 1],
            range: { x: 0, y: 1, width: 1, height: 1 },
            rangeStack: [],
        });
    });

    it('compresses a delayed inverse past removals already in the projection', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        expect(pending.replace_tail_removals('session', [{
            appendHistoryId: 'saved-first',
            sourceRow: 4,
            savedFingerprint: 'fingerprint-first',
            savedRow: { cells: {}, format: { kind: 'none' } },
        }])).toBe(true);
        // Raw display order is [4, 0, 3, 1, 2]. Source 4 is resident and is
        // already compressed out. Source 3 stays nonresident until the host
        // answers its inverse lookup at raw row 2.
        grid_mock.source_row_for_display = (display_row) =>
            [4, 0, undefined, 1, 2][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 5,
                sourceRowCount: 5,
            },
            row_count: 5,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([0, 1, 2]),
            current: {
                cell: [0, 0],
                range: { x: 0, y: 0, width: 1, height: 3 },
                rangeStack: [],
            },
        }));

        await act(async () => {
            expect(pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-delayed',
                sourceRow: 3,
                savedFingerprint: 'fingerprint-delayed',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }, {
                appendHistoryId: 'saved-first',
                sourceRow: 4,
                savedFingerprint: 'fingerprint-first',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }])).toBe(true);
        });
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows'
                && message.sourceRows.includes(3),
        ));
        const request = [...grid_mock.post_message.mock.calls]
            .reverse()
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows'
                && message.sourceRows.includes(3));

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: request.sourceRows,
            displayRows: request.sourceRows.map((sourceRow: number) =>
                sourceRow === 3 ? 2 : 0),
        } })));
        await vi.waitUntil(() => grid_mock.props!.rows === 5);

        const selection = grid_mock.props!.gridSelection as {
            rows: { toArray(): number[] };
            current?: { range: unknown };
        };
        expect(selection.rows.toArray()).toEqual([0, 1, 2, 3]);
        expect(selection.current?.range).toEqual({ x: 0, y: 0, width: 1, height: 4 });
    });

    it('offers no mutating cell actions on a transformed tail-removal row', async () => {
        const cells = create_edit_session_store({ session_id: 'session' }, {
            '1:0': { value: 'unrelated dirty row', base: 'source-a' },
        });
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.install({ session_id: 'session' }, {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [{
                appendHistoryId: 'saved-tail',
                sourceRow: 2,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }],
            conflicts: [],
        });
        // Source row 2 is removed from raw display row 0. The deletion band is
        // numeric row 2, where a fallback lookup would resolve unrelated source
        // row 1 under this permutation.
        grid_mock.source_row_for_display = (display_row) => [2, 0, 1][display_row];
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            edit_session_id: 'session',
            edit_session: cells,
            pending_row_store: pending,
            mapping_generation: 4,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows',
        ));
        const request = grid_mock.post_message.mock.calls
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows');
        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 4,
            sourceRows: [2],
            displayRows: [0],
        } })));
        await vi.waitUntil(() => grid_mock.props!.rows === 3);

        const on_context = grid_mock.props!.onCellContextMenu as (
            cell: [number, number], event: Record<string, unknown>,
        ) => void;
        await act(async () => on_context([0, 2], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 48, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));

        expect(find_button((text) => text === 'Discard edit')).toBeUndefined();
        expect(find_button((text) => text.startsWith('Hyperlink'))).toBeUndefined();
        expect(find_button((text) => text.startsWith('Highlight '))).toBeUndefined();
        expect(find_button((text) => text.startsWith('Clear highlight'))).toBeUndefined();
        expect(cells.snapshot().get('1:0')?.value).toBe('unrelated dirty row');
    });

    it('closes the row menu when a page settles where a removed row sits in a sorted view', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.install({ session_id: 'session' }, {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [{
                appendHistoryId: 'saved-tail',
                sourceRow: 4,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }],
            conflicts: [],
        });
        // Source row 4, the removed one, is in no loaded page yet.
        grid_mock.source_row_for_display = (display_row) => [3, 2, 1, 0][display_row];
        const shell_props = props({
            sheet_meta: { ...props().sheet_meta, rowCount: 5, sourceRowCount: 5 },
            row_count: 5,
            editing_session_held: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            mapping_generation: 4,
            transform_state: { sort: [{ colIndex: 0, direction: 'desc' }], filters: [] },
        });
        const GridShell = await render_grid(shell_props);
        await act(async () => (grid_mock.props!.onGridSelectionChange as (selection: unknown) => void)({
            columns: compact([]), rows: compact([1, 2]),
        }));
        await act(async () => (grid_mock.props!.onCellContextMenu as (
            cell: [number, number], event: Record<string, unknown>,
        ) => void)([-1, 1], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 48, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).toContain('Copy 2 rows');
        Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy 2 rows')!.focus();
        grid_mock.focus.mockClear();

        // A page arrives holding source row 4 at the top of the sorted view:
        // every grid index below it now names another row.
        grid_mock.source_row_for_display = (display_row) => [4, 3, 2, 1, 0][display_row];
        grid_mock.loader_version = 1;
        await act(async () => {
            root!.render(React.createElement(GridShell, shell_props));
        });
        expect(menu_button_labels()).not.toContain('Copy 2 rows');
        // The menu held the focus; the grid has it back.
        expect(grid_mock.focus).toHaveBeenCalled();

        // A column header's menu names no row, and stays open when the rows move.
        await act(async () => (grid_mock.props!.onHeaderContextMenu as (
            column: number, event: Record<string, unknown>,
        ) => void)(0, {
            preventDefault: vi.fn(),
            bounds: { x: 40, y: 0, width: 100, height: 36 },
            localEventX: 10,
            localEventY: 10,
        }));
        const header_menu = document.querySelector('[role="menu"]');
        expect(header_menu?.getAttribute('aria-label')).toMatch(/^Column actions/);
        grid_mock.source_row_for_display = (display_row) => [3, 2, 1, 0][display_row];
        grid_mock.loader_version = 2;
        await act(async () => {
            root!.render(React.createElement(GridShell, shell_props));
        });
        expect(document.querySelector('[role="menu"]')?.getAttribute('aria-label')).toMatch(/^Column actions/);

        // So does the menu of several selected columns.
        await act(async () => (grid_mock.props!.onGridSelectionChange as (selection: unknown) => void)({
            columns: compact([0, 1]), rows: compact([]),
        }));
        await act(async () => (grid_mock.props!.onHeaderContextMenu as (
            column: number, event: Record<string, unknown>,
        ) => void)(1, {
            preventDefault: vi.fn(),
            bounds: { x: 140, y: 0, width: 100, height: 36 },
            localEventX: 10,
            localEventY: 10,
        }));
        const several = document.querySelector('[role="menu"]')?.getAttribute('aria-label');
        expect(several).toMatch(/2/);
        grid_mock.source_row_for_display = (display_row) => [4, 3, 2, 1, 0][display_row];
        grid_mock.loader_version = 3;
        await act(async () => {
            root!.render(React.createElement(GridShell, shell_props));
        });
        expect(document.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe(several);
    });

    it('invalidates cuts after either source or pending cell payload changes', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const cells = create_edit_session_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-a'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            edit_session: cells,
            pending_row_store: pending,
        }));
        const before_source = grid_mock.props!.cutValidationKey;

        act(() => edit_one(grid_mock.props!.onCellsEdited)(
            [0, 0],
            { kind: 'text', data: 'new source value' },
        ));
        await vi.waitUntil(() => grid_mock.props!.cutValidationKey !== before_source);
        const before_pending = grid_mock.props!.cutValidationKey;

        act(() => {
            pending.set_cell('session', 'pending-a', 0, {
                value: 'new pending value',
                valueEditOrder: 2,
            });
        });
        await vi.waitUntil(() => grid_mock.props!.cutValidationKey !== before_pending);
    });

    it('uses the promoted physical row while Excel row data is still loading', async () => {
        grid_mock.source_row_for_display = () => undefined;
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 4,
                sourceRowCount: 5,
                excelFirstRowHeader: {
                    mode: 'on',
                    detected: false,
                    active: true,
                    available: true,
                    sourceRow: 2,
                },
            },
            row_count: 4,
        }));

        const get_row_number = (grid_mock.props!.rowMarkers as {
            getRowNumber(row: number): number;
        }).getRowNumber;
        expect([0, 1, 2, 3].map(get_row_number)).toEqual([1, 2, 4, 5]);
    });

    it('leaves Excel row markers blank until a transformed mapping loads', async () => {
        grid_mock.source_row_for_display = () => undefined;
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 100,
                excelFirstRowHeader: {
                    mode: 'on',
                    detected: false,
                    active: true,
                    available: true,
                    sourceRow: 0,
                },
            },
            row_count: 3,
            transform_state: {
                sort: [{ colIndex: 0, direction: 'asc' }],
                filters: [],
            },
        }));

        const get_row_number = (grid_mock.props!.rowMarkers as {
            getRowNumber(row: number): number | undefined;
        }).getRowNumber;
        expect([0, 1, 2].map(get_row_number)).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
    });

    it('shows physical Excel letters over promoted column names', async () => {
        vi.useFakeTimers();
        const initial = props({
            sheet_meta: {
                ...props().sheet_meta,
                columnNames: ['Name', 'Hidden', 'Price'],
                excelFirstRowHeader: {
                    mode: 'on',
                    detected: false,
                    active: true,
                    available: true,
                    sourceRow: 0,
                },
            },
            column_projection: {
                visible_to_source: [2, 0],
                source_to_visible: [1, undefined, 0],
                hidden_count: 1,
            },
        });
        const GridShell = await render_grid(initial);
        const on_item_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;

        await act(async () => {
            on_item_hovered({
                kind: 'header', location: [0, -1], buttons: 0,
                bounds: { x: 30, y: 0, width: 120, height: 36 },
                localEventX: 60, localEventY: 18,
            });
            await vi.runAllTimersAsync();
        });
        expect(container!.querySelector('[role="tooltip"]')?.textContent)
            .toBe('Excel column C');

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                sheet_meta: {
                    ...initial.sheet_meta,
                    excelFirstRowHeader: {
                        ...initial.sheet_meta.excelFirstRowHeader!,
                        active: false,
                    },
                },
            }));
        });
        const on_inactive_header_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;
        await act(async () => {
            on_inactive_header_hovered({
                kind: 'header', location: [0, -1], buttons: 0,
                bounds: { x: 30, y: 0, width: 120, height: 36 },
                localEventX: 60, localEventY: 18,
            });
            await vi.runAllTimersAsync();
        });
        expect(container!.querySelector('[role="tooltip"]')).toBeNull();
    });

    it('shows a column\'s details in its header tooltip, one per line', async () => {
        vi.useFakeTimers();
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                // The hidden middle column has details; the last column has none.
                columnDetails: [
                    {
                        label: 'Did you answer?',
                        type: 'byte, %8.0g; Parquet DOUBLE; snappy',
                        valueLabels: 'yesno',
                        statistics: '1 null; between No and Yes',
                    },
                    { type: 'double, %10.0g' },
                ],
            },
        }));
        const hover = async (display_column: number) => {
            const on_item_hovered = grid_mock.props!.onItemHovered as
                (args: Record<string, unknown>) => void;
            await act(async () => {
                on_item_hovered({
                    kind: 'header', location: [display_column, -1], buttons: 0,
                    bounds: { x: 30 + display_column * 120, y: 0, width: 120, height: 36 },
                    localEventX: 60, localEventY: 18,
                });
                await vi.runAllTimersAsync();
            });
            return container!.querySelector('[role="tooltip"]');
        };

        expect((await hover(0))?.textContent).toBe([
            'Did you answer?',
            'byte, %8.0g; Parquet DOUBLE; snappy',
            'Value labels: yesno',
            '1 null; between No and Yes',
        ].join('\n'));
        // Display column 1 is source column 2, past the end of the details.
        expect(await hover(1)).toBeNull();
    });

    it('does not tooltip fitted produce cells when canvas scaling makes bounds fractional', async () => {
        vi.useFakeTimers();
        const canvas_context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue({
                font: '',
                measureText: (text: string) => ({ width: text.length * 7.4 }),
            } as unknown as CanvasRenderingContext2D);
        onTestFinished(() => canvas_context.mockRestore());
        const source = new CsvDataSource(
            readFileSync('src/test/fixtures/produce-nutrients.csv'),
            ',',
            10_000,
            { firstRowIsHeader: true },
        );
        const sheet = source.meta().sheets[0];
        grid_mock.get_row.mockImplementation((row?: number) => (
            row === undefined ? undefined : source.read_rows(0, row, 1).rows[0]
        ));
        const visible_to_source = Array.from(
            { length: sheet.columnCount },
            (_, column) => column,
        );
        await render_grid(props({
            sheet_meta: sheet,
            row_count: sheet.rowCount,
            column_projection: {
                visible_to_source,
                source_to_visible: visible_to_source,
                hidden_count: 0,
            },
            column_widths: Object.fromEntries(
                visible_to_source.map((column) => [column, 120]),
            ),
        }));

        const on_item_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;
        await act(async () => {
            on_item_hovered({
                kind: 'cell', location: [0, 0], buttons: 0,
                // Glide's 121x25 logical hit bounds at a 0.98 canvas scale.
                bounds: { x: 32, y: 36, width: 118.5, height: 24.5 },
                localEventX: 20, localEventY: 12,
            });
            await vi.runAllTimersAsync();
        });
        expect(container!.querySelector('[role="tooltip"]')).toBeNull();

        // A near-edge value still fits the logical 120px painted column even
        // though its measured width exceeds the downscaled client-space budget.
        await act(async () => {
            on_item_hovered({
                kind: 'cell', location: [20, 1], buttons: 0,
                bounds: { x: 32, y: 36, width: 118.5, height: 24.5 },
                localEventX: 20, localEventY: 12,
            });
            await vi.runAllTimersAsync();
        });
        expect(container!.querySelector('[role="tooltip"]')).toBeNull();

        // The regression guard must not disable legitimate truncation tips.
        await act(async () => {
            on_item_hovered({
                kind: 'cell', location: [21, 0], buttons: 0,
                bounds: { x: 32, y: 36, width: 118.5, height: 24.5 },
                localEventX: 20, localEventY: 12,
            });
            await vi.runAllTimersAsync();
        });
        expect(container!.querySelector('[role="tooltip"]')?.textContent)
            .toBe('Crisp when eaten fresh');
    });

    it('uses a vertical merge full height when deciding whether to soft-wrap', async () => {
        grid_mock.get_row.mockImplementation(() => [
            {
                raw: 'a long single-line value that needs the second merged row',
                formatted: 'a long single-line value that needs the second merged row',
                bold: false,
                italic: false,
            },
            { raw: 'hidden-b', formatted: 'hidden-b', bold: false, italic: false },
            { raw: 'source-c', formatted: 'source-c', bold: false, italic: false },
        ] as any);
        const merge = { startRow: 0, startCol: 0, endRow: 1, endCol: 0 };
        await render_grid(props({
            row_count: 2,
            merges: [merge],
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 2,
                sourceRowCount: 2,
                merges: [merge],
            },
        }));

        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { allowWrapping?: boolean };
        expect(get_cell_content([0, 0]).allowWrapping).toBe(true);
        // The neighboring ordinary cell is still only one default row high.
        expect(get_cell_content([1, 0]).allowWrapping).toBeUndefined();
    });

    it('passes a manually enlarged row wrapping decision into a rich cell', async () => {
        const text = 'A long information-note paragraph with styled labels';
        grid_mock.get_row.mockImplementation(() => [
            null,
            null,
            {
                raw: text,
                formatted: text,
                bold: false,
                italic: false,
                richText: {
                    runs: [
                        { text: 'A long information-note paragraph with ' },
                        { text: 'styled labels', style: { bold: true } },
                    ],
                },
            },
        ] as any);
        await render_grid(props({
            show_formatting: true,
            row_heights: { 0: 80 },
        }));

        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data?: { allow_wrapping?: true } };
        expect(get_cell_content([1, 0]).data?.allow_wrapping).toBe(true);
    });

    it('keeps a merged source-rich cell wrapping when Formatting is off', async () => {
        const text = 'A long information note with plain and styled sections';
        grid_mock.get_row.mockImplementation(() => [
            null,
            {
                raw: text,
                formatted: text,
                bold: false,
                italic: false,
                richText: {
                    runs: [
                        { text: 'A long information note with ' },
                        { text: 'plain and styled sections', style: { bold: true } },
                    ],
                },
            },
            null,
        ] as any);
        const merge = { startRow: 0, startCol: 1, endRow: 0, endCol: 2 };
        await render_grid(props({
            show_formatting: false,
            auto_fit_active: false,
            row_heights: { 0: 80 },
            column_projection: {
                visible_to_source: [0, 1, 2],
                source_to_visible: [0, 1, 2],
                hidden_count: 0,
            },
            merges: [merge],
            sheet_meta: {
                ...props().sheet_meta,
                merges: [merge],
            },
        }));

        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => {
                kind: string;
                allowWrapping?: boolean;
                displayData?: string;
            };
        const cell = get_cell_content([1, 0]);
        expect(cell.kind).toBe('text');
        expect(cell.allowWrapping).toBe(true);
        expect(cell.displayData).toBe(text);
    });

    it('keeps wrapping enabled when auto-fit caps a column at its maximum', async () => {
        const text = 'A long value whose fitted width is capped';
        grid_mock.get_row.mockImplementation(() => [
            {
                raw: text,
                formatted: text,
                bold: false,
                italic: false,
            },
            null,
            null,
        ] as any);
        await render_grid(props({
            auto_fit_active: true,
            column_widths: { 0: MAX_AUTO_FIT_COLUMN_WIDTH_PX },
        }));

        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { allowWrapping?: boolean };
        expect(get_cell_content([0, 0]).allowWrapping).toBe(true);
    });

    it('keeps wrapping for auto-fitted columns below the cap', async () => {
        await render_grid(props({
            auto_fit_active: true,
            column_widths: { 0: MAX_AUTO_FIT_COLUMN_WIDTH_PX - 1 },
        }));

        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { allowWrapping?: boolean };
        expect(get_cell_content([0, 0]).allowWrapping).toBe(true);
    });
});

describe('GridShell git compare painting', () => {
    it('paints row bands and per-cell before-text from the compare sidecar', async () => {
        grid_mock.compare_status = { 1: 'added' };
        grid_mock.compare_base = { '0:0': 'before-a' };
        await render_grid(props({ git_compare: true }));

        const get_cell_content = grid_mock.props!.getCellContent as (
            cell: [number, number],
        ) => {
            themeOverride?: { bgCell?: string };
            data: string | { kind: string; lines: { text: string }[][] };
        };
        // The changed cell diffs its own text against the sidecar's base
        // through the same rich-text channel the Diff toggle uses.
        const changed = get_cell_content([0, 0]);
        expect(changed.data).toMatchObject({ kind: 'rich-text' });
        const diff_texts = (changed.data as { lines: { text: string }[][] })
            .lines.flat().map((run) => run.text);
        expect(diff_texts).toContain('before-a');
        expect(diff_texts).toContain('source-a');
        // The added row gets a whole-row band; its cells carry no diff.
        const added = get_cell_content([0, 1]);
        expect(added.themeOverride?.bgCell).toBeDefined();
        expect(added.data).toBe('source-a');
        // An untouched cell is a plain cell: no band, no diff payload.
        const plain = get_cell_content([1, 0]);
        expect(plain.themeOverride).toBeUndefined();
        expect(plain.data).toBe('source-c');
    });

    it('strikes deleted-row cells whole instead of diffing them', async () => {
        grid_mock.compare_status = { 0: 'deleted', 1: 'added' };
        await render_grid(props({ git_compare: true }));
        const get_cell_content = grid_mock.props!.getCellContent as (
            cell: [number, number],
        ) => {
            themeOverride?: { bgCell?: string };
            data: { lines: { text: string; style?: { strikethrough?: boolean } }[][] };
        };
        const cell = get_cell_content([0, 0]);
        // A band that is distinct from the added band — the exact colors are
        // the theme's business, the distinction is the behavior.
        expect(cell.themeOverride?.bgCell).toBeDefined();
        expect(cell.themeOverride?.bgCell).not.toBe(
            get_cell_content([0, 1]).themeOverride?.bgCell,
        );
        // Struck through whole: one line of the cell's own text, no diff pair.
        expect(cell.data.lines).toEqual([[
            expect.objectContaining({
                text: 'source-a',
                style: { strikethrough: true },
            }),
        ]]);
    });

    it('bands a moved row distinctly and does not strike it through', async () => {
        // A purely moved row has no changed cells, so the band is the only
        // thing saying it moved — reusing added's or deleted's would make it
        // read as one of those.
        grid_mock.compare_status = { 0: 'moved', 1: 'added', 2: 'deleted' };
        await render_grid(props({ git_compare: true }));
        const get_cell_content = grid_mock.props!.getCellContent as (
            cell: [number, number],
        ) => {
            themeOverride?: { bgCell?: string };
            data: string | { lines: { style?: { strikethrough?: boolean } }[][] };
        };
        const moved = get_cell_content([0, 0]);
        const bands = [0, 1, 2].map((row) => get_cell_content([0, row]).themeOverride?.bgCell);
        expect(bands.every((band) => band !== undefined)).toBe(true);
        expect(new Set(bands).size).toBe(3);
        // Its cells are the modified side's own text, not struck-through
        // originals — the strikethrough belongs to deleted rows alone.
        expect(moved.data).toBe('source-a');
    });

    it('ignores the compare sidecar entirely when git_compare is off', async () => {
        grid_mock.compare_status = { 0: 'added' };
        grid_mock.compare_base = { '0:0': 'before-a' };
        await render_grid(props());
        const get_cell_content = grid_mock.props!.getCellContent as (
            cell: [number, number],
        ) => { themeOverride?: unknown; data: string };
        const cell = get_cell_content([0, 0]);
        expect(cell.themeOverride).toBeUndefined();
        expect(cell.data).toBe('source-a');
    });
});

describe('GridShell column projection', () => {
    it('builds displayed columns and reads/resizes canonical source columns', async () => {
        const on_columns_resized = vi.fn();
        await render_grid(props({ on_columns_resized }));

        const columns = grid_mock.props!.columns as Array<{
            id: string;
            title: string;
            width: number;
        }>;
        expect(columns).toEqual([
            { id: 's:0', title: 'A name', width: 100 },
            { id: 's:2', title: 'C name', width: 200 },
        ]);
        expect(grid_mock.props!.maxColumnWidth).toBe(MAX_COLUMN_WIDTH_PX);
        expect(grid_mock.props!.maxColumnAutoWidth).toBe(MAX_AUTO_FIT_COLUMN_WIDTH_PX);
        expect(grid_mock.props!.maxColumnAutoWidth).toBe(MAX_COLUMN_WIDTH_PX / 4);
        expect(grid_mock.props!.overscrollX).toBe(LAST_COLUMN_RESIZE_GUTTER_PX);

        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data: string };
        expect(get_cell_content([1, 0]).data).toBe('source-c');

        // A drag of display column 1, which is source column 2: nothing is
        // reported while the border moves, and the end reports it once.
        const resize = grid_mock.props!.onColumnResize as
            (column: unknown, size: number, display_column: number) => void;
        const resize_start = grid_mock.props!.onColumnResizeStart as typeof resize;
        const resize_end = grid_mock.props!.onColumnResizeEnd as typeof resize;
        await act(async () => {
            resize_start({}, 200, 1);
            resize({}, 222, 1);
        });
        expect(on_columns_resized).not.toHaveBeenCalled();
        expect((grid_mock.props!.columns as Array<{ id: string; width: number }>)
            .map(({ id, width }) => [id, width])).toEqual([['s:0', 100], ['s:2', 222]]);
        await act(async () => resize_end({}, 222, 1));
        expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([{ column: 2, width: 222 }]);
        // The draft is gone; the width is App's to give back.
        expect((grid_mock.props!.columns as Array<{ id: string; width: number }>)
            .map(({ id, width }) => [id, width])).toEqual([['s:0', 100], ['s:2', 200]]);
    });

    describe('a column-width gesture', () => {
        type Resize = (column: unknown, size: number, display_column: number) => void;
        const all_columns = {
            visible_to_source: [0, 1, 2],
            source_to_visible: [0, 1, 2],
            hidden_count: 0,
        };
        const callbacks = () => ({
            start: grid_mock.props!.onColumnResizeStart as Resize,
            resize: grid_mock.props!.onColumnResize as Resize,
            end: grid_mock.props!.onColumnResizeEnd as Resize,
        });
        const shown_widths = () => (grid_mock.props!.columns as Array<{ id: string; width: number }>)
            .map(({ id, width }) => [id, width]);

        it('commits every column of a fanned-out drag once, though no render separates the calls', async () => {
            const on_columns_resized = vi.fn();
            await render_grid(props({ on_columns_resized, column_projection: all_columns }));
            const { start, resize, end } = callbacks();
            // What Glide does on the mouse-up of a drag inside a three-column
            // selection, in one task: the pressed column's last width, the
            // same width for the other two, then an end for each.
            await act(async () => {
                start({}, 100, 0);
                resize({}, 130, 0);
                resize({}, 130, 1);
                resize({}, 130, 2);
                end({}, 130, 0);
                end({}, 130, 1);
                end({}, 130, 2);
            });
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([
                { column: 0, width: 130 },
                { column: 1, width: 130 },
                { column: 2, width: 130 },
            ]);
            expect(shown_widths()).toEqual([['s:0', 100], ['s:1', 150], ['s:2', 200]]);
        });

        it('commits nothing for a press and release that did not move the border', async () => {
            const on_columns_resized = vi.fn();
            const size_gesture_may_start = vi.fn(() => true);
            await render_grid(props({ on_columns_resized, size_gesture_may_start, column_projection: all_columns }));
            const { start, resize, end } = callbacks();
            // A click on a border inside a three-column selection: Glide
            // still fans the pressed column's own width out to the others.
            await act(async () => {
                start({}, 100, 0);
                resize({}, 100, 1);
                resize({}, 100, 2);
                end({}, 100, 0);
                end({}, 100, 1);
                end({}, 100, 2);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
            expect(size_gesture_may_start).not.toHaveBeenCalled();
            // The other two columns keep their own widths on screen too.
            expect(shown_widths()).toEqual([['s:0', 100], ['s:1', 150], ['s:2', 200]]);
        });

        // The order of the columns changing while a border is held: a column
        // move undone from the keyboard. Glide goes on naming columns by the
        // display index, which now holds another column.
        const swapped = {
            visible_to_source: [1, 0, 2],
            source_to_visible: [1, 0, 2],
            hidden_count: 0,
        };

        it('commits nothing when the columns change places after the border has moved', async () => {
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            const { start, resize } = callbacks();
            await act(async () => {
                start({}, 100, 0);
                resize({}, 130, 0);
            });
            expect(shown_widths()).toEqual([['s:0', 130], ['s:1', 150], ['s:2', 200]]);
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, column_projection: swapped }));
            });
            await act(async () => {
                callbacks().resize({}, 140, 0);
                callbacks().end({}, 140, 0);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
            // No draft is left on either column.
            expect(shown_widths()).toEqual([['s:1', 150], ['s:0', 100], ['s:2', 200]]);
        });

        it('commits nothing when the columns change places between the press and the first move', async () => {
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            await act(async () => callbacks().start({}, 100, 0));
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, column_projection: swapped }));
            });
            await act(async () => {
                callbacks().resize({}, 140, 0);
                callbacks().end({}, 140, 0);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
            expect(shown_widths()).toEqual([['s:1', 150], ['s:0', 100], ['s:2', 200]]);
        });

        it('commits nothing when the columns change places and the border is let go where it was moved to', async () => {
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            await act(async () => {
                callbacks().start({}, 100, 0);
                callbacks().resize({}, 130, 0);
                // The selection's other columns, fanned out as Glide does.
                callbacks().resize({}, 130, 1);
                callbacks().resize({}, 130, 2);
            });
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, column_projection: swapped }));
            });
            // The mouse-up, with no further move.
            await act(async () => {
                callbacks().end({}, 130, 0);
                callbacks().end({}, 130, 1);
                callbacks().end({}, 130, 2);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
            expect(shown_widths()).toEqual([['s:1', 150], ['s:0', 100], ['s:2', 200]]);
        });

        it('commits nothing when other selected columns change places, though the pressed one stays', async () => {
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            await act(async () => {
                callbacks().start({}, 100, 0);
                callbacks().resize({}, 130, 0);
                callbacks().resize({}, 130, 1);
                callbacks().resize({}, 130, 2);
            });
            // The second and third columns trade places; the first stays.
            await act(async () => {
                root!.render(React.createElement(GridShell, {
                    ...initial,
                    column_projection: { visible_to_source: [0, 2, 1], source_to_visible: [0, 2, 1], hidden_count: 0 },
                }));
            });
            await act(async () => {
                callbacks().end({}, 130, 0);
                callbacks().end({}, 130, 1);
                callbacks().end({}, 130, 2);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
            expect(shown_widths()).toEqual([['s:0', 100], ['s:2', 200], ['s:1', 150]]);
        });

        it('commits nothing when the held column is no longer there', async () => {
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            await act(async () => {
                callbacks().start({}, 200, 2);
                callbacks().resize({}, 230, 2);
            });
            // The last column goes while its border is held.
            await act(async () => {
                root!.render(React.createElement(GridShell, {
                    ...initial,
                    column_projection: { visible_to_source: [0, 1], source_to_visible: [0, 1, undefined], hidden_count: 1 },
                }));
            });
            await act(async () => {
                callbacks().resize({}, 250, 2);
                callbacks().end({}, 250, 2);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
            expect(shown_widths()).toEqual([['s:0', 100], ['s:1', 150]]);
        });

        it('still commits a drag when a render in the middle leaves the columns where they were', async () => {
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            await act(async () => {
                callbacks().start({}, 100, 0);
                callbacks().resize({}, 130, 0);
            });
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, column_projection: { ...all_columns } }));
            });
            await act(async () => callbacks().end({}, 130, 0));
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([{ column: 0, width: 130 }]);
        });

        /** A press somewhere in the window that is not on a column border. */
        const press_elsewhere = () => { window.dispatchEvent(new Event('pointerdown')); };
        /** A press on a column's border and its release, without moving: what Glide reports for a click there. */
        const click_border = (display_column: number, width: number) => {
            const { start, end } = callbacks();
            window.dispatchEvent(new Event('pointerdown'));
            start({}, width, display_column);
            end({}, width, display_column);
        };
        /** A double-click on a column's border, as Glide reports it: two clicks, then the fit. */
        const double_click_border = async (display_column: number, start_width: number, fitted: number) => {
            const { resize, end } = callbacks();
            await act(async () => {
                click_border(display_column, start_width);
                click_border(display_column, start_width);
                // The fit arrives with no press open.
                resize({}, fitted, display_column);
                end({}, fitted, display_column);
            });
        };

        it('commits a double-click\'s fit once', async () => {
            const on_columns_resized = vi.fn();
            await render_grid(props({ on_columns_resized, column_projection: all_columns }));
            await double_click_border(1, 150, 77);
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([{ column: 1, width: 77 }]);
            // A fit that lands on the width this window shows is still
            // reported: the host may hold another, and says if nothing changed.
            on_columns_resized.mockClear();
            await double_click_border(1, 150, 150);
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([{ column: 1, width: 150 }]);
        });

        it('reports every column of a fanned-out drag, also one already shown at the new width', async () => {
            // Columns 0 and 1 are selected and shown at 100 and 150; column
            // 0's border is dragged to 150. Another window may have stored
            // another width for column 1 since, so it is asked for too.
            const on_columns_resized = vi.fn();
            await render_grid(props({ on_columns_resized, column_projection: all_columns }));
            const { start, resize, end } = callbacks();
            await act(async () => {
                start({}, 100, 0);
                resize({}, 150, 0);
                resize({}, 150, 1);
                end({}, 150, 0);
                end({}, 150, 1);
            });
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([
                { column: 0, width: 150 },
                { column: 1, width: 150 },
            ]);
        });

        it('takes no fit from one click on a border, however soon after another click', async () => {
            // Glide calls any mouse-up within half a second of another one a
            // double-click, wherever the other was, and fits the column whose
            // border the pointer is on.
            const on_columns_resized = vi.fn();
            await render_grid(props({ on_columns_resized, column_projection: all_columns }));
            const { resize, end } = callbacks();
            await act(async () => {
                press_elsewhere();
                click_border(1, 150);
                resize({}, 77, 1);
                end({}, 77, 1);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
            expect(shown_widths()).toEqual([['s:0', 100], ['s:1', 150], ['s:2', 200]]);

            // Nor from a click on one border and then one on another.
            await act(async () => {
                click_border(0, 100);
                resize({}, 71, 0);
                end({}, 71, 0);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
        });

        it('takes no fit from two clicks on a border with a click somewhere else between them', async () => {
            // A border, a header, the border again, all within half a second:
            // Glide reads the last release as a double-click from the header
            // click before it. The two border clicks are not one.
            const on_columns_resized = vi.fn();
            await render_grid(props({ on_columns_resized, column_projection: all_columns }));
            const { resize, end } = callbacks();
            await act(async () => {
                click_border(1, 150);
                press_elsewhere();
                click_border(1, 150);
                resize({}, 77, 1);
                end({}, 77, 1);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();

            // A double-click right after that still fits.
            await double_click_border(1, 150, 77);
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([{ column: 1, width: 77 }]);
        });

        it('does not take the fit Glide asks for when a drag is released soon after another click', async () => {
            // Glide calls a mouse-up a double-click when it follows any other
            // mouse-up by under half a second, and then fits the column whose
            // border the pointer is on: the one just dragged. The drag is the
            // gesture; the fit would replace its width, or be a second request
            // refused behind the first.
            const on_columns_resized = vi.fn();
            const size_gesture_may_start = vi.fn(() => true);
            await render_grid(props({ on_columns_resized, size_gesture_may_start, column_projection: all_columns }));
            const { start, resize, end } = callbacks();
            await act(async () => {
                press_elsewhere();
                window.dispatchEvent(new Event('pointerdown'));
                start({}, 100, 0);
                resize({}, 160, 0);
                end({}, 160, 0);
                // The fit, from the same mouse-up.
                resize({}, 71, 0);
                end({}, 71, 0);
            });
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([{ column: 0, width: 160 }]);
            expect(size_gesture_may_start).toHaveBeenCalledOnce();
            expect(shown_widths()).toEqual([['s:0', 100], ['s:1', 150], ['s:2', 200]]);

            // Nor is a drag and then one click on the same border a double-click.
            on_columns_resized.mockClear();
            await act(async () => {
                click_border(0, 100);
                resize({}, 71, 0);
                end({}, 71, 0);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();

            // A real double-click still fits.
            await double_click_border(0, 100, 71);
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([{ column: 0, width: 71 }]);
        });

        it('takes no fit from one click on a border after a drag there that the columns moving discarded', async () => {
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            await act(async () => {
                window.dispatchEvent(new Event('pointerdown'));
                callbacks().start({}, 100, 0);
            });
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, column_projection: swapped }));
            });
            await act(async () => {
                callbacks().resize({}, 140, 0);
                callbacks().end({}, 140, 0);
            });
            // The drag was no click: with one click after it, no double-click.
            await act(async () => {
                click_border(0, 150);
                callbacks().resize({}, 71, 0);
                callbacks().end({}, 71, 0);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
        });

        it('takes no fit from one click on a border after a press there that the columns moved under', async () => {
            // Pressed without moving, the columns change places, released:
            // the press was on the column that stood there before, so it is
            // no half of a double-click on the one there now.
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            await act(async () => {
                window.dispatchEvent(new Event('pointerdown'));
                callbacks().start({}, 100, 0);
            });
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, column_projection: swapped }));
            });
            await act(async () => callbacks().end({}, 100, 0));
            await act(async () => {
                click_border(0, 150);
                callbacks().resize({}, 71, 0);
                callbacks().end({}, 71, 0);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
        });

        it('takes no fit from two clicks at one border position with the columns moved between them', async () => {
            // A click on column A's border, an Undo moves column B to where A
            // was, a click there: one click on each column, no double-click.
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            await act(async () => click_border(0, 100));
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, column_projection: swapped }));
            });
            await act(async () => {
                click_border(0, 150);
                callbacks().resize({}, 71, 0);
                callbacks().end({}, 71, 0);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();

            // A double-click on the column there now still fits it.
            await double_click_border(0, 150, 71);
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([{ column: 1, width: 71 }]);
        });

        it('commits no fit when the columns change places during it', async () => {
            // A fit's calls come in one handler, so this cannot happen from
            // Glide; the fit takes the columns' places all the same.
            const on_columns_resized = vi.fn();
            const initial = props({ on_columns_resized, column_projection: all_columns });
            const GridShell = await render_grid(initial);
            await act(async () => {
                click_border(1, 150);
                click_border(1, 150);
                callbacks().resize({}, 77, 1);
            });
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, column_projection: swapped }));
            });
            await act(async () => {
                callbacks().resize({}, 77, 1);
                callbacks().end({}, 77, 1);
            });
            expect(on_columns_resized).not.toHaveBeenCalled();
            expect(shown_widths()).toEqual([['s:1', 150], ['s:0', 100], ['s:2', 200]]);
        });

        const with_pending_column = async (overrides: Partial<GridShellProps>) => {
            const pending = create_pending_row_store({ session_id: 'session-1' });
            const before = pending.snapshot();
            pending.stage_replace('session-1', before, {
                ...before,
                columnLayout: {
                    columns: [
                        { kind: 'source', sourceColumn: 0 },
                        { kind: 'pending', pendingColumnId: 'c1' },
                        { kind: 'source', sourceColumn: 1 },
                        { kind: 'source', sourceColumn: 2 },
                    ],
                    removedSourceColumns: [],
                    discardedPendingColumns: [],
                },
                pendingColumns: [{ id: 'c1', header: 'New column', cells: {}, format: { kind: 'none' }, createdOrder: 1 }],
            })!.commit();
            await render_grid(props({
                editing_session_held: true,
                edit_activation_id: 1,
                csv_editable: true,
                edit_session_id: 'session-1',
                pending_row_store: pending,
                column_projection: all_columns,
                ...overrides,
            }));
            return pending;
        };
        /** A drag of display column 0 over a selection of it, the Pending Column, and source column 1. */
        const drag_three = async () => {
            const { start, resize, end } = callbacks();
            await act(async () => {
                start({}, 100, 0);
                resize({}, 130, 0);
                resize({}, 130, 1);
                resize({}, 130, 2);
                end({}, 130, 0);
                end({}, 130, 1);
                end({}, 130, 2);
            });
        };

        it('stores a Pending Column of the gesture and reports the saved columns', async () => {
            const on_columns_resized = vi.fn();
            const size_gesture_may_start = vi.fn(() => true);
            const pending = await with_pending_column({ on_columns_resized, size_gesture_may_start });
            expect(shown_widths().map(([id]) => id)).toEqual(['s:0', 'p:c1', 's:1', 's:2']);

            await drag_three();

            expect(size_gesture_may_start).toHaveBeenCalledOnce();
            expect(pending.snapshot().pendingColumns?.[0]?.viewerWidth).toBe(130);
            expect(on_columns_resized).toHaveBeenCalledExactlyOnceWith([
                { column: 0, width: 130 },
                { column: 1, width: 130 },
            ]);
        });

        it('stores and reports nothing when the gesture is not admitted, and asks once', async () => {
            const on_columns_resized = vi.fn();
            const size_gesture_may_start = vi.fn(() => false);
            const pending = await with_pending_column({ on_columns_resized, size_gesture_may_start });
            const before = shown_widths();

            await drag_three();

            expect(size_gesture_may_start).toHaveBeenCalledOnce();
            expect(on_columns_resized).not.toHaveBeenCalled();
            expect(pending.snapshot().pendingColumns?.[0]?.viewerWidth).toBeUndefined();
            // No draft is left drawn, for the saved columns or the Pending one.
            expect(shown_widths()).toEqual(before);
        });

        it('stores no width and leaves no draft on a Pending Column when the columns change places under the drag', async () => {
            const pending = await with_pending_column({});
            const before = shown_widths();
            await act(async () => {
                callbacks().start({}, 120, 1);
                callbacks().resize({}, 160, 1);
            });
            expect(shown_widths()[1]).toEqual(['p:c1', 160]);
            // The Pending Column moves after source column 1.
            await act(async () => {
                const now = pending.snapshot();
                const moved = pending.stage_replace('session-1', now, {
                    ...now,
                    columnLayout: {
                        ...now.columnLayout!,
                        columns: [
                            { kind: 'source', sourceColumn: 0 },
                            { kind: 'source', sourceColumn: 1 },
                            { kind: 'pending', pendingColumnId: 'c1' },
                            { kind: 'source', sourceColumn: 2 },
                        ],
                    },
                })!;
                moved.commit();
                moved.notify();
            });
            expect(shown_widths().map(([id]) => id)).toEqual(['s:0', 's:1', 'p:c1', 's:2']);
            await act(async () => {
                callbacks().resize({}, 180, 1);
                callbacks().end({}, 180, 1);
            });
            expect(pending.snapshot().pendingColumns?.[0]?.viewerWidth).toBeUndefined();
            expect(shown_widths()).toEqual([before[0], before[2], before[1], before[3]]);
        });
    });

    it('notifies App when a deferred auto-fit becomes measurable', async () => {
        const on_auto_fit_sample_change = vi.fn();
        const initial = props({ on_auto_fit_sample_change });
        const GridShell = await render_grid(initial);
        const rerender = async (next: GridShellProps) => {
            await act(async () => {
                root!.render(React.createElement(GridShell, next));
            });
        };

        // Version zero is the newly mounted, still-empty loader.
        expect(on_auto_fit_sample_change).not.toHaveBeenCalled();

        grid_mock.loader_version = 1;
        await rerender(initial);
        expect(on_auto_fit_sample_change).toHaveBeenCalledOnce();

        grid_mock.loader_version = 2;
        await rerender(initial);
        expect(on_auto_fit_sample_change).toHaveBeenCalledTimes(2);

        // A pending fit can also become measurable when columns are revealed after
        // rows are already resident, without another loader version bump. Hiding all
        // columns is not itself a reason to retry an impossible measurement.
        await rerender(props({
            on_auto_fit_sample_change,
            column_projection: {
                visible_to_source: [],
                source_to_visible: [undefined, undefined, undefined],
                hidden_count: 3,
            },
        }));
        expect(on_auto_fit_sample_change).toHaveBeenCalledTimes(2);

        await rerender(props({
            on_auto_fit_sample_change,
            column_projection: {
                visible_to_source: [0, 1, 2],
                source_to_visible: [0, 1, 2],
                hidden_count: 0,
            },
        }));
        expect(on_auto_fit_sample_change).toHaveBeenCalledTimes(3);
    });

    it('exposes an imperative focus handle for the mounted Glide grid', async () => {
        const grid_focus_ref = React.createRef<GridFocusHandle | null>();
        await render_grid(props({ grid_focus_ref }));

        expect(grid_focus_ref.current?.focus()).toBe(true);
        expect(document.activeElement).toBe(
            container!.querySelector('.data-editor-stub'),
        );

        // Glide moves the live cell editor outside the grid tree into #portal.
        // It is still the grid's focus for save/rejection handoff purposes.
        const portal = document.createElement('div');
        portal.id = 'portal';
        const clip = document.createElement('div');
        clip.className = 'gdg-clip-region';
        const editor = document.createElement('textarea');
        clip.appendChild(editor);
        portal.appendChild(clip);
        document.body.appendChild(portal);
        editor.focus();
        expect(grid_focus_ref.current?.has_focus()).toBe(true);

        const unrelated = document.createElement('input');
        document.body.appendChild(unrelated);
        unrelated.focus();
        expect(grid_focus_ref.current?.has_focus()).toBe(false);
    });

    it('wraps Tab and Shift+Tab through displayed columns', async () => {
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_key_down = grid_mock.props!.onKeyDown as
            (args: Record<string, unknown>) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: {
                cell: [1, 0],
                range: { x: 1, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));

        const tab = {
            key: 'Tab',
            altKey: false,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            rawEvent: { code: 'Tab', target: document.createElement('canvas') },
            cancel: vi.fn(),
            preventDefault: vi.fn(),
        };
        await act(async () => on_key_down(tab));
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([0, 1]);
        expect(grid_mock.scroll_to).toHaveBeenLastCalledWith(0, 1);
        expect(tab.cancel).toHaveBeenCalled();
        expect(tab.preventDefault).toHaveBeenCalled();

        await act(async () => on_key_down({ ...tab, shiftKey: true }));
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([1, 0]);
    });

    it('keeps Tab focus inside the grid at the outer boundaries', async () => {
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 },
            row_count: 2,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_key_down = grid_mock.props!.onKeyDown as
            (args: Record<string, unknown>) => void;
        const select = async (cell: [number, number]) => act(async () => {
            on_selection_change({
                columns: compact([]),
                rows: compact([]),
                current: {
                    cell,
                    range: { x: cell[0], y: cell[1], width: 1, height: 1 },
                    rangeStack: [],
                },
            });
        });
        const key = (shiftKey: boolean) => ({
            key: 'Tab',
            altKey: false,
            shiftKey,
            ctrlKey: false,
            metaKey: false,
            rawEvent: { code: 'Tab', target: document.createElement('canvas') },
            cancel: vi.fn(),
            preventDefault: vi.fn(),
        });

        await select([0, 0]);
        const backward = key(true);
        await act(async () => on_key_down(backward));
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([0, 0]);
        expect(backward.cancel).toHaveBeenCalled();

        await select([1, 1]);
        const forward = key(false);
        await act(async () => on_key_down(forward));
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([1, 1]);
        expect(forward.cancel).toHaveBeenCalled();
    });

    it('restores grid focus after an edited Tab wraps to the next row', async () => {
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
        }));
        const finished = vi.fn();
        const close_overlay = await open_tracking_overlay([1, 0], 'typed', finished);
        const input = document.querySelector<HTMLInputElement>('.cell-editor-input')!;
        expect(document.activeElement).toBe(input);

        await act(async () => {
            input.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Tab',
                bubbles: true,
                cancelable: true,
            }));
        });
        expect(finished).toHaveBeenCalledWith(
            expect.objectContaining({ data: 'typed' }),
            [0, 0],
        );
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([1, 0]);

        await close_overlay();
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([0, 1]);
        expect(document.activeElement).toBe(
            container!.querySelector('.data-editor-stub'),
        );

        const on_key_down = grid_mock.props!.onKeyDown as
            (args: Record<string, unknown>) => void;
        await act(async () => on_key_down({
            key: 'Tab',
            altKey: false,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            rawEvent: { code: 'Tab', target: document.activeElement },
            cancel: vi.fn(),
            preventDefault: vi.fn(),
        }));
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([1, 1]);
    });

    it('clears display selection when projection changes without remounting editing state', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const GridShell = await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            editing_ref,
            initial_edits: { '0:2': { value: 'dirty', base: 'source-c' } },
        }));
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => {
            on_selection_change({
                columns: {},
                rows: {},
                current: {
                    cell: [1, 0],
                    range: { x: 1, y: 0, width: 1, height: 1 },
                    rangeStack: [],
                },
            });
        });

        await act(async () => {
            root!.render(React.createElement(GridShell, props({
                editing_session_held: true,
                csv_editable: true,
                editing_ref,
                initial_edits: { '0:2': { value: 'dirty', base: 'source-c' } },
                column_projection: {
                    visible_to_source: [2],
                    source_to_visible: [undefined, undefined, 0],
                    hidden_count: 2,
                },
            })));
        });

        const selection = grid_mock.props!.gridSelection as { current?: unknown };
        expect(selection.current).toBeUndefined();
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);
    });

    it('dismisses an open overlay and keeps a late finish on its original source column', async () => {
        const store = create_edit_session_store({ session_id: 'session-1' });
        const initial = props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session-1',
            edit_session: store,
        });
        const GridShell = await render_grid(initial);
        const close_overlay = await open_tracking_overlay([0, 0], 'typed');
        grid_mock.dismiss_overlay.mockClear();

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                // Display column 0 used to mean source A; it now means C.
                column_projection: {
                    visible_to_source: [2],
                    source_to_visible: [undefined, undefined, 0],
                    hidden_count: 2,
                },
            }));
        });
        expect(grid_mock.dismiss_overlay).toHaveBeenCalled();

        // Model an already-queued onFinishedEditing callback from the overlay
        // whose dismissal raced the projection commit. It must not write A's
        // text into the source column now occupying display slot 0.
        const on_cell_edited = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => on_cell_edited([0, 0], { kind: 'text', data: 'typed' }));
        expect(Object.fromEntries(store.snapshot())).toEqual({
            '0:0': { value: 'typed', base: 'source-a', formattingKnown: true },
        });

        await close_overlay();
    });

    it('dismisses and rejects an open overlay when a highlight revokes editing', async () => {
        const store = create_edit_session_store({ session_id: 'session-1' });
        const initial = props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session-1',
            edit_session: store,
        });
        const GridShell = await render_grid(initial);
        const close_overlay = await open_tracking_overlay([0, 0], 'typed');
        const pin = grid_mock.pin_rows.mock.results.at(-1)!.value as symbol;
        grid_mock.dismiss_overlay.mockClear();
        grid_mock.unpin_rows.mockClear();

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                highlight_in_flight: true,
            }));
        });

        expect(grid_mock.dismiss_overlay).toHaveBeenCalled();
        expect(grid_mock.unpin_rows).toHaveBeenCalledWith(pin);
        const on_cell_edited = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => on_cell_edited([0, 0], { kind: 'text', data: 'late' }));
        expect(store.snapshot().size).toBe(0);

        await close_overlay();
    });

    it('dismisses and rejects an overlay owned by a replaced edit session', async () => {
        const old_store = create_edit_session_store({ session_id: 'session-1' });
        const next_store = create_edit_session_store({ session_id: 'session-2' });
        const initial = props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session-1',
            edit_session: old_store,
        });
        const GridShell = await render_grid(initial);
        const close_overlay = await open_tracking_overlay([0, 0], 'typed');
        const pin = grid_mock.pin_rows.mock.results.at(-1)!.value as symbol;
        grid_mock.dismiss_overlay.mockClear();
        grid_mock.unpin_rows.mockClear();

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                edit_session_id: 'session-2',
                edit_session: next_store,
            }));
        });

        expect(grid_mock.dismiss_overlay).toHaveBeenCalled();
        expect(grid_mock.unpin_rows).toHaveBeenCalledWith(pin);
        const on_cell_edited = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => on_cell_edited([0, 0], { kind: 'text', data: 'late' }));
        expect(old_store.snapshot().size).toBe(0);
        expect(next_store.snapshot().size).toBe(0);

        await close_overlay();
    });

    it('retains display selection when a projection is recreated unchanged', async () => {
        const GridShell = await render_grid(props());
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: {},
            rows: {},
            current: {
                cell: [1, 0],
                range: { x: 1, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));

        await act(async () => root!.render(React.createElement(GridShell, props({
            column_projection: {
                visible_to_source: [0, 2],
                source_to_visible: [0, undefined, 1],
                hidden_count: 1,
            },
        }))));

        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([1, 0]);
    });

    it('retargets shortcuts when the previously focused source column is hidden', async () => {
        const on_transform_change = vi.fn();
        const GridShell = await render_grid(props({
            transform_sections: true,
            on_transform_change,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: {}, rows: {},
            current: {
                cell: [1, 0],
                range: { x: 1, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        await act(async () => root!.render(React.createElement(GridShell, props({
            transform_sections: true,
            on_transform_change,
            column_projection: {
                visible_to_source: [0],
                source_to_visible: [0, undefined, undefined],
                hidden_count: 2,
            },
        }))));
        const on_key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        on_key_down({
            key: 'A', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false,
            rawEvent: { code: 'KeyA', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        });
        expect(on_transform_change).toHaveBeenCalledWith({
            sort: [{ colIndex: 0, direction: 'asc' }],
            filters: [],
        });
    });

    it('retargets shortcuts after programmatic vim and native arrow navigation', async () => {
        const on_transform_change = vi.fn();
        await render_grid(props({
            row_count: 2,
            merges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
            transform_sections: true,
            on_transform_change,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_key_down = grid_mock.props!.onKeyDown as
            (args: Record<string, unknown>) => void;
        const key_args = (key: string, code = '') => ({
            key, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false,
            rawEvent: { code, target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        });
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([]),
            current: {
                cell: [0, 0],
                range: { x: 0, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        await act(async () => on_key_down(key_args('l', 'KeyL')));
        expect((grid_mock.props!.gridSelection as any).current.cell).toEqual([1, 0]);
        on_key_down({
            ...key_args('A', 'KeyA'), altKey: true, shiftKey: true,
        });
        expect(on_transform_change).toHaveBeenLastCalledWith({
            sort: [{ colIndex: 2, direction: 'asc' }], filters: [],
        });

        on_transform_change.mockClear();
        // Arrow keys defer to Glide (which is merge-aware natively); the moved
        // selection arrives back through onGridSelectionChange and must retarget
        // the focused column exactly like an interception used to.
        const arrow_args = key_args('ArrowRight');
        await act(async () => on_key_down(arrow_args));
        expect(arrow_args.cancel).not.toHaveBeenCalled();
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([]),
            current: {
                cell: [1, 0],
                range: { x: 1, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        on_key_down({
            ...key_args('D', 'KeyD'), altKey: true, shiftKey: true,
        });
        expect(on_transform_change).toHaveBeenLastCalledWith({
            sort: [{ colIndex: 2, direction: 'desc' }], filters: [],
        });
    });

    it('commits a live overlay to the source-keyed dirty map before hiding its column', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const on_editing_change = vi.fn();
        const GridShell = await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            editing_ref,
            on_editing_change,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => {
            on_selection_change({
                columns: {},
                rows: {},
                current: {
                    cell: [1, 0],
                    range: { x: 1, y: 0, width: 1, height: 1 },
                    rangeStack: [],
                },
            });
        });
        const clip = document.createElement('div');
        clip.className = 'gdg-clip-region';
        const input = document.createElement('input');
        input.value = 'typed but not closed';
        clip.appendChild(input);
        document.body.appendChild(clip);

        await act(async () => editing_ref.current?.commit_live_edit());
        const latest_status = on_editing_change.mock.calls.at(-1)![0];
        expect(latest_status.edits).toEqual({
            '0:2': {
                value: 'typed but not closed', base: 'source-c', formattingKnown: true,
            },
        });
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);

        await act(async () => {
            root!.render(React.createElement(GridShell, props({
                editing_session_held: true,
                csv_editable: true,
                editing_ref,
                on_editing_change,
                column_projection: {
                    visible_to_source: [],
                    source_to_visible: [undefined, undefined, undefined],
                    hidden_count: 3,
                },
            })));
        });
        expect(container!.querySelector('[role="status"]')).not.toBeNull();
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);

        await act(async () => {
            root!.render(React.createElement(GridShell, props({
                editing_session_held: true,
                csv_editable: true,
                editing_ref,
                on_editing_change,
            })));
        });
        expect(container!.querySelector('.data-editor-stub')).not.toBeNull();
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);
    });

    it('restores the last visible location after Hide all and recovery', async () => {
        const GridShell = await render_grid(props({ row_count: 200 }));
        const on_visible_region_changed = grid_mock.props!.onVisibleRegionChanged as
            (range: { x: number; y: number; width: number; height: number }) => void;
        await act(async () => on_visible_region_changed({
            x: 1,
            y: 75,
            width: 1,
            height: 10,
        }));

        await act(async () => {
            root!.render(React.createElement(GridShell, props({
                row_count: 200,
                column_projection: {
                    visible_to_source: [],
                    source_to_visible: [undefined, undefined, undefined],
                    hidden_count: 3,
                },
            })));
        });
        expect(container!.querySelector('[role="status"]')).not.toBeNull();

        await act(async () => {
            root!.render(React.createElement(GridShell, props({ row_count: 200 })));
        });
        expect(grid_mock.scroll_to).toHaveBeenCalledWith(1, 75);
    });

    it('retains an App-owned preview scroll target while all columns are hidden', async () => {
        const on_applied = vi.fn();
        const GridShell = await render_grid(props({
            row_count: 200,
            preview_mode: true,
            pending_preview_scroll: { row: 150, sequence: 1 },
            on_preview_scroll_applied: on_applied,
            column_projection: { visible_to_source: [], source_to_visible: [], hidden_count: 3 },
        }));
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();

        await act(async () => root!.render(React.createElement(GridShell, props({
            row_count: 200,
            preview_mode: true,
            pending_preview_scroll: { row: 150, sequence: 1 },
            on_preview_scroll_applied: on_applied,
        }))));
        // Glide readiness is deferred, so wait for the scroll to happen rather
        // than for a fixed delay to elapse: a loaded CI runner overruns any one
        // number, which is how this failed intermittently and only there.
        await act(async () => {
            for (let attempt = 0; attempt < 100 && !grid_mock.scroll_to.mock.calls.length; attempt++) {
                await new Promise((resolve) => window.setTimeout(resolve, 20));
            }
        });
        expect(grid_mock.scroll_to).toHaveBeenLastCalledWith(
            0, 150, 'vertical', 0, 0, { vAlign: 'start' },
        );
        expect(on_applied).toHaveBeenCalledWith(1);
    });

    it('survives a generation remount hidden, then applies only the latest row after delayed Glide readiness', async () => {
        vi.useFakeTimers();
        const on_applied = vi.fn();
        const hidden_projection = {
            visible_to_source: [], source_to_visible: [], hidden_count: 3,
        };
        const GridShell = await render_grid(props({
            row_count: 200,
            preview_mode: true,
            pending_preview_scroll: { row: 100, sequence: 1 },
            on_preview_scroll_applied: on_applied,
            column_projection: hidden_projection,
        }));

        // A snapshot refresh changes the generation key while hidden. App supplies the
        // latest sequence to the replacement GridShell.
        await act(async () => root!.render(React.createElement(GridShell, {
            ...props({
                generation: 2,
                row_count: 200,
                preview_mode: true,
                pending_preview_scroll: { row: 150, sequence: 2 },
                on_preview_scroll_applied: on_applied,
                column_projection: hidden_projection,
            }),
            key: 'generation-2',
        })));
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();

        grid_mock.get_bounds
            .mockReturnValueOnce(undefined)
            .mockReturnValueOnce(undefined)
            .mockReturnValue({ x: 30, y: 10, width: 100, height: 36 });
        await act(async () => root!.render(React.createElement(GridShell, {
            ...props({
                generation: 2,
                row_count: 200,
                preview_mode: true,
                pending_preview_scroll: { row: 150, sequence: 2 },
                on_preview_scroll_applied: on_applied,
            }),
            key: 'generation-2',
        })));
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(32);
        });
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(16);
        });
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(16);
        });
        expect(grid_mock.scroll_to).toHaveBeenCalledOnce();
        expect(grid_mock.scroll_to).toHaveBeenCalledWith(
            0, 150, 'vertical', 0, 0, { vAlign: 'start' },
        );
        expect(on_applied).toHaveBeenCalledOnce();
        expect(on_applied).toHaveBeenCalledWith(2);
        await act(async () => {
            await vi.runAllTimersAsync();
        });
        expect(grid_mock.scroll_to).toHaveBeenCalledOnce();
    });

    it('restores the last visible preview row through hidden meta reload without a row-zero echo', async () => {
        vi.useFakeTimers();
        const on_applied = vi.fn();
        const on_visible_row = vi.fn();
        const hidden_projection = {
            visible_to_source: [], source_to_visible: [], hidden_count: 3,
        };
        const GridShell = await render_grid(props({
            row_count: 200,
            preview_mode: true,
            on_preview_visible_row_change: on_visible_row,
        }));
        const on_visible_region_changed = grid_mock.props!.onVisibleRegionChanged as
            (range: { x: number; y: number; width: number; height: number }) => void;
        await act(async () => on_visible_region_changed({
            x: 0, y: 75, width: 1, height: 10,
        }));
        expect(on_visible_row).toHaveBeenCalledWith(75);
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'visibleRowChanged', row: 75,
        });

        await act(async () => root!.render(React.createElement(GridShell, props({
            row_count: 200,
            preview_mode: true,
            on_preview_visible_row_change: on_visible_row,
            column_projection: hidden_projection,
        }))));
        await act(async () => root!.render(React.createElement(GridShell, {
            ...props({
                generation: 2,
                row_count: 200,
                preview_mode: true,
                pending_preview_scroll: { row: 75, sequence: 1 },
                on_preview_scroll_applied: on_applied,
                on_preview_visible_row_change: on_visible_row,
                column_projection: hidden_projection,
            }),
            key: 'preview-generation-2',
        })));

        grid_mock.post_message.mockClear();
        on_visible_row.mockClear();
        grid_mock.get_bounds
            .mockReturnValueOnce(undefined)
            .mockReturnValueOnce(undefined)
            .mockReturnValue({ x: 30, y: 10, width: 100, height: 36 });
        await act(async () => root!.render(React.createElement(GridShell, {
            ...props({
                generation: 2,
                row_count: 200,
                preview_mode: true,
                pending_preview_scroll: { row: 75, sequence: 1 },
                on_preview_scroll_applied: on_applied,
                on_preview_visible_row_change: on_visible_row,
            }),
            key: 'preview-generation-2',
        })));
        const initial_after_show = grid_mock.props!.onVisibleRegionChanged as
            (range: { x: number; y: number; width: number; height: number }) => void;
        await act(async () => initial_after_show({
            x: 0, y: 0, width: 1, height: 10,
        }));
        expect(grid_mock.post_message).not.toHaveBeenCalledWith({
            type: 'visibleRowChanged', row: 0,
        });
        expect(on_visible_row).not.toHaveBeenCalledWith(0);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(32);
            await vi.advanceTimersByTimeAsync(16);
            await vi.advanceTimersByTimeAsync(16);
        });
        expect(grid_mock.scroll_to).toHaveBeenCalledOnce();
        expect(grid_mock.scroll_to).toHaveBeenCalledWith(
            0, 75, 'vertical', 0, 0, { vAlign: 'start' },
        );
        expect(on_applied).toHaveBeenCalledOnce();
        expect(on_applied).toHaveBeenCalledWith(1);

        // App clears the acknowledged sequence before Glide may report the final
        // viewport. That matching callback is part of the programmatic restore,
        // not a user scroll, so it must not echo the target row to the host either.
        await act(async () => root!.render(React.createElement(GridShell, {
            ...props({
                generation: 2,
                row_count: 200,
                preview_mode: true,
                on_preview_scroll_applied: on_applied,
                on_preview_visible_row_change: on_visible_row,
            }),
            key: 'preview-generation-2',
        })));
        const confirmed_region = grid_mock.props!.onVisibleRegionChanged as
            (range: { x: number; y: number; width: number; height: number }) => void;
        await act(async () => confirmed_region({
            x: 0, y: 75, width: 1, height: 10,
        }));
        await act(async () => vi.runAllTimersAsync());
        expect(grid_mock.scroll_to).toHaveBeenCalledOnce();
        expect(grid_mock.post_message).not.toHaveBeenCalledWith({
            type: 'visibleRowChanged', row: 0,
        });
        expect(grid_mock.post_message).not.toHaveBeenCalledWith({
            type: 'visibleRowChanged', row: 75,
        });
    });

    it('header clicks only update focus and preserve Glide multi-column selection', async () => {
        await render_grid(props());
        const selection = { columns: { native: 'multi' }, rows: {} };
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (value: unknown) => void;
        await act(async () => on_selection_change(selection));
        const before = grid_mock.props!.gridSelection;
        const on_header_clicked = grid_mock.props!.onHeaderClicked as (column: number) => void;
        await act(async () => on_header_clicked(1));
        expect(grid_mock.props!.gridSelection).toBe(before);
    });

    it('maps header menus and shortcuts from displayed columns to source columns', async () => {
        const on_transform_change = vi.fn();
        const on_open_filter = vi.fn();
        const on_hide_column = vi.fn();
        await render_grid(props({
            transform_state: { sort: [{ colIndex: 0, direction: 'desc' }], filters: [] },
            transform_sections: true,
            on_transform_change,
            on_open_filter,
            on_hide_column,
        }));
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(1, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        expect(document.body.textContent).toContain('Copy column');
        expect(document.body.textContent).toContain('Add ascending to sort');
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent?.includes('Sort ascending'))!.click());
        expect(on_transform_change).toHaveBeenCalledWith({
            sort: [{ colIndex: 2, direction: 'asc' }],
            filters: [],
        });

        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: {},
            rows: {},
            current: {
                cell: [1, 0],
                range: { x: 1, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        on_transform_change.mockClear();
        const on_key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        on_key_down({
            key: 'A', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false,
            rawEvent: { code: 'KeyA', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        });
        expect(on_transform_change).toHaveBeenCalledWith({
            sort: [{ colIndex: 2, direction: 'asc' }],
            filters: [],
        });
        on_key_down({
            key: 'F', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false,
            rawEvent: { code: 'KeyF', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        });
        expect(on_open_filter).toHaveBeenCalledWith(
            2,
            { left: 30, top: 46 },
            expect.any(Function),
        );
        expect(on_hide_column).not.toHaveBeenCalled();
    });

    it('focuses the Columns trigger after keyboard-hiding the final visible header', async () => {
        const GridShell = await render_grid(props({
            column_projection: {
                visible_to_source: [2],
                source_to_visible: [undefined, undefined, 0],
                hidden_count: 2,
            },
        }));
        const columns_trigger = document.createElement('button');
        columns_trigger.textContent = 'Columns';
        document.body.appendChild(columns_trigger);
        const hidden_props = props({
            column_projection: {
                visible_to_source: [],
                source_to_visible: [undefined, undefined, undefined],
                hidden_count: 3,
            },
        });
        const on_hide_column = vi.fn(() => {
            root!.render(React.createElement(GridShell, hidden_props));
        });
        const on_focus_columns = vi.fn(() => columns_trigger.focus());
        await act(async () => root!.render(React.createElement(GridShell, props({
            column_projection: {
                visible_to_source: [2],
                source_to_visible: [undefined, undefined, 0],
                hidden_count: 2,
            },
            on_hide_column,
            on_focus_columns,
        }))));

        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(0, {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        const hide = Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Hide column') as HTMLButtonElement;
        await act(async () => {
            hide.focus();
            hide.dispatchEvent(new MouseEvent('click', {
                bubbles: true,
                cancelable: true,
                detail: 0,
            }));
            await new Promise((resolve) => window.setTimeout(resolve, 0));
        });

        expect(on_hide_column).toHaveBeenCalledWith(2);
        expect(container!.querySelector('[role="status"]')).not.toBeNull();
        expect(on_focus_columns).toHaveBeenCalledOnce();
        expect(document.activeElement).toBe(columns_trigger);
        expect(grid_mock.focus).not.toHaveBeenCalled();
    });

    it('stops a Parquet or .dta copy at the copy budget by the bytes it writes', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        // Sol's probe: rows sharing one long value keep a tiny estimate, so the
        // row cap allows every row; 9 rows of 5 MB are 45 MB of text.
        const long = 'k'.repeat(5_000_000);
        grid_mock.get_row.mockImplementation(((_row?: number) => [
            { raw: long, formatted: long, bold: false, italic: false },
            { raw: 'b', formatted: 'b', bold: false, italic: false },
            { raw: 'c', formatted: 'c', bold: false, italic: false },
        ]) as any);
        const measured = { ...props().sheet_meta, rowCount: 9, sourceRowCount: 9, estimatedRowBytes: 8, pagedByMeasuredText: true as const };
        await render_grid(props({ row_count: 9, sheet_meta: measured }));
        // Row 7 is the blank stand-in for a withheld row; it is past the budget here.
        grid_mock.withheld_rows = new Set([7]);
        const copy_rows = async (rows: number[]) => {
            await act(async () => (grid_mock.props!.onGridSelectionChange as (selection: unknown) => void)({
                columns: compact([]), rows: compact(rows),
            }));
            await act(async () => (grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void)({
                key: 'C', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false,
                rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
                cancel: vi.fn(), preventDefault: vi.fn(),
            }));
        };
        await copy_rows([0, 1, 2, 3, 4, 5, 6, 7, 8]);
        const copied = write_text.mock.calls.at(-1)?.[0] as string;
        expect(copied.split('\n')).toHaveLength(6);
        expect(copied.length).toBeLessThanOrEqual(32 * 1024 * 1024);
        expect(grid_mock.post_message).toHaveBeenLastCalledWith({
            type: 'showWarning',
            message: 'Copied data was clipped: only the first 6 rows of the selection were copied (copy limit).',
        });
        // A copy that takes the withheld row in says it was copied blank.
        await copy_rows([7, 8]);
        expect(grid_mock.post_message).toHaveBeenLastCalledWith({
            type: 'showWarning',
            message: 'Copied data was clipped: rows too large to display were copied blank.',
        });
    });

    it('writes a copy whose HTML would pass its budget as plain text, and says so in the warning', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        const write = vi.fn(async (_items: unknown[]) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text, write } });
        vi.stubGlobal('ClipboardItem', class { constructor(readonly items: unknown) {} });
        // Sol's review case: text full of ampersands escapes to five times its size.
        const amps = '&'.repeat(5_000_000);
        grid_mock.get_row.mockImplementation(((_row?: number) => [
            { raw: amps, formatted: amps, bold: false, italic: false },
            null,
            null,
        ]) as any);
        const measured = { ...props().sheet_meta, rowCount: 9, sourceRowCount: 9, estimatedRowBytes: 8, pagedByMeasuredText: true as const };
        await render_grid(props({ row_count: 9, sheet_meta: measured }));
        await act(async () => (grid_mock.props!.onGridSelectionChange as (selection: unknown) => void)({
            columns: compact([]), rows: compact([0, 1, 2, 3, 4, 5, 6, 7, 8]),
        }));
        await act(async () => (grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void)({
            key: 'C', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false,
            rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        }));
        // Text only: no HTML flavor was built or written.
        expect(write).not.toHaveBeenCalled();
        expect((write_text.mock.calls.at(-1)?.[0] as string).split('\n')).toHaveLength(6);
        vi.unstubAllGlobals();
        expect(grid_mock.post_message).toHaveBeenLastCalledWith({
            type: 'showWarning',
            message: 'Copied data was clipped: only the first 6 rows of the selection were copied (copy limit); '
                + 'it was copied as plain text only, too large to carry formatting.',
        });
    });

    it('copies CSV and workbook rows past the byte budget as before', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        const long = 'k'.repeat(5_000_000);
        grid_mock.get_row.mockImplementation(((_row?: number) => [
            { raw: long, formatted: long, bold: false, italic: false },
            null,
            null,
        ]) as any);
        await render_grid(props({ row_count: 9, sheet_meta: { ...props().sheet_meta, rowCount: 9, sourceRowCount: 9 } }));
        await act(async () => (grid_mock.props!.onGridSelectionChange as (selection: unknown) => void)({
            columns: compact([]), rows: compact([0, 1, 2, 3, 4, 5, 6, 7, 8]),
        }));
        await act(async () => (grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void)({
            key: 'C', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false,
            rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        }));
        expect((write_text.mock.calls.at(-1)?.[0] as string).split('\n')).toHaveLength(9);
        expect(grid_mock.post_message).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'showWarning' }));
    });

    it('copies a projected source column with its visible header title', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        await render_grid(props());
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(1, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy column')!.click());
        expect(write_text).toHaveBeenCalledWith('C name\nsource-c');
    });

    it('copies a pending Header Row rename before save', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        grid_mock.source_row_for_display = (row) => row + 1;
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            initial_edits: { '0:2': { value: 'Pending C', base: 'C name' } },
            sheet_meta: {
                ...props().sheet_meta,
                sourceRowCount: 2,
                columnHeaderEditTexts: ['A name', 'B name', 'C name'],
                columnHeaderEditable: [true, true, true],
                excelFirstRowHeader: {
                    mode: 'on', detected: true, active: true, available: true, sourceRow: 0,
                },
            },
        }));
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(1, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy column')!.click());

        expect(write_text).toHaveBeenCalledWith('Pending C\nsource-c');
    });

    it('opens a repeat column rename from the pending value', async () => {
        grid_mock.source_row_for_display = (row) => row + 1;
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            initial_edits: { '0:2': { value: 'Pending C', base: 'C name' } },
            sheet_meta: {
                ...props().sheet_meta,
                sourceRowCount: 2,
                columnHeaderEditTexts: ['A name', 'B name', 'C name'],
                columnHeaderEditable: [true, true, true],
                excelFirstRowHeader: {
                    mode: 'on', detected: true, active: true, available: true, sourceRow: 0,
                },
            },
        }));
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(1, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Rename column…')!.click());

        const input = document.querySelector('#rename-column-name') as HTMLInputElement;
        expect(input.value).toBe('Pending C');
        await act(async () => set_input_value(input, '  Final\t  C  '));
        await act(async () => button('Rename').click());

        await act(async () => on_header_context_menu(1, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        await act(async () => button('Rename column…').click());
        const repeated = document.querySelector('#rename-column-name') as HTMLInputElement;
        expect(repeated.value).toBe('Final C');
        await act(async () => set_input_value(repeated, '  Final   C  '));
        expect(button('Rename').disabled).toBe(true);
    });

    it('refuses a name another column gave up in an unsaved rename, but lets a column take its own back', async () => {
        grid_mock.source_row_for_display = (row) => row + 1;
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            initial_edits: {
                '0:0': { value: 'Renamed A', base: 'A name' },
                '0:2': { value: 'Pending C', base: 'C name' },
            },
            sheet_meta: {
                ...props().sheet_meta,
                sourceRowCount: 2,
                columnNames: ['A name', 'B name', 'C name'],
                columnHeaderEditTexts: ['A name', 'B name', 'C name'],
                columnHeaderEditable: [true, true, true],
                excelFirstRowHeader: {
                    mode: 'on', detected: true, active: true, available: true, sourceRow: 0,
                },
            },
        }));
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(1, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        await act(async () => button('Rename column…').click());
        const input = document.querySelector('#rename-column-name') as HTMLInputElement;
        expect(input.value).toBe('Pending C');
        await act(async () => set_input_value(input, 'a NAME'));
        expect(document.body.textContent).toContain(
            'Another column on this sheet was named A name until an unsaved rename. Save first, or choose another name.');
        expect(button('Rename').disabled).toBe(true);
        await act(async () => set_input_value(input, 'C name'));
        expect(document.body.textContent).not.toContain('until an unsaved rename');
        expect(button('Rename').disabled).toBe(false);
    });

    it('says why a Rename column opened before App paused edits is refused', async () => {
        grid_mock.source_row_for_display = (row) => row + 1;
        const store = create_edit_session_store({ session_id: 'session' });
        const initial = props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            edit_session_id: 'session',
            edit_session: store,
            sheet_meta: {
                ...props().sheet_meta,
                sourceRowCount: 2,
                columnHeaderEditTexts: ['A name', 'B name', 'C name'],
                columnHeaderEditable: [true, true, true],
                excelFirstRowHeader: {
                    mode: 'on', detected: true, active: true, available: true, sourceRow: 0,
                },
            },
        });
        const GridShell = await render_grid(initial);
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(1, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        await act(async () => button('Rename column…').click());
        const on_edit_paused_gesture = vi.fn();
        // The window says it no longer matches its file while the dialog is open.
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                edits_paused: true,
                on_edit_paused_gesture,
            }));
        });
        const input = document.querySelector('#rename-column-name') as HTMLInputElement;
        await act(async () => set_input_value(input, 'Renamed'));
        await act(async () => button('Rename').click());

        expect(on_edit_paused_gesture).toHaveBeenCalledTimes(1);
        expect([...store.snapshot()]).toEqual([]);
    });

    it('copies a committed dirty edit instead of the resident source value', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            initial_edits: { '0:2': { value: 'edited-c', base: 'source-c' } },
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy cell')!.click());
        expect(write_text).toHaveBeenCalledWith('edited-c');
    });

    it('copies the still-open editor value ahead of dirty and source values', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            initial_edits: { '0:2': { value: 'dirty-c', base: 'source-c' } },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([]),
            current: {
                cell: [1, 0],
                range: { x: 1, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        const clip = document.createElement('div');
        clip.className = 'gdg-clip-region';
        const input = document.createElement('input');
        input.value = 'live-c';
        clip.appendChild(input);
        document.body.appendChild(clip);
        const on_key_down = grid_mock.props!.onKeyDown as
            (args: Record<string, unknown>) => void;
        await act(async () => on_key_down({
            key: 'c', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
            rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        }));
        expect(write_text).toHaveBeenCalledWith('live-c');
    });

    it('copies source-keyed edits through a projection with a hidden leading column', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            initial_edits: { '0:2': { value: 'projected-edit', base: 'source-c' } },
            column_projection: {
                visible_to_source: [1, 2],
                source_to_visible: [undefined, 0, 1],
                hidden_count: 1,
            },
        }));
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(1, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy column')!.click());
        expect(write_text).toHaveBeenCalledWith('C name\nprojected-edit');
    });

    it('keeps dirty-only nonresident rows blank and warns during copy', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        grid_mock.get_row.mockReturnValue(undefined);
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            initial_edits: { '0:2': { value: 'known-dirty', base: 'source-c' } },
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy cell')!.click());
        expect(write_text).toHaveBeenCalledWith('');
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringMatching(/loaded range/),
        });
    });

    it('copies a pending formula as its anchors render, not its stored text', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        const sheet_meta = props().sheet_meta;
        // `=A3` was written while appended rows a1 (row 2) and a2 (row 3) were
        // pending, anchored to a2; a1 has since been discarded, so a2 is row 2.
        const formula_anchor_workbook = webview_formula_workbook(true, [sheet_meta], () => ({
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            appendedRows: [{ id: 'a2', cells: {}, formatTemplateId: 't', createdOrder: 2 }],
        }));
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            formula_anchor_workbook,
            initial_edits: { '0:2': {
                value: '=A3',
                base: 'source-c',
                formulaAnchors: { references: [{
                    start: 1,
                    end: 3,
                    corners: [{
                        row: { kind: 'identity', row: { kind: 'pending', pendingRowId: 'a2' } },
                        column: { kind: 'identity', column: { kind: 'source', sourceColumn: 0 } },
                    }],
                }] },
            } },
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy cell')!.click());
        expect(write_text).toHaveBeenCalledWith('=A2');
    });

    it('guards keyboard header copy with projected source order and headers', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        await render_grid(props());
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([0, 1]), rows: compact([]),
        }));
        const cancel = vi.fn();
        const prevent_default = vi.fn();
        const on_key_down = grid_mock.props!.onKeyDown as
            (args: Record<string, unknown>) => void;
        await act(async () => on_key_down({
            key: 'c', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
            rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
            cancel, preventDefault: prevent_default,
        }));
        expect(cancel).toHaveBeenCalledOnce();
        expect(prevent_default).toHaveBeenCalledOnce();
        expect(write_text).toHaveBeenCalledWith('A name\tC name\nsource-a\tsource-c');
    });

    it('guards noncontiguous row copy and warns for nonresident rows', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        grid_mock.get_row.mockImplementation((row?: number) => row === 0
            ? [
                { raw: 'r0-a', formatted: 'r0-a', bold: false, italic: false },
                null,
                { raw: 'r0-c', formatted: 'r0-c', bold: false, italic: false },
            ] as any
            : undefined);
        await render_grid(props({ row_count: 3 }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([0, 2]),
        }));
        const on_key_down = grid_mock.props!.onKeyDown as
            (args: Record<string, unknown>) => void;
        await act(async () => on_key_down({
            key: 'C', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false,
            rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        }));
        expect(write_text).toHaveBeenCalledWith('r0-a\tr0-c\n\t');
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringMatching(/loaded range/),
        });
    });

    it('draws acknowledged source-indexed sort glyphs after normal header content', async () => {
        await render_grid(props({
            transform_state: {
                sort: [
                    { colIndex: 0, direction: 'asc' },
                    { colIndex: 2, direction: 'desc' },
                ],
                filters: [],
            },
        }));
        const draw_header = grid_mock.props!.drawHeader as Function;
        const draw_content = vi.fn();
        const ctx = {
            save: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
            moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(), fill: vi.fn(),
            arc: vi.fn(), fillText: vi.fn(), restore: vi.fn(),
        } as unknown as CanvasRenderingContext2D;
        draw_header({
            ctx,
            columnIndex: 1,
            rect: { x: 0, y: 0, width: 100, height: 36 },
            theme: { textHeader: '#fff', bgHeader: '#222', bgCell: '#111', fontFamily: 'sans' },
        }, draw_content);
        expect(draw_content).toHaveBeenCalledOnce();
        expect(ctx.fillText).toHaveBeenCalledWith('2', expect.any(Number), expect.any(Number));
    });

    it('opens row-marker actions instead of cell actions', async () => {
        await render_grid(props({ row_count: 4, transform_sections: true }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, 3], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 96, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).toEqual(expect.arrayContaining(['Copy row', 'Hide row']));
        expect(menu_button_labels()).not.toContain('Use row as header');
        expect(menu_button_labels()).not.toContain('Copy cell');
    });

    it('closes a pending-row menu across topology changes', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-a', 'pending-b'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            transform_sections: true,
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, 1], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 48, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).toContain('Remove pending row');

        // Replacing the source tail shifts pending-a from display row 1 to 0;
        // pending-b now occupies the coordinate the menu originally received.
        await act(async () => {
            pending.replace_tail_removals('session', [{
                appendHistoryId: 'saved-tail',
                sourceRow: 0,
                savedFingerprint: 'fingerprint',
                savedRow: { cells: {}, format: { kind: 'none' } },
            }]);
        });
        expect(menu_button_labels()).not.toContain('Remove pending row');
        expect(pending.snapshot().appendedRows.map((row) => row.id))
            .toEqual(['pending-a', 'pending-b']);
    });

    it('offers both structural actions for a replacement row', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-a'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        pending.replace_tail_removals('session', [{
            appendHistoryId: 'saved-tail',
            sourceRow: 0,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: {}, format: { kind: 'none' } },
        }]);
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            transform_sections: true,
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 24, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));

        expect(menu_button_labels()).toEqual(expect.arrayContaining([
            'Remove pending row',
            'Cancel row removal',
        ]));
    });

    it('promotes the clicked Excel row from the row-marker menu', async () => {
        const on_promote_row_to_header = vi.fn();
        const base = props();
        await render_grid(props({
            row_count: 4,
            sheet_meta: {
                ...base.sheet_meta,
                rowCount: 4,
                sourceRowCount: 4,
                excelFirstRowHeader: {
                    mode: 'off', detected: false, active: false, available: true,
                },
            },
            transform_sections: true,
            can_promote_row_to_header: true,
            on_promote_row_to_header,
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, 2], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 72, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));

        const action = Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Use row as header')!;
        await act(async () => action.click());

        expect(on_promote_row_to_header).toHaveBeenCalledWith(2);
    });

    it('omits row promotion while sorting changes the meaning of rows above', async () => {
        const base = props();
        await render_grid(props({
            row_count: 4,
            sheet_meta: {
                ...base.sheet_meta,
                rowCount: 4,
                sourceRowCount: 4,
                excelFirstRowHeader: {
                    mode: 'off', detected: false, active: false, available: true,
                },
            },
            transform_sections: true,
            transform_state: {
                sort: [{ colIndex: 0, direction: 'asc' }],
                filters: [],
            },
            can_promote_row_to_header: true,
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, 2], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 72, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));

        expect(menu_button_labels()).not.toContain('Use row as header');
    });

    // Hiding rows is a transform like any other, so the editing session no longer withholds
    // it: the host admits it from the panel that owns the session. Preview keeps its
    // refusal, because natural source order is a trust boundary there.
    async function open_row_marker_menu(overrides: Partial<GridShellProps>) {
        await render_grid(props({
            row_count: 4,
            sheet_meta: { ...props().sheet_meta, rowCount: 4, sourceRowCount: 4 },
            transform_sections: true,
            ...overrides,
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, 2], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 72, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
    }

    it('offers hiding rows from the row-marker menu while a session is held', async () => {
        await open_row_marker_menu({ editing_session_held: true, csv_editable: true });
        expect(menu_button_labels()).toContain('Hide row');
    });

    it('refuses hiding rows from the row-marker menu in preview mode', async () => {
        await open_row_marker_menu({ preview_mode: true });
        expect(menu_button_labels()).not.toContain('Hide row');
    });

    it('offers hiding rows from the cell menu while a session is held but not in preview', async () => {
        const select_row_2 = async () => {
            const on_selection_change = grid_mock.props!.onGridSelectionChange as
                (selection: unknown) => void;
            await act(async () => on_selection_change({
                columns: compact([]),
                rows: compact([2]),
            }));
        };
        // Hide row lives in the cell menu's Hide submenu, so the submenu has to be
        // opened before its labels are readable.
        const open_cell_hide_submenu = async () => {
            const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
                (cell: [number, number], event: Record<string, unknown>) => void;
            await act(async () => on_cell_context_menu([0, 2], {
                preventDefault: vi.fn(),
                bounds: { x: 0, y: 72, width: 100, height: 24 },
                localEventX: 10,
                localEventY: 10,
            }));
            const hide = Array.from(document.querySelectorAll('button'))
                .find((button) => button.textContent === 'Hide›');
            if (hide) await act(async () => hide.click());
        };

        await render_grid(props({
            row_count: 4,
            sheet_meta: { ...props().sheet_meta, rowCount: 4, sourceRowCount: 4 },
            transform_sections: true,
            editing_session_held: true,
            csv_editable: true,
        }));
        await select_row_2();
        await open_cell_hide_submenu();
        expect(menu_button_labels()).toContain('Hide row');

        act(() => root!.unmount());
        root = null;
        container?.remove();
        document.body.innerHTML = '';
        await render_grid(props({
            row_count: 4,
            sheet_meta: { ...props().sheet_meta, rowCount: 4, sourceRowCount: 4 },
            transform_sections: true,
            preview_mode: true,
        }));
        await select_row_2();
        await open_cell_hide_submenu();
        expect(menu_button_labels()).not.toContain('Hide row');
    });

    it('omits row promotion under an edit-mode sort', async () => {
        // `transform_state` is no longer emptied while a session is held, so this restriction —
        // promoting a row hides the rows above it, which only means anything in
        // natural order — now actually sees the sort a user installed while editing.
        const base = props();
        await open_row_marker_menu({
            sheet_meta: {
                ...base.sheet_meta,
                rowCount: 4,
                sourceRowCount: 4,
                excelFirstRowHeader: {
                    mode: 'off', detected: false, active: false, available: true,
                },
            },
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
            can_promote_row_to_header: true,
            editing_session_held: true,
            csv_editable: true,
        });
        expect(menu_button_labels()).not.toContain('Use row as header');
    });

    describe('while a sort or filter is in flight', () => {
        const sorted: SheetTransformState = { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] };
        const unsorted: SheetTransformState = { sort: [], filters: [] };
        const header_meta = () => ({
            ...props().sheet_meta,
            rowCount: 4,
            sourceRowCount: 4,
            excelFirstRowHeader: {
                mode: 'off' as const, detected: false, active: false, available: true,
            },
        });
        const item = (label: string) => Array.from(document.querySelectorAll('button'))
            .find((button) => button.querySelector('.context-menu-label')?.textContent === label);

        it('offers row promotion by the rules being installed, disabled until they land', async () => {
            await open_row_marker_menu({
                sheet_meta: header_meta(),
                transform_state: sorted,
                transform_pending: true,
                pending_transform_target: unsorted,
                can_promote_row_to_header: true,
            });
            expect(item('Use row as header')?.getAttribute('aria-disabled')).toBe('true');
            const hide = item('Hide row')!;
            expect(hide.getAttribute('aria-disabled')).toBe('true');
            expect(hide.getAttribute('aria-description')).toBe('Wait for the current change to finish.');
        });

        it('omits row promotion when the rules being installed sort the rows', async () => {
            await open_row_marker_menu({
                sheet_meta: header_meta(),
                transform_state: unsorted,
                transform_pending: true,
                pending_transform_target: sorted,
                can_promote_row_to_header: true,
            });
            expect(item('Use row as header')).toBeUndefined();
            expect(item('Hide row')?.getAttribute('aria-disabled')).toBe('true');
        });

        it('disables row promotion while another sheet\'s transform is in flight', async () => {
            await open_row_marker_menu({
                sheet_meta: header_meta(),
                can_promote_row_to_header: true,
                promote_row_to_header_waits: true,
            });
            expect(item('Use row as header')?.getAttribute('aria-disabled')).toBe('true');
            expect(item('Hide row')?.getAttribute('aria-disabled')).toBeNull();
        });

        it('offers a column\'s sort items by the sort being installed', async () => {
            await render_grid(props({ transform_sections: true, transform_state: unsorted, transform_pending: true, pending_transform_target: sorted }));
            const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
                (column: number, event: Record<string, unknown>) => void;
            await act(async () => on_header_context_menu(0, {
                preventDefault: vi.fn(),
                bounds: { x: 0, y: 0, width: 100, height: 36 },
                localEventX: 20,
                localEventY: 10,
            }));
            expect(item('Clear sort on this column')?.getAttribute('aria-disabled')).toBe('true');
            expect(item('Clear all sorts')?.getAttribute('aria-disabled')).toBe('true');
        });

        it('keeps a column\'s sort and filter items enabled while the person\'s own request is in flight, built from the rules asked for', async () => {
            const filter = {
                id: 'f1', colIndex: 1, operator: 'contains' as const,
                value: 'z', caseSensitive: false, enabled: true,
            };
            const on_transform_change = vi.fn();
            await render_grid(props({
                transform_sections: true,
                transform_state: unsorted,
                transform_pending: true,
                transform_choice_pending: false,
                pending_transform_target: { ...sorted, filters: [filter] },
                on_transform_change,
            }));
            const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
                (column: number, event: Record<string, unknown>) => void;
            await act(async () => on_header_context_menu(0, {
                preventDefault: vi.fn(),
                bounds: { x: 0, y: 0, width: 100, height: 36 },
                localEventX: 20,
                localEventY: 10,
            }));
            expect(item('Clear all sorts')?.getAttribute('aria-disabled')).toBeNull();
            await act(async () => item('Clear all filters')!.click());
            // The sort asked for is kept: the new choice is composed onto it.
            expect(on_transform_change).toHaveBeenCalledWith({ ...sorted, filters: [] });
        });
    });

    it('copies a huge row selection from the row menu, reading no more rows than the copy cap', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        grid_mock.get_row.mockImplementation(((row: number) => [
            { raw: `r${row}`, formatted: `r${row}`, bold: false, italic: false },
            null,
            { raw: 'c', formatted: 'c', bold: false, italic: false },
        ]) as any);
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 300_000, sourceRowCount: 300_000 },
            row_count: 300_000,
        }));
        // A selection of every row but the last that refuses to be listed
        // index by index.
        const refuse = () => {
            throw new Error('expanded the row selection index by index');
        };
        const rows = {
            length: 299_999,
            toRanges: () => [[0, 299_999]] as [number, number][],
            hasIndex: (index: number) => index >= 0 && index < 299_999,
            first: () => 0,
            last: () => 299_998,
            toArray: refuse,
            [Symbol.iterator]: refuse,
            equals: (other: unknown) => other === rows,
        };
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact([]), rows }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, 2], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 72, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        grid_mock.get_row.mockClear();
        copy_rows_pulled.count = 0;
        // Collecting the rows one by one (into a set, then sorting them) is
        // the walk the copy no longer makes: count what goes into sets.
        const set_add = vi.spyOn(Set.prototype, 'add');
        onTestFinished(() => set_add.mockRestore());
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy 299999 rows')!.click());
        expect(set_add.mock.calls.length).toBeLessThan(10_000);
        set_add.mockRestore();
        const copied = write_text.mock.calls[0]?.[0] ?? '';
        const lines = copied.split('\n');
        const cap = max_copy_rows_for_columns(2, undefined, undefined, props().sheet_meta.estimatedRowBytes);
        expect(lines[0]).toBe('r0\tc');
        expect(lines).toHaveLength(cap);
        expect(grid_mock.get_row.mock.calls.length).toBeLessThanOrEqual(cap + 1);
        expect(copy_rows_pulled.count).toBeLessThanOrEqual(cap + 1);
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringMatching(/copy limit/),
        });
    });

    it('caps the rows a native copy reads at the copy limit, and refuses a cut past it', async () => {
        await render_grid(props({ row_count: 5 }));
        const limit = grid_mock.props!.maxCopyRows as number;
        // The same cap the guarded copy applies to this many columns.
        expect(limit).toBe(max_copy_rows_for_columns(2, undefined, undefined, props().sheet_meta.estimatedRowBytes));
        const limited = grid_mock.props!.onCopyRowsLimited as (event: {
            action: 'copy' | 'cut'; selected: number; copied: number;
        }) => void;
        // A clipped copy says so once, with the rows it read.
        act(() => limited({ action: 'copy', selected: 250_000, copied: limit }));
        expect(grid_mock.post_message).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'showWarning' }));
        const copied_rows = grid_mock.props!.onCopyRows as (event: {
            action: 'copy' | 'cut'; rows: { start: number; end: number }[]; columns: number[];
            copied: number; selected: number;
        }) => boolean;
        act(() => {
            copied_rows({ action: 'copy', rows: [{ start: 0, end: limit - 1 }], columns: [0, 1], copied: limit, selected: 250_000 });
        });
        expect(grid_mock.post_message).toHaveBeenLastCalledWith({
            type: 'showWarning',
            message: `Copied data was clipped: only the first ${limit.toLocaleString('en-US')} rows of the selection were copied (copy limit).`,
        });
        act(() => limited({ action: 'cut', selected: 250_000, copied: 0 }));
        expect(grid_mock.post_message).toHaveBeenLastCalledWith({
            type: 'showWarning',
            message: `Nothing was cut: 250,000 rows are more than a cut can take (${limit.toLocaleString('en-US')}). `
                + 'Select fewer rows, or copy them instead.',
        });
    });

    // Sol's cases: a row whose page is not loaded but whose layout kept its
    // source identity. A copied cell whose value an edit gives copies whole;
    // one that reads the missing-value blank (a link-only edit gives no value)
    // is said. A cut of any unloaded row is refused: pasted, its blanks would
    // overwrite the destination and clear the source.
    it('warns of a native copy only for cells read as unloaded blanks, and refuses any unloaded cut', async () => {
        const cells = create_edit_session_store({ session_id: 'session' }, {
            '2:0': { value: 'edited', base: 'source-a', valueEditOrder: 1 },
            '3:0': {
                value: 'source-a', base: 'source-a',
                link: { kind: 'external', target: 'https://a.test/' }, baseLink: null,
            },
        });
        const loaded = grid_mock.get_row.getMockImplementation()!;
        grid_mock.get_row.mockImplementation(((row?: number) => row === 2 || row === 3 ? undefined : loaded(row)) as any);
        grid_mock.source_row_for_display = (display_row: number) => display_row;
        await render_grid(props({
            row_count: 5,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            edit_session: cells,
        }));
        const copy_rows = grid_mock.props!.onCopyRows as (event: {
            action: 'copy' | 'cut'; rows: { start: number; end: number }[]; columns: number[];
            copied: number; selected: number;
        }) => boolean;
        const event = (action: 'copy' | 'cut', columns: number[], start = 1, end = 2) =>
            ({ action, rows: [{ start, end }], columns, copied: end - start + 1, selected: end - start + 1 });
        const warnings = () => grid_mock.post_message.mock.calls
            .map(([msg]) => msg as { type: string; message?: string })
            .filter((msg) => msg.type === 'showWarning')
            .map((msg) => msg.message);
        const clipped = 'Copied data was clipped: rows beyond the loaded range were blank — '
            + 'scroll through the selection to load it, then copy again.';
        const refused = 'Nothing was cut: some of the selected rows are not loaded yet. '
            + 'Scroll through the selection to load it, then cut again.';
        // The edited cell is whole: its copy says nothing. Its cut is refused.
        expect(copy_rows(event('copy', [0]))).toBe(true);
        expect(warnings()).toEqual([]);
        expect(copy_rows(event('cut', [0]))).toBe(false);
        expect(warnings()).toEqual([refused]);
        grid_mock.post_message.mockClear();
        // Its neighbour reads blank, as does a cell whose edit is a link only.
        expect(copy_rows(event('copy', [0, 1]))).toBe(true);
        expect(copy_rows(event('copy', [0], 3, 3))).toBe(true);
        expect(warnings()).toEqual([clipped, clipped]);
        grid_mock.post_message.mockClear();
        // Loaded rows copy and cut as before.
        expect(copy_rows(event('copy', [0, 1], 0, 1))).toBe(true);
        expect(copy_rows(event('cut', [0, 1], 0, 1))).toBe(true);
        expect(warnings()).toEqual([]);
    });

    // Sol's r3 case: a Parquet or .dta row withheld for its weight is held as
    // a blank stand-in, so it reads as loaded. Its native copy says it was
    // copied blank, and its native cut is refused.
    it('warns of a native copy, and refuses a native cut, of a withheld row', async () => {
        await render_grid(props({ row_count: 5 }));
        grid_mock.withheld_rows = new Set([2]);
        const copy_rows = grid_mock.props!.onCopyRows as (event: {
            action: 'copy' | 'cut'; rows: { start: number; end: number }[]; columns: number[];
            copied: number; selected: number;
        }) => boolean;
        const event = (action: 'copy' | 'cut', start: number, end: number) =>
            ({ action, rows: [{ start, end }], columns: [0, 1], copied: end - start + 1, selected: end - start + 1 });
        const warnings = () => grid_mock.post_message.mock.calls
            .map(([msg]) => msg as { type: string; message?: string })
            .filter((msg) => msg.type === 'showWarning')
            .map((msg) => msg.message);
        // Control: rows the host holds whole copy and cut as before.
        expect(copy_rows(event('copy', 0, 1))).toBe(true);
        expect(copy_rows(event('cut', 0, 1))).toBe(true);
        expect(warnings()).toEqual([]);
        expect(copy_rows(event('copy', 1, 2))).toBe(true);
        expect(copy_rows(event('cut', 1, 2))).toBe(false);
        expect(warnings()).toEqual([
            'Copied data was clipped: rows too large to display were copied blank.',
            'Nothing was cut: some of the selected rows are too large to display.',
        ]);
    });

    // A Pending Column's cell is read by its row's key, which an unloaded row
    // has only while its layout keeps its source identity.
    it('says a native copy read a Pending Column cell blank when its unloaded row lost its identity', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const before = pending.snapshot();
        pending.stage_replace('session', before, {
            ...before,
            columnLayout: {
                columns: [
                    { kind: 'source', sourceColumn: 0 },
                    { kind: 'pending', pendingColumnId: 'c1' },
                    { kind: 'source', sourceColumn: 1 },
                    { kind: 'source', sourceColumn: 2 },
                ],
                removedSourceColumns: [],
                discardedPendingColumns: [],
            },
            pendingColumns: [{
                id: 'c1', header: 'New column', cells: { 's:2': { value: 'kept' } },
                format: { kind: 'none' }, createdOrder: 1,
            }],
        })!.commit();
        const loaded = grid_mock.get_row.getMockImplementation()!;
        grid_mock.get_row.mockImplementation(((row?: number) => row === 2 ? undefined : loaded(row)) as any);
        let identity: number | undefined = 2;
        grid_mock.source_row_for_display = (display_row: number) => display_row === 2 ? identity : display_row;
        await render_grid(props({
            row_count: 5,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        const copy_rows = grid_mock.props!.onCopyRows as (event: {
            action: 'copy' | 'cut'; rows: { start: number; end: number }[]; columns: number[];
            copied: number; selected: number;
        }) => boolean;
        const copy = () => copy_rows({ action: 'copy', rows: [{ start: 2, end: 2 }], columns: [1], copied: 1, selected: 1 });
        const warned = () => grid_mock.post_message.mock.calls.some(([msg]) => (msg as { type: string }).type === 'showWarning');
        expect(copy()).toBe(true);
        expect(warned()).toBe(false);
        identity = undefined;
        expect(copy()).toBe(true);
        expect(warned()).toBe(true);
    });

    it('preserves an inside multi-row marker selection and hides its coalesced intervals', async () => {
        const on_hide_rows = vi.fn();
        await render_grid(props({
            row_count: 5,
            transform_sections: true,
            on_hide_rows,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([1, 2, 4]),
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, 2], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 72, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).toEqual(expect.arrayContaining([
            'Hide 3 rows', 'Copy 3 rows',
        ]));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Hide 3 rows')!.click());
        expect(on_hide_rows).toHaveBeenCalledWith([
            { start: 1, end: 2 },
            { start: 4, end: 4 },
        ]);
    });

    it('collapses an outside row selection and copies visible columns without headers', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        grid_mock.get_row.mockImplementation((row?: number) => [
            { raw: `r${row}-a`, formatted: `r${row}-a`, bold: false, italic: false },
            { raw: `r${row}-b`, formatted: `r${row}-b`, bold: false, italic: false },
            { raw: `r${row}-c`, formatted: `r${row}-c`, bold: false, italic: false },
        ] as any);
        await render_grid(props({ row_count: 5, transform_sections: true }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([0, 1]),
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => {
            on_cell_context_menu([-1, 3], {
                preventDefault: vi.fn(),
                bounds: { x: 0, y: 96, width: 40, height: 24 },
                localEventX: 10,
                localEventY: 10,
            });
            // Glide follows an outside marker context-menu callback synchronously
            // by trying to select the first data cell in that row.
            on_selection_change({
                columns: compact([]), rows: compact([]),
                current: {
                    cell: [0, 3],
                    range: { x: 0, y: 3, width: 1, height: 1 },
                    rangeStack: [],
                },
            });
            await Promise.resolve();
        });
        expect(menu_button_labels()).toContain('Copy row');
        expect(menu_button_labels()).not.toContain('Copy 2 rows');
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([3]);
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy row')!.click());
        expect(write_text).toHaveBeenCalledWith('r3-a\tr3-c');
    });

    it('retires the marker context guard when Glide cell selection is already active', async () => {
        await render_grid(props({ row_count: 5 }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const current = (column: number) => ({
            columns: compact([]), rows: compact([]),
            current: {
                cell: [column, 3],
                range: { x: column, y: 3, width: 1, height: 1 },
                rangeStack: [],
            },
        });
        await act(async () => on_selection_change(current(0)));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => {
            on_cell_context_menu([-1, 3], {
                preventDefault: vi.fn(),
                bounds: { x: 0, y: 96, width: 40, height: 24 },
                localEventX: 10,
                localEventY: 10,
            });
            await Promise.resolve();
        });
        // updateSelectedCell is a no-op when Glide's old current cell was already
        // [0, 3]; a later cell selection on that row must not hit a stale guard.
        await act(async () => on_selection_change(current(1)));
        expect((grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell).toEqual([1, 3]);
    });

    it('offers the row-resize strip when the pointer reaches a row border from inside the same cell', async () => {
        await render_grid(props({ row_count: 10 }));
        const on_mouse_move = grid_mock.props!.onMouseMove as
            (args: Record<string, unknown>) => void;
        // Glide reports a hover when the pointer changes cell and a move every
        // time it moves. Row 1's cell, 24 px tall, with its top at y = 60.
        const over_row_one = (local_event_y: number, buttons = 0) => ({
            kind: 'cell', location: [0, 1], buttons,
            bounds: { x: 30, y: 60, width: 100, height: 24 },
            localEventX: 10, localEventY: local_event_y,
        });
        grid_mock.row_resize_set_target.mockClear();

        // The middle of the cell: no border, no strip.
        on_mouse_move(over_row_one(12));
        expect(grid_mock.row_resize_set_target).toHaveBeenLastCalledWith(null);

        // Down to the bottom border without leaving the cell.
        on_mouse_move(over_row_one(21));
        expect(grid_mock.row_resize_set_target)
            .toHaveBeenLastCalledWith({ row: 1, boundary_y: 84, height: 24 });

        // Up to the top border: the row above is the one a drag there resizes.
        on_mouse_move(over_row_one(2));
        expect(grid_mock.row_resize_set_target)
            .toHaveBeenLastCalledWith({ row: 0, boundary_y: 60, height: 24 });

        // Back to the middle: the strip goes.
        on_mouse_move(over_row_one(12));
        expect(grid_mock.row_resize_set_target).toHaveBeenLastCalledWith(null);

        // A drag in progress owns the pointer: a move with a button down arms nothing.
        grid_mock.row_resize_set_target.mockClear();
        on_mouse_move(over_row_one(21, 1));
        expect(grid_mock.row_resize_set_target).not.toHaveBeenCalled();
    });

    it('sweeps a row-marker drag through hovered rows and back', async () => {
        await render_grid(props({ row_count: 10 }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_item_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;
        // Marker mousedown: Glide reports the clicked row before any movement.
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([2]),
        }));
        // Sweep down to row 5 (marker gutter hovers report col -1).
        await act(async () => on_item_hovered({
            kind: 'cell', location: [-1, 5], buttons: 1,
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([2, 3, 4, 5]);
        // Shrink back to row 3: rows only covered by the wider sweep drop out.
        await act(async () => on_item_hovered({
            kind: 'cell', location: [0, 3], buttons: 1,
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([2, 3]);
    });

    it('keeps a sole selected row on plain re-click and can drag from it', async () => {
        await render_grid(props({ row_count: 10 }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_item_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([2]),
        }));
        // Hover identifies the marker for the root capture handler before the
        // next pointerdown reaches Glide.
        on_item_hovered({
            kind: 'cell', location: [-1, 2], buttons: 0,
            bounds: { x: 0, y: 48, width: 40, height: 24 }, localEventY: 12,
        });
        await act(async () => container!.querySelector('.data-editor-stub')!.dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        ));
        // Glide's clickable-number behavior tries to toggle the sole row off.
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([]),
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([2]);
        await act(async () => on_item_hovered({
            kind: 'cell', location: [-1, 5], buttons: 1,
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([2, 3, 4, 5]);
    });

    it('restores a plain re-click when no prior marker hover was observed', async () => {
        vi.useFakeTimers();
        await render_grid(props({ row_count: 10 }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_cell_clicked = grid_mock.props!.onCellClicked as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([2]),
        }));
        await act(async () => {
            window.dispatchEvent(new Event('pointerup'));
            vi.runAllTimers();
        });
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([]),
        }));
        await act(async () => on_cell_clicked([-1, 2], {
            button: 0, shiftKey: false, ctrlKey: false, metaKey: false,
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([2]);
    });

    it('preserves a sole selected row across Glide touch re-click ordering', async () => {
        await render_grid(props({ row_count: 10 }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_cell_clicked = grid_mock.props!.onCellClicked as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([2]),
        }));
        // On touch, Glide invokes onCellClicked before handleSelect toggles the
        // sole selected row off.
        await act(async () => on_cell_clicked([-1, 2], {
            isTouch: true,
            isLongTouch: false,
            button: 0,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            preventDefault: vi.fn(),
        }));
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([]),
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([2]);
    });

    it('opens row actions on a marker long-press and preserves selected rows', async () => {
        await render_grid(props({ row_count: 10, transform_sections: true }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_cell_clicked = grid_mock.props!.onCellClicked as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([1, 2, 4]),
        }));
        await act(async () => on_cell_clicked([-1, 2], {
            isLongTouch: true,
            button: 0,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 72, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).toEqual(expect.arrayContaining([
            'Hide 3 rows', 'Copy 3 rows',
        ]));
        // Glide continues into its touch selection after onCellClicked; reject
        // that replacement and retain the rows targeted by the open menu.
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([1, 2]),
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([1, 2, 4]);
    });

    it('keeps cmd/ctrl-selected rows while sweeping and ignores native replacements', async () => {
        vi.useFakeTimers();
        await render_grid(props({ row_count: 10 }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_item_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;
        // Row 0 already selected; releasing that click clears its armed drag.
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([0]),
        }));
        await act(async () => {
            window.dispatchEvent(new Event('pointerup'));
            vi.runAllTimers();
        });
        // Cmd-click adds row 4 (the drag anchor) and the press stays down.
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([0, 4]),
        }));
        // Glide's native marker drag reports a bare contiguous replacement;
        // the armed sweep must ignore it rather than dropping row 0.
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([4, 5]),
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([0, 4]);
        await act(async () => on_item_hovered({
            kind: 'cell', location: [-1, 6], buttons: 1,
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([0, 4, 5, 6]);
    });

    it('ends a marker drag on pointerup so a later hover cannot resume it', async () => {
        vi.useFakeTimers();
        await render_grid(props({ row_count: 10 }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        const on_item_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([2]),
        }));
        await act(async () => {
            window.dispatchEvent(new Event('pointerup'));
            vi.runAllTimers();
        });
        await act(async () => on_item_hovered({
            kind: 'cell', location: [-1, 7], buttons: 1,
            bounds: { x: 0, y: 96, width: 40, height: 24 }, localEventY: 12,
        }));
        expect((grid_mock.props!.gridSelection as { rows: { toArray(): number[] } })
            .rows.toArray()).toEqual([2]);
    });

    it('groups cell hide/select actions into submenus and projects Hide column', async () => {
        const on_hide_column = vi.fn();
        await render_grid(props({
            transform_sections: true,
            on_hide_column,
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).toContain('Copy cell');
        expect(menu_button_labels()).toContain('Hide›');
        expect(menu_button_labels()).toContain('Select›');
        expect(menu_button_labels()).not.toContain('Select row');

        const hide = Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Hide›')!;
        await act(async () => hide.click());
        expect(menu_button_labels()).toContain('Hide row');
        expect(menu_button_labels()).toContain('Hide column');
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Hide column')!.click());
        expect(on_hide_column).toHaveBeenCalledWith(2);
    });

    it('focuses Columns after hiding the final visible column from the cell submenu', async () => {
        const GridShell = await render_grid(props());
        const columns_trigger = document.createElement('button');
        document.body.appendChild(columns_trigger);
        const hidden_props = props({
            column_projection: {
                visible_to_source: [],
                source_to_visible: [undefined, undefined, undefined],
                hidden_count: 3,
            },
        });
        const on_hide_column = vi.fn(() => {
            root!.render(React.createElement(GridShell, hidden_props));
        });
        const on_focus_columns = vi.fn(() => columns_trigger.focus());
        await act(async () => root!.render(React.createElement(GridShell, props({
            column_projection: {
                visible_to_source: [2],
                source_to_visible: [undefined, undefined, 0],
                hidden_count: 2,
            },
            on_hide_column,
            on_focus_columns,
        }))));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([0, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 40, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Hide›')!.click());
        await act(async () => {
            Array.from(document.querySelectorAll('button'))
                .find((button) => button.textContent === 'Hide column')!.click();
            await new Promise((resolve) => window.setTimeout(resolve, 0));
        });
        expect(on_hide_column).toHaveBeenCalledWith(2);
        expect(on_focus_columns).toHaveBeenCalledOnce();
        expect(document.activeElement).toBe(columns_trigger);
    });

    it('keeps select actions off the root and exposes all three in its submenu', async () => {
        await render_grid(props());
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        const root_menu = document.querySelector('[aria-label="Context menu"]')!;
        expect(root_menu.textContent).not.toContain('Select row');
        const select = Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Select›')!;
        await act(async () => select.click());
        expect(menu_button_labels()).toEqual(expect.arrayContaining([
            'Select row', 'Select column', 'Select all',
        ]));
    });

    it('evaluates an outside right-click as the projected single source cell', async () => {
        const initial = props({
            cell_highlights: { schema: 'accepted', cells: { '0:0': 'yellow' } },
        });
        const GridShell = await render_grid(initial);
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([]),
            current: {
                cell: [0, 0],
                range: { x: 0, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));

        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).not.toContain('Clear highlight');
        expect(menu_button_labels()).not.toContain('Clear highlights');
        expect(menu_button_labels()).toContain('Copy cell');
        expect(menu_button_labels()).not.toContain('Copy selection');

        await act(async () => root!.render(React.createElement(GridShell, {
            ...initial,
            cell_highlights: {
                schema: 'accepted',
                cells: { '0:0': 'yellow', '0:2': 'blue' },
            },
        })));
        expect(menu_button_labels()).toContain('Clear highlight');
        expect(menu_button_labels()).not.toContain('Clear highlights');
    });

    it('preserves an inside multi-selection and shows clear only when any cell is highlighted', async () => {
        const on_highlight_selection = vi.fn();
        const initial = props({
            row_count: 2,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 2,
                sourceRowCount: 2,
            },
            cell_highlights: { schema: 'accepted', cells: { '1:2': 'green' } },
            on_highlight_selection,
        });
        const GridShell = await render_grid(initial);
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([]),
            current: {
                cell: [0, 0],
                range: { x: 0, y: 0, width: 2, height: 1 },
                rangeStack: [],
            },
        }));

        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).not.toContain('Clear highlights');

        await act(async () => root!.render(React.createElement(GridShell, {
            ...initial,
            cell_highlights: {
                schema: 'accepted',
                cells: { '1:2': 'green', '0:2': 'pink' },
            },
        })));
        expect(menu_button_labels()).toContain('Clear highlights');
        expect(menu_button_labels()).not.toContain('Clear highlight');

        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Clear highlights')!.click());
        expect(on_highlight_selection).toHaveBeenCalledWith({
            displayRows: [{ start: 0, end: 0 }],
            sourceColumns: [0, 2],
        }, { type: 'clear' });
    });

    it('copies a preserved multi-cell range through the contextual copy action', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        await render_grid(props());
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]), rows: compact([]),
            current: {
                cell: [0, 0],
                range: { x: 0, y: 0, width: 2, height: 1 },
                rangeStack: [],
            },
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).toContain('Copy selection');
        expect(menu_button_labels()).not.toContain('Copy cell');
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy selection')!.click());
        expect(write_text).toHaveBeenCalledWith('source-a\tsource-c');
    });

    it.each([
        {
            name: 'row',
            selection: { columns: compact([]), rows: compact([0]) },
            cell: [1, 0] as [number, number],
            copied: 'source-a\tsource-c',
        },
        {
            name: 'column',
            selection: { columns: compact([1]), rows: compact([]) },
            cell: [1, 0] as [number, number],
            copied: 'C name\nsource-c',
        },
    ])('copies a preserved $name selection through Copy selection', async ({
        selection,
        cell,
        copied,
    }) => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        await render_grid(props());
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change(selection));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu(cell, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).toContain('Copy selection');
        expect(menu_button_labels()).not.toContain('Copy cell');
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy selection')!.click());
        expect(write_text).toHaveBeenCalledWith(copied);
    });

    it('redirects the corner marker toggle to a full-grid select-all and back', async () => {
        await render_grid(props({
            row_count: 2,
            sheet_meta: { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 },
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        // Glide's native corner toggle proposes a bare all-rows selection.
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([0, 1]),
        }));
        const after_select = grid_mock.props!.gridSelection as {
            current?: { range: unknown };
            rows: { length: number };
        };
        expect(after_select.current?.range).toEqual({ x: 0, y: 0, width: 2, height: 2 });
        expect(after_select.rows.length).toBe(0);

        // A second corner click, with the full rectangle already held, clears.
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([0, 1]),
        }));
        const after_clear = grid_mock.props!.gridSelection as {
            current?: unknown;
            rows: { length: number };
        };
        expect(after_clear.current).toBeUndefined();
        expect(after_clear.rows.length).toBe(0);
    });

    it('drops a cell focus request a newer one replaced while its row loaded', async () => {
        // Source row 2's page is not resident, so request 1 waits on a load.
        grid_mock.source_row_for_display = (display_row: number) => (display_row === 2 ? undefined : display_row);
        let finish_load: (loaded: boolean) => void = () => {};
        grid_mock.ensure_rows_loaded.mockImplementation(() => new Promise<boolean>((resolve) => {
            finish_load = resolve;
        }));
        const on_cell_focus_applied = vi.fn();
        const base = props({
            row_count: 3,
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            on_cell_focus_applied,
        });
        const GridShell = await render_grid({
            ...base,
            cell_focus: { sequence: 1, sheetIndex: 0, row: { kind: 'source', sourceRow: 2 }, column: { kind: 'source', sourceColumn: 0 } },
        });
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalled();
        // Request 2 lands on a loaded row at once.
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...base,
                cell_focus: { sequence: 2, sheetIndex: 0, row: { kind: 'source', sourceRow: 0 }, column: { kind: 'source', sourceColumn: 0 } },
            }));
        });
        const caret = () => (grid_mock.props!.gridSelection as { current?: { cell: [number, number] } }).current?.cell;
        expect(caret()).toEqual([0, 0]);
        grid_mock.source_row_for_display = null;
        await act(async () => { finish_load(true); });
        // Request 1's load finishing must not move the caret off request 2's cell.
        expect(caret()).toEqual([0, 0]);
        expect(on_cell_focus_applied).not.toHaveBeenCalledWith(1, true);
        expect(on_cell_focus_applied).toHaveBeenCalledWith(2, true);
    });

    it('goes to a cell once a sort being applied lands, in the sorted order', async () => {
        const on_cell_focus_applied = vi.fn();
        const base = props({
            row_count: 3,
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            on_cell_focus_applied,
            cell_focus: { sequence: 1, sheetIndex: 0, row: { kind: 'source', sourceRow: 2 }, column: { kind: 'source', sourceColumn: 0 } },
        });
        const GridShell = await render_grid({ ...base, transform_pending: true });
        // The rows are about to change places: nothing is selected or refused yet.
        expect(grid_mock.ensure_rows_loaded).not.toHaveBeenCalled();
        expect(on_cell_focus_applied).not.toHaveBeenCalled();
        grid_mock.source_row_for_display = (display_row: number) => [1, 2, 0][display_row];
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...base,
                generation: 2,
                transform_state: { sort: [{ colIndex: 0, direction: 'desc' }], filters: [] },
            }));
        });
        await vi.waitFor(() => expect(on_cell_focus_applied).toHaveBeenCalledWith(1, true));
        expect((grid_mock.props!.gridSelection as { current?: { cell: [number, number] } }).current?.cell)
            .toEqual([0, 1]);
    });

    it('asks the host where an unloaded row went under a filter, and says the cell is not there only once it is filtered out', async () => {
        for (const answer of [2, null] as const) {
            // Display row 2 is not loaded.
            grid_mock.source_row_for_display = (display_row: number) => [0, 1][display_row];
            grid_mock.post_message.mockReset();
            const on_cell_focus_applied = vi.fn();
            await render_grid(props({
                row_count: 3,
                sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 4 },
                mapping_generation: 7,
                transform_state: {
                    sort: [],
                    filters: [{ id: 'f1', colIndex: 0, operator: 'contains', value: 'x', caseSensitive: false, enabled: true }],
                },
                on_cell_focus_applied,
                cell_focus: { sequence: 1, sheetIndex: 0, row: { kind: 'source', sourceRow: 2 }, column: { kind: 'source', sourceColumn: 0 } },
            }));
            const request = grid_mock.post_message.mock.calls
                .map(([message]) => message)
                .find((message) => message?.type === 'requestSourceDisplayRows');
            expect(request?.sourceRows).toContain(2);
            expect(on_cell_focus_applied).not.toHaveBeenCalled();
            await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'sourceDisplayRows',
                requestId: request.requestId,
                sheetIndex: 0,
                generation: 1,
                mappingGeneration: 7,
                sourceRows: request.sourceRows,
                displayRows: request.sourceRows.map((row: number) => (row === 2 ? answer : row)),
            } })));
            if (answer === null) {
                await vi.waitFor(() => expect(on_cell_focus_applied).toHaveBeenCalledWith(1, false));
                expect(grid_mock.ensure_rows_loaded).not.toHaveBeenCalled();
            } else {
                await vi.waitFor(() => expect(on_cell_focus_applied).toHaveBeenCalledWith(1, true));
                expect((grid_mock.props!.gridSelection as { current?: { cell: [number, number] } }).current?.cell)
                    .toEqual([0, 2]);
            }
            act(() => root?.unmount());
            root = null;
        }
    });

    it('places a cell again in a new view that replaced the one its row was loading in', async () => {
        grid_mock.source_row_for_display = (display_row: number) => (display_row === 2 ? undefined : display_row);
        const loads: ((loaded: boolean) => void)[] = [];
        grid_mock.ensure_rows_loaded.mockImplementation(() => new Promise<boolean>((resolve) => {
            loads.push(resolve);
        }));
        const on_cell_focus_applied = vi.fn();
        const base = props({
            row_count: 3,
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            on_cell_focus_applied,
            cell_focus: { sequence: 1, sheetIndex: 0, row: { kind: 'source', sourceRow: 2 }, column: { kind: 'source', sourceColumn: 0 } },
        });
        const GridShell = await render_grid(base);
        expect(loads).toHaveLength(1);
        // A refresh empties the loader, which settles the first load as not loaded.
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...base, generation: 2 }));
        });
        await act(async () => { loads[0]!(false); });
        expect(on_cell_focus_applied).not.toHaveBeenCalled();
        expect(loads).toHaveLength(2);
        grid_mock.source_row_for_display = null;
        await act(async () => { loads[1]!(true); });
        expect(on_cell_focus_applied).toHaveBeenCalledWith(1, true);
        expect((grid_mock.props!.gridSelection as { current?: { cell: [number, number] } }).current?.cell)
            .toEqual([0, 2]);
    });

    it('publishes grid actions that select all and copy the whole sheet', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        const grid_actions_ref = React.createRef<
            import('../webview/grid-shell').GridActionsHandle | null
        >() as React.MutableRefObject<
            import('../webview/grid-shell').GridActionsHandle | null
        >;
        const GridShell = await render_grid(props({
            row_count: 2,
            sheet_meta: { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 },
            grid_actions_ref,
        }));
        expect(grid_actions_ref.current?.sheet_index).toBe(0);

        await act(async () => grid_actions_ref.current!.select_all());
        const selection = grid_mock.props!.gridSelection as { current?: { range: unknown } };
        expect(selection.current?.range).toEqual({ x: 0, y: 0, width: 2, height: 2 });

        await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
        // The whole-sheet copy loads its full row range before serializing, so an
        // unscrolled/inactive sheet doesn't come back blank.
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledWith(0, 1, 'abandon');
        const load_order = grid_mock.ensure_rows_loaded.mock.invocationCallOrder[0];
        const write_order = write_text.mock.invocationCallOrder[0];
        expect(load_order).toBeLessThan(write_order);
        // Header row followed by both source rows across the two visible columns.
        expect(write_text).toHaveBeenCalledWith(
            'A name\tC name\nsource-a\tsource-c\nsource-a\tsource-c',
        );
        expect(grid_mock.trim_rows).toHaveBeenCalledTimes(1);

        await act(async () => root!.unmount());
        expect(grid_actions_ref.current).toBeNull();
        // Guard the shared afterEach unmount against a second call.
        root = null;
        void GridShell;
    });

    it('sizes Copy Sheet again when the host finds the rows heavier mid-load', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        const grid_actions_ref = React.createRef<
            import('../webview/grid-shell').GridActionsHandle | null
        >() as React.MutableRefObject<import('../webview/grid-shell').GridActionsHandle | null>;
        await render_grid(props({
            row_count: 10,
            sheet_meta: { ...props().sheet_meta, rowCount: 10, sourceRowCount: 10, estimatedRowBytes: 1 },
            grid_actions_ref,
        }));
        // The first load learns the rows weigh 10 MiB: 3 fit the copy budget.
        grid_mock.ensure_rows_loaded.mockImplementationOnce(async () => {
            grid_mock.repage_count += 1;
            grid_mock.row_bytes = 10 * 1024 * 1024;
            return false;
        });
        await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
        expect(grid_mock.ensure_rows_loaded.mock.calls).toEqual([[0, 9, 'abandon'], [0, 2, 'abandon']]);
        expect(grid_mock.unpin_rows).toHaveBeenCalledTimes(2);
        expect((write_text.mock.calls[0][0] as string).split('\n')).toHaveLength(4); // header + 3 rows
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringMatching(/first 3 rows/),
        });
    });

    async function copy_measured_column(values: readonly (string | null)[]): Promise<string> {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        const grid_actions_ref = React.createRef<import('../webview/grid-shell').GridActionsHandle>();
        grid_mock.get_row.mockImplementation((row = 0) => {
            const value = values[row];
            return [value === null ? null : { raw: value, formatted: value, bold: false, italic: false }];
        });
        await render_grid(props({
            row_count: values.length,
            sheet_meta: {
                ...props().sheet_meta, rowCount: values.length, sourceRowCount: values.length,
                columnCount: 1, columnNames: ['v'], estimatedRowBytes: 8, pagedByMeasuredText: true,
            },
            column_projection: { visible_to_source: [0], source_to_visible: [0], hidden_count: 0 },
            grid_actions_ref,
        }));
        await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
        return write_text.mock.calls[0][0];
    }

    it('keeps the last record when Copy Sheet fits exactly including the header', async () => {
        // One header byte, four newlines and three bytes in the last record.
        const value = 'x'.repeat((32 * 1024 * 1024 - 8) / 3);
        const text = await copy_measured_column([value, value, value, 'end']);
        expect(text.length).toBe(32 * 1024 * 1024);
        expect(text.endsWith('\nend')).toBe(true);
        expect(grid_mock.post_message).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'showWarning' }));
    });

    it('keeps the newline for a sole empty record in Copy Sheet', async () => {
        expect(await copy_measured_column([null])).toBe('v\n');
    });

    it('loads a Parquet or .dta Copy Sheet a few pages at a time and stops at the copy budget', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        const grid_actions_ref = React.createRef<
            import('../webview/grid-shell').GridActionsHandle | null
        >() as React.MutableRefObject<import('../webview/grid-shell').GridActionsHandle | null>;
        // Rows of 5 MB that share one value, so the row weight stays tiny and
        // the row cap allows all 3,000 (Sol's probe: 300 MB loaded and pinned).
        const long = 'k'.repeat(5_000_000);
        grid_mock.get_row.mockImplementation(((_row?: number) => [
            { raw: long, formatted: long, bold: false, italic: false },
            null,
            null,
        ]) as any);
        grid_mock.page_size = 1;
        await render_grid(props({
            row_count: 3000,
            sheet_meta: { ...props().sheet_meta, rowCount: 3000, sourceRowCount: 3000, estimatedRowBytes: 8, pagedByMeasuredText: true },
            grid_actions_ref,
        }));
        await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
        // Four one-row pages at a time; the sixth row reaches 32 MiB.
        expect(grid_mock.ensure_rows_loaded.mock.calls).toEqual([[0, 3, 'abandon'], [4, 7, 'abandon']]);
        expect(grid_mock.unpin_rows).toHaveBeenCalledTimes(2);
        expect((write_text.mock.calls[0][0] as string).split('\n')).toHaveLength(7); // header + 6 rows
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringMatching(/first 6 rows/),
        });
    });

    it('gives Copy Sheet up with a warning when the pages keep shrinking', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        const grid_actions_ref = React.createRef<
            import('../webview/grid-shell').GridActionsHandle | null
        >() as React.MutableRefObject<import('../webview/grid-shell').GridActionsHandle | null>;
        await render_grid(props({ grid_actions_ref }));
        grid_mock.ensure_rows_loaded.mockImplementation(async () => {
            grid_mock.repage_count += 1;
            return false;
        });
        await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledTimes(9);
        expect(write_text).not.toHaveBeenCalled();
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringMatching(/^Nothing was copied/),
        });
    });

    describe('Copy of resident cells after the host answered rows unavailable', () => {
        const file_changed_warnings = () => grid_mock.post_message.mock.calls.filter(([message]) =>
            (message as { type?: string }).type === 'showWarning');
        const select_cell = async () => {
            const on_selection_change = grid_mock.props!.onGridSelectionChange as
                (selection: unknown) => void;
            await act(async () => on_selection_change({
                columns: compact([]), rows: compact([]),
                current: { cell: [0, 0], range: { x: 0, y: 0, width: 1, height: 1 }, rangeStack: [] },
            }));
        };
        const press_copy = async () => {
            const on_key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
            const cancel = vi.fn();
            await act(async () => on_key_down({
                key: 'c', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
                rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
                cancel, preventDefault: vi.fn(),
            }));
            return cancel;
        };

        it('copies nothing with Ctrl+C and says why', async () => {
            const write_text = vi.fn(async (_text: string) => {});
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
            await render_grid(props());
            await select_cell();
            await press_copy();
            expect(write_text).toHaveBeenCalledTimes(1);
            write_text.mockClear();
            grid_mock.rows_unavailable = true;
            // Handled here (Glide's own copy does not run), and nothing written.
            expect(await press_copy()).toHaveBeenCalled();
            expect(write_text).not.toHaveBeenCalled();
            expect(file_changed_warnings()).toEqual([[{
                type: 'showWarning',
                message: expect.stringMatching(/^The file changed on disk/u),
            }]]);
        });

        it.each(['copy', 'cut'] as const)('refuses a native %s and says why, before reading a row', async (action) => {
            await render_grid(props());
            const on_copy_rows = grid_mock.props!.onCopyRows as (event: {
                action: 'copy' | 'cut';
                rows: { start: number; end: number }[];
                columns: number[];
                copied: number;
                selected: number;
            }) => boolean;
            const event = { action, rows: [{ start: 0, end: 0 }], columns: [0], copied: 1, selected: 1 };
            grid_mock.get_row.mockClear();
            expect(on_copy_rows(event)).toBe(true);
            // Checked the row it copies.
            expect(grid_mock.get_row).toHaveBeenCalled();
            expect(file_changed_warnings()).toEqual([]);
            grid_mock.rows_unavailable = true;
            grid_mock.get_row.mockClear();
            expect(on_copy_rows(event)).toBe(false);
            expect(grid_mock.get_row).not.toHaveBeenCalled();
            expect(file_changed_warnings()).toEqual([[{
                type: 'showWarning',
                message: expect.stringMatching(/^The file changed on disk/u),
            }]]);
        });
    });

    it('stops Copy Sheet and says why when the file changed on disk while its rows loaded', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        const grid_actions_ref = React.createRef<
            import('../webview/grid-shell').GridActionsHandle | null
        >() as React.MutableRefObject<import('../webview/grid-shell').GridActionsHandle | null>;
        await render_grid(props({ grid_actions_ref }));
        grid_mock.ensure_rows_loaded.mockImplementation(async () => {
            grid_mock.rows_unavailable = true;
            return false;
        });
        await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
        expect(write_text).not.toHaveBeenCalled();
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledTimes(1);
        expect(grid_mock.post_message.mock.calls.filter(([message]) =>
            (message as { type?: string }).type === 'showWarning')).toEqual([[{
            type: 'showWarning',
            message: expect.stringMatching(/^The file changed on disk \(its contents, timestamps or permissions\), so it is being loaded again\. The operation was stopped/u),
        }]]);
    });

    it('budgets whole-sheet loading by source width when most columns are hidden', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        const source_to_visible = new Array<number | undefined>(5_972);
        source_to_visible[0] = 0;
        const grid_actions_ref = React.createRef<
            import('../webview/grid-shell').GridActionsHandle | null
        >() as React.MutableRefObject<
            import('../webview/grid-shell').GridActionsHandle | null
        >;
        await render_grid(props({
            row_count: 100_000,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100_000,
                sourceRowCount: 100_000,
                columnCount: 5_972,
                columnNames: ['A name'],
            },
            column_projection: {
                visible_to_source: [0],
                source_to_visible,
                hidden_count: 5_971,
            },
            grid_actions_ref,
        }));

        await act(async () => { await grid_actions_ref.current!.copy_sheet(); });

        // Pages contain all 5,972 source columns even though the TSV has one, so
        // loading is capped at floor(1,000,000 / 5,972) = 167 rows.
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledWith(0, 166, 'abandon');
        const copied = write_text.mock.calls[0][0] as string;
        expect(copied.split('\n')).toHaveLength(168); // header + 167 rows
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringMatching(/first 167 rows/),
        });
        expect(grid_mock.trim_rows).toHaveBeenCalledTimes(1);
    });

    it('renders an unrecoverable message for a genuine zero-column sheet', async () => {
        await render_grid(props({
            sheet_meta: {
                name: 'Empty', rowCount: 0, sourceRowCount: 0,
                columnCount: 0, columnNames: [], merges: [], hasFormatting: false,
            },
            row_count: 0,
            column_projection: {
                visible_to_source: [], source_to_visible: [], hidden_count: 0,
            },
        }));
        const status = container!.querySelector('[role="status"]');
        expect(status?.textContent).toContain('This sheet contains no columns.');
        expect(status?.textContent).not.toContain('Show one or more columns');
        expect(container!.querySelector('.data-editor-stub')).toBeNull();
        expect(grid_mock.loader_enabled.at(-1)).toBe(false);
        expect(grid_mock.ensure_rows).not.toHaveBeenCalled();
        expect(grid_mock.ensure_row_intervals).not.toHaveBeenCalled();
    });

    it('renders a recoverable all-hidden status without grid overlays or row requests', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const GridShell = await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            editing_ref,
            initial_edits: { '0:2': { value: 'dirty', base: 'source-c' } },
            column_projection: {
                visible_to_source: [],
                source_to_visible: [undefined, undefined, undefined],
                hidden_count: 3,
            },
        }));

        expect(container!.querySelector('[role="status"]')?.textContent)
            .toContain('All columns are hidden');
        expect(container!.querySelector('.data-editor-stub')).toBeNull();
        expect(container!.querySelector('.row-resize-overlay-stub')).toBeNull();
        expect(grid_mock.loader_enabled.at(-1)).toBe(false);
        expect(grid_mock.ensure_rows).not.toHaveBeenCalled();
        expect(grid_mock.ensure_row_intervals).not.toHaveBeenCalled();
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);

        await act(async () => {
            root!.render(React.createElement(GridShell, props({
                editing_session_held: true,
                csv_editable: true,
                editing_ref,
                initial_edits: { '0:2': { value: 'dirty', base: 'source-c' } },
            })));
        });
        expect(container!.querySelector('.data-editor-stub')).not.toBeNull();
        expect(grid_mock.loader_enabled.at(-1)).toBe(true);
        expect(grid_mock.ensure_row_intervals).toHaveBeenCalledWith([{ start: 0, end: 0 }]);
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);
    });
});

describe('GridShell pending-edit Diff painting', () => {
    it('retries saved-row selection when a source refresh invalidates its first load', async () => {
        let finish_first_load: ((loaded: boolean) => void) | undefined;
        grid_mock.ensure_rows_loaded
            .mockImplementationOnce(() => new Promise<boolean>((resolve) => {
                finish_first_load = resolve;
            }))
            .mockImplementationOnce(async (start = 0) => {
                additionally_loaded_source_rows.set(75, start);
                return true;
            });
        const on_applied = vi.fn();
        const saved_row_focus = {
            sequence: 1,
            sheetIndex: 0,
            sourceRow: 75,
            sourceColumn: 0,
            restoreFocus: false,
        };
        const initial = props({
            row_count: 100,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 100,
            },
            saved_row_focus,
            on_saved_row_focus_applied: on_applied,
        });
        const GridShell = await render_grid(initial);
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledTimes(1);

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                generation: 2,
                source_generation: 2,
            }));
        });
        finish_first_load?.(false);
        await act(async () => {});

        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledTimes(2);
        expect(grid_mock.scroll_to).toHaveBeenCalledWith(0, 75);
        expect(on_applied).toHaveBeenCalledExactlyOnceWith(1, true);
    });

    it('retries saved-row selection when the current loader rejects a stale request', async () => {
        let finish_first_load: ((loaded: boolean) => void) | undefined;
        grid_mock.ensure_rows_loaded
            .mockImplementationOnce(() => new Promise<boolean>((resolve) => {
                finish_first_load = resolve;
            }))
            .mockImplementationOnce(async (start = 0) => {
                additionally_loaded_source_rows.set(75, start);
                return true;
            });
        const on_applied = vi.fn();
        await render_grid(props({
            row_count: 100,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 100,
            },
            saved_row_focus: {
                sequence: 1,
                sheetIndex: 0,
                sourceRow: 75,
                sourceColumn: 0,
                restoreFocus: false,
            },
            on_saved_row_focus_applied: on_applied,
        }));

        await act(async () => finish_first_load?.(false));

        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledTimes(2);
        expect(grid_mock.scroll_to).toHaveBeenCalledWith(0, 75);
        expect(on_applied).toHaveBeenCalledExactlyOnceWith(1, true);
    });

    it.each([
        { restore_focus: true, expected_focused: true },
        { restore_focus: false, expected_focused: false },
    ])('settles exhausted saved-row retries with restore focus $restore_focus', async ({
        restore_focus,
        expected_focused,
    }) => {
        grid_mock.ensure_rows_loaded.mockResolvedValue(false);
        const on_applied = vi.fn();
        await render_grid(props({
            row_count: 100,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 100,
            },
            saved_row_focus: {
                sequence: 1,
                sheetIndex: 0,
                sourceRow: 75,
                sourceColumn: 0,
                restoreFocus: restore_focus,
            },
            on_saved_row_focus_applied: on_applied,
        }));

        await vi.waitUntil(() => on_applied.mock.calls.length > 0);

        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledTimes(4);
        expect(document.activeElement === container!.querySelector('.data-editor-stub'))
            .toBe(expected_focused);
        expect(on_applied).toHaveBeenCalledExactlyOnceWith(1, null);
    });

    it('lets a newer saved-row request supersede an older in-flight retry', async () => {
        let finish_first_load: ((loaded: boolean) => void) | undefined;
        grid_mock.ensure_rows_loaded
            .mockImplementationOnce(() => new Promise<boolean>((resolve) => {
                finish_first_load = resolve;
            }))
            .mockImplementationOnce(async (start = 0) => {
                additionally_loaded_source_rows.set(76, start);
                return true;
            });
        const on_applied = vi.fn();
        const initial = props({
            row_count: 100,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 100,
            },
            saved_row_focus: {
                sequence: 1,
                sheetIndex: 0,
                sourceRow: 75,
                sourceColumn: 0,
                restoreFocus: false,
            },
            on_saved_row_focus_applied: on_applied,
        });
        const GridShell = await render_grid(initial);

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                saved_row_focus: {
                    ...initial.saved_row_focus!,
                    sequence: 2,
                    sourceRow: 76,
                },
            }));
        });
        finish_first_load?.(true);
        await act(async () => {});

        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledTimes(2);
        expect(grid_mock.scroll_to).toHaveBeenCalledTimes(1);
        expect(grid_mock.scroll_to).toHaveBeenCalledWith(0, 76);
        expect(on_applied).toHaveBeenCalledExactlyOnceWith(2, true);
    });

    it('reports a definitively filtered saved row once and restores focus', async () => {
        grid_mock.source_row_for_display = () => undefined;
        const on_applied = vi.fn();
        await render_grid(props({
            row_count: 100,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 100,
            },
            mapping_generation: 7,
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
            saved_row_focus: {
                sequence: 1,
                sheetIndex: 0,
                sourceRow: 75,
                sourceColumn: 0,
                restoreFocus: true,
            },
            on_saved_row_focus_applied: on_applied,
        }));
        await vi.waitUntil(() => grid_mock.post_message.mock.calls.some(
            ([message]) => message?.type === 'requestSourceDisplayRows',
        ));
        const request = grid_mock.post_message.mock.calls
            .map(([message]) => message)
            .find((message) => message?.type === 'requestSourceDisplayRows');

        await act(async () => window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'sourceDisplayRows',
            requestId: request.requestId,
            sheetIndex: 0,
            generation: 1,
            mappingGeneration: 7,
            sourceRows: [75],
            displayRows: [null],
        } })));

        expect(grid_mock.ensure_rows_loaded).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(container!.querySelector('.data-editor-stub'));
        expect(on_applied).toHaveBeenCalledExactlyOnceWith(1, false);
    });

    it('does not settle or focus an in-flight saved-row request after unmount', async () => {
        let finish_load: ((loaded: boolean) => void) | undefined;
        grid_mock.ensure_rows_loaded.mockImplementationOnce(
            () => new Promise<boolean>((resolve) => { finish_load = resolve; }),
        );
        const on_applied = vi.fn();
        await render_grid(props({
            row_count: 100,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 100,
            },
            saved_row_focus: {
                sequence: 1,
                sheetIndex: 0,
                sourceRow: 75,
                sourceColumn: 0,
                restoreFocus: true,
            },
            on_saved_row_focus_applied: on_applied,
        }));

        await act(async () => root!.unmount());
        root = null;
        finish_load?.(false);
        await act(async () => {});

        expect(on_applied).not.toHaveBeenCalled();
        expect(document.activeElement).not.toBe(container!.querySelector('.data-editor-stub'));
    });

    it('reveals no loaded row once the host answered rows unavailable, and says why', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        await render_grid(props({
            editing_ref,
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
        }));
        const warnings = () => grid_mock.post_message.mock.calls.filter(([message]) =>
            (message as { type?: string }).type === 'showWarning');
        // Loaded: revealed without loading anything.
        await expect(editing_ref.current!.reveal_source_cell(1, 0)).resolves.toBe(true);
        expect(grid_mock.ensure_rows_loaded).not.toHaveBeenCalled();
        expect(grid_mock.scroll_to).toHaveBeenCalledWith(0, 1);
        grid_mock.scroll_to.mockClear();
        grid_mock.rows_unavailable = true;
        await expect(editing_ref.current!.reveal_source_cell(2, 0)).resolves.toBe(false);
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();
        expect(warnings()).toEqual([[{
            type: 'showWarning',
            message: expect.stringMatching(/^The file changed on disk/u),
        }]]);
    });

    it('loads and reveals a nonresident source row in an identity view', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        grid_mock.ensure_rows_loaded.mockImplementation(async (start = 0, end = start) => {
            for (let row = start; row <= end; row += 1) {
                additionally_loaded_source_rows.set(row, row);
            }
            return true;
        });
        await render_grid(props({
            editing_ref,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 100,
            },
        }));

        await expect(editing_ref.current!.reveal_source_cell(75, 0)).resolves.toBe(true);
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledWith(75, 75);
        expect(grid_mock.scroll_to).toHaveBeenCalledWith(0, 75);
        expect(document.activeElement).toBe(container!.querySelector('.data-editor-stub'));
    });

    it('does not focus a row after its navigation request was cancelled while loading', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        let finish_loading: (() => void) | undefined;
        grid_mock.ensure_rows_loaded.mockImplementation(async (start = 0, end = start) => {
            await new Promise<void>((resolve) => { finish_loading = resolve; });
            for (let row = start; row <= end; row += 1) {
                additionally_loaded_source_rows.set(row, row);
            }
            return true;
        });
        await render_grid(props({
            editing_ref,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 100,
            },
        }));
        let current = true;
        const reveal = editing_ref.current!.reveal_source_cell(75, 0, () => current);
        current = false;
        finish_loading?.();

        await expect(reveal).resolves.toBe(false);
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();
        expect(grid_mock.focus).not.toHaveBeenCalled();
    });

    it('maps the last physical row around a promoted header before loading it', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        grid_mock.ensure_rows_loaded.mockImplementation(async (start = 0, end = start) => {
            expect([start, end]).toEqual([99, 99]);
            additionally_loaded_source_rows.set(100, 99);
            return true;
        });
        await render_grid(props({
            editing_ref,
            row_count: 100,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 101,
                excelFirstRowHeader: {
                    mode: 'on',
                    detected: true,
                    active: true,
                    available: true,
                    sourceRow: 0,
                },
            },
        }));

        expect(editing_ref.current!.can_reveal_source_cell(100, 0)).toBe(true);
        await expect(editing_ref.current!.reveal_source_cell(100, 0)).resolves.toBe(true);
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledWith(99, 99);
        expect(grid_mock.scroll_to).toHaveBeenCalledWith(0, 99);
    });

    it('does not offer navigation for a projected nonresident source row', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        await render_grid(props({
            editing_ref,
            row_count: 100,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 100,
                sourceRowCount: 100,
            },
            transform_state: {
                sort: [{ colIndex: 0, direction: 'asc' }],
                filters: [],
            },
        }));

        expect(editing_ref.current!.can_reveal_source_cell(75, 0)).toBe(false);
        await expect(editing_ref.current!.reveal_source_cell(75, 0)).resolves.toBe(false);
        expect(grid_mock.ensure_rows_loaded).not.toHaveBeenCalled();
    });

    it('shows the current file value after that cell changed', async () => {
        await render_grid(props({
            diff_mode: true,
            editing_session_held: true,
            csv_editable: true,
            initial_edits: {
                '0:0': {
                    value: 'my pending edit',
                    base: 'value when editing began',
                    observedBase: { value: 'source-a' },
                },
            },
        }));

        const cell = (grid_mock.props!.getCellContent as (
            location: [number, number],
        ) => { data: string | { lines: { text: string }[][] } })([0, 0]);
        expect(cell.data).toMatchObject({ kind: 'rich-text' });
        const text = (cell.data as { lines: { text: string }[][] })
            .lines.flat().map((run) => run.text).join('');
        expect(text).toContain('source-a');
        expect(text).toContain('my pending edit');
        expect(text).not.toContain('value when editing began');
    });
});

describe('GridShell Copy of a multiple selection', () => {
    // The harness hides source column B: display columns 0 and 1 are A and C.
    const copy_with = async (current: Record<string, unknown>, unloaded?: number) => {
        const write = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true, value: { writeText: write },
        });
        grid_mock.get_row.mockImplementation((row = 0) => row === unloaded ? undefined : [
            { raw: `a${row}`, formatted: `a${row}`, bold: false, italic: false },
            { raw: `b${row}`, formatted: `b${row}`, bold: false, italic: false },
            { raw: `c${row}`, formatted: `c${row}`, bold: false, italic: false },
        ] as any);
        await render_grid(props());
        const select = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => select({ columns: compact([]), rows: compact([]), current }));
        const key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        const cancel = vi.fn();
        await act(async () => key_down({
            key: 'c', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
            rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
            cancel, preventDefault: vi.fn(),
        }));
        expect(cancel).toHaveBeenCalled();
        return write;
    };

    it('Ctrl+C of a range kept beside a cell in other rows copies nothing and says so', async () => {
        // A1:A2 kept by Alt+Right, the cursor on B1.
        const write = await copy_with({
            cell: [1, 0],
            range: { x: 1, y: 0, width: 1, height: 1 },
            rangeStack: [{ x: 0, y: 0, width: 1, height: 2 }],
        });
        expect(write).not.toHaveBeenCalled();
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringContaining("Nothing was copied: this action won't work on multiple selections."),
        });
    });

    it('Ctrl+C joins ranges that share their rows, left to right', async () => {
        const write = await copy_with({
            cell: [0, 0],
            range: { x: 0, y: 0, width: 1, height: 2 },
            rangeStack: [{ x: 1, y: 0, width: 1, height: 2 }],
        });
        expect(write).toHaveBeenCalledWith('a0\tc0\na1\tc1');
        expect(grid_mock.post_message).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'showWarning' }));
    });

    it('Ctrl+C joins ranges that share their columns, top to bottom', async () => {
        const write = await copy_with({
            cell: [0, 2],
            range: { x: 0, y: 2, width: 2, height: 1 },
            rangeStack: [{ x: 0, y: 0, width: 2, height: 1 }],
        });
        expect(write).toHaveBeenCalledWith('a0\tc0\na2\tc2');
    });

    it('Ctrl+C closes up ranges that tile a grid on both axes', async () => {
        const one = (x: number, y: number) => ({ x, y, width: 1, height: 1 });
        const write = await copy_with({ cell: [1, 2], range: one(1, 2), rangeStack: [one(0, 0), one(1, 0), one(0, 2)] });
        expect(write).toHaveBeenCalledWith('a0\tc0\na2\tc2');
        expect(grid_mock.post_message).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'showWarning' }));
    });

    it('Ctrl+C of joined ranges with a row not loaded copies blanks for it and says so', async () => {
        const write = await copy_with({
            cell: [0, 2],
            range: { x: 0, y: 2, width: 2, height: 1 },
            rangeStack: [{ x: 0, y: 0, width: 2, height: 1 }],
        }, 2);
        expect(write).toHaveBeenCalledWith('a0\tc0\n\t');
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringContaining('rows beyond the loaded range were blank'),
        });
    });

    it('the cell menu offers Copy selection from a one-cell cursor with a kept range', async () => {
        await render_grid(props());
        const select = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => select({
            columns: compact([]),
            rows: compact([]),
            current: {
                cell: [1, 0],
                range: { x: 1, y: 0, width: 1, height: 1 },
                rangeStack: [{ x: 0, y: 0, width: 1, height: 2 }],
            },
        }));
        const open = grid_mock.props!.onCellContextMenu as (cell: [number, number], event: unknown) => void;
        await act(async () => open([1, 0], {
            bounds: { x: 120, y: 20, width: 140, height: 20 },
            localEventX: 10, localEventY: 10, preventDefault: vi.fn(),
        }));
        expect(menu_button_labels()).toContain('Copy selection');
    });

    it('a refused native Copy or Cut of a multiple selection says why', async () => {
        await render_grid(props());
        const refused = grid_mock.props!.onMultipleSelectionsRefused as (action: 'copy' | 'cut') => void;
        refused('cut');
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: expect.stringContaining("Nothing was cut: this action won't work on multiple selections."),
        });
    });
});

describe('GridShell link-only edits', () => {
    it('keeps the formatted display when only the hyperlink changed', async () => {
        // A link-only entry's `value` is the unedited cell's raw text, and the
        // save deliberately emits no text edit for it — so substituting it for
        // the display would swap a formatted number for its raw form on a cell
        // whose value dimension was never touched.
        grid_mock.get_row.mockImplementation(() => [
            { raw: '1234.5', formatted: '1,234.50', bold: false, italic: false },
            { raw: 'hidden-b', formatted: 'hidden-b', bold: false, italic: false },
            { raw: 'source-c', formatted: 'source-c', bold: false, italic: false },
        ] as any);
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            initial_edits: {
                '0:0': {
                    value: '1234.5',
                    base: '1234.5',
                    link: { kind: 'external', target: 'https://a.test/' },
                    baseLink: null,
                },
            },
        }));
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data: { lines: Array<Array<{ text: string }>> } };
        const { data } = get_cell_content([0, 0]);
        expect(data).toMatchObject({ hyperlink: { target: 'https://a.test/' } });
        expect(data.lines.flat().map((part) => part.text).join('')).toBe('1,234.50');
    });

    it('guarded Copy reads the reloaded value of a fully loaded cell with a pending link only', async () => {
        // A link added to a blank cell leaves its value untouched. Another
        // program then fills the cell and the row reloads: Copy takes the
        // file's value, as the grid shows it, not the link entry's old blank.
        const write = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true, value: { writeText: write },
        });
        grid_mock.get_row.mockReturnValue([
            { raw: 'added externally', formatted: 'added externally', bold: false, italic: false },
            null,
            null,
        ]);
        const store = create_edit_session_store({ session_id: 'copy-reload' }, {
            '0:0': {
                value: '', base: '', link: { kind: 'internal', location: 'Sheet1!A2' }, baseLink: null,
            },
        });
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            edit_session_id: 'copy-reload',
            edit_session: store,
        }));
        expect(store.get('0:0')?.observedBase).toMatchObject({ value: 'added externally' });
        const native_read = grid_mock.props!.getCellContent as (cell: [number, number]) => unknown;
        expect(native_read([0, 0])).toMatchObject({ copyData: 'added externally' });
        const select = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => select({
            columns: compact([]),
            rows: compact([]),
            current: { cell: [0, 0], range: { x: 0, y: 0, width: 1, height: 1 }, rangeStack: [] },
        }));
        const key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        await act(async () => key_down({
            key: 'c', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
            rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        }));
        expect(grid_mock.post_message).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'showWarning' }));
        expect(write).toHaveBeenCalledWith('added externally');
    });

    it('native Copy keeps the reloaded cell value kind with a pending link only', async () => {
        // A link-only entry must not decide how the copied text pastes: the
        // loaded string 00123 pastes as the string it is.
        grid_mock.get_row.mockReturnValue([
            { raw: '00123', rawType: 'string', formatted: '00123', bold: false, italic: false },
            null, null,
        ]);
        const store = create_edit_session_store({ session_id: 'copy-reload' }, {
            '0:0': { value: '', base: '', link: { kind: 'internal', location: 'Sheet1!A2' }, baseLink: null },
        });
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            edit_session_id: 'copy-reload',
            edit_session: store,
        }));
        const read = grid_mock.props!.getCellContent as (cell: [number, number]) => unknown;
        expect(read([0, 0])).toMatchObject({ copyData: '00123', clipboardData: { literal: 'string' } });
    });

    it('guarded Copy of a formatted number with a pending link only copies what the grid shows', async () => {
        const write = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true, value: { writeText: write },
        });
        grid_mock.get_row.mockImplementation(() => [
            { raw: '1234.5', formatted: '1,234.50', bold: false, italic: false },
            null,
            null,
        ] as any);
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            initial_edits: {
                '0:0': {
                    value: '1234.5',
                    base: '1234.5',
                    link: { kind: 'external', target: 'https://a.test/' },
                    baseLink: null,
                },
            },
        }));
        const select = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => select({
            columns: compact([]),
            rows: compact([]),
            current: { cell: [0, 0], range: { x: 0, y: 0, width: 1, height: 1 }, rangeStack: [] },
        }));
        const key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        await act(async () => key_down({
            key: 'c', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
            rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        }));
        expect(write).toHaveBeenCalledWith('1,234.50');
    });

    it('formats a dirty numeric value immediately and keeps its edit data raw', async () => {
        const loaded = {
            raw: '1234.5',
            formatted: '1,234.50',
            bold: false,
            italic: false,
            rawType: 'number' as const,
            numberFormat: { code: '#,##0.00' },
        };
        grid_mock.get_row.mockImplementation(() => [
            loaded,
            { raw: 'hidden-b', formatted: 'hidden-b', bold: false, italic: false },
            { raw: 'source-c', formatted: 'source-c', bold: false, italic: false },
        ] as any);
        const initial = props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            initial_edits: { '0:0': { value: '9876.5', base: '1234.5' } },
        });
        const GridShell = await render_grid(initial);
        const content = () => {
            const get_cell_content = grid_mock.props!.getCellContent as
                (cell: [number, number]) => { data: string; displayData: string };
            return get_cell_content([0, 0]);
        };
        expect(content()).toMatchObject({
            data: '9876.5',
            displayData: '9,876.50',
        });

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                show_formatting: false,
            }));
        });
        expect(content()).toMatchObject({
            data: '9876.5',
            displayData: '9876.5',
        });

        await act(async () => {
            root!.render(React.createElement(GridShell, initial));
        });
        expect(content().displayData).toBe('9,876.50');
    });

    it('paints dirty XLSX formulas as cached value to unknown result', async () => {
        const on_editing_change = vi.fn();
        grid_mock.get_row.mockImplementation(() => [{
            raw: '58.5',
            formatted: '$58.50',
            bold: false,
            italic: false,
            rawType: 'number' as const,
            formula: '=E5*F5',
        }, {
            raw: '12',
            formatted: '12',
            bold: false,
            italic: false,
            rawType: 'number' as const,
        }, {
            raw: '20',
            formatted: '$20.00',
            bold: false,
            italic: false,
            rawType: 'number' as const,
            formula: '=A1+B1',
        }] as any);
        const initial = props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            on_editing_change,
            column_projection: {
                visible_to_source: [0, 1, 2],
                source_to_visible: [0, 1, 2],
                hidden_count: 0,
            },
            initial_edits: {
                '0:0': { value: '=E5*F5+1', base: '=E5*F5' },
                '0:1': { value: '=A1*2', base: '12' },
                '0:2': { value: '60', base: '=A1+B1' },
            },
        });
        const GridShell = await render_grid(initial);
        expect(on_editing_change.mock.calls.at(-1)?.[0].conflicted).toEqual([]);
        const get_cell_content = (cell: [number, number]) => (
            grid_mock.props!.getCellContent as (cell: [number, number]) => {
                kind: string;
                displayData?: string;
                data: { lines: Array<Array<{ text: string }>> };
                copyData: string;
                clipboardData?: { formula?: string; location: [number, number] };
            }
        )(cell);

        const formula = get_cell_content([0, 0]);
        expect(formula.data.lines.flat().map((part) => part.text).join(''))
            .toBe('$58.50 → ??');
        expect(formula.copyData).toBe('=E5*F5+1');
        expect(formula.clipboardData).toMatchObject({
            formula: '=E5*F5+1',
            location: [0, 0],
        });

        const promoted = get_cell_content([1, 0]);
        expect(promoted.data.lines.flat().map((part) => part.text).join(''))
            .toBe('12 → ??');
        expect(promoted.copyData).toBe('=A1*2');
        expect(promoted.clipboardData).toMatchObject({
            formula: '=A1*2',
            location: [1, 0],
        });

        expect(get_cell_content([2, 0])).toMatchObject({
            kind: 'text',
            displayData: '60',
        });

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                show_formatting: false,
            }));
        });
        expect(get_cell_content([0, 0]).data.lines
            .flat().map((part) => part.text).join('')).toBe('58.5 → ??');
    });

    it('paints recursive formula dependents as cached value to unknown result', async () => {
        grid_mock.get_row.mockImplementation(() => [{
            raw: '2',
            formatted: '2',
            bold: false,
            italic: false,
            rawType: 'number' as const,
        }, {
            raw: '4',
            formatted: '$4.00',
            bold: false,
            italic: false,
            rawType: 'number' as const,
            formula: '=A1*2',
            numberFormat: { code: '$0.00' },
        }, {
            raw: '12',
            formatted: '$12.00',
            bold: false,
            italic: false,
            rawType: 'number' as const,
            formula: '=B1*3',
            numberFormat: { code: '$0.00' },
        }, {
            raw: '99',
            formatted: '$99.00',
            bold: false,
            italic: false,
            rawType: 'number' as const,
            formula: '=Z1',
        }] as any);
        const initial = props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            sheet_meta: {
                ...props().sheet_meta,
                columnCount: 4,
            },
            pending_formula_impact: {
                size: 2,
                has: (row, column) => row === 0 && (column === 1 || column === 2),
                *keys() { yield '0:1'; yield '0:2'; },
                *cells() {
                    yield { row: 0, column: 1 };
                    yield { row: 0, column: 2 };
                },
            },
            column_projection: {
                visible_to_source: [0, 1, 2, 3],
                source_to_visible: [0, 1, 2, 3],
                hidden_count: 0,
            },
            initial_edits: {
                '0:0': { value: '3', base: '2' },
            },
            source_formula_results: new Map([
                ['0:1', '4'],
                ['0:2', '12'],
            ]),
        });
        const GridShell = await render_grid(initial);
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => {
                kind: string;
                displayData?: string;
                data?: string | { lines: Array<Array<{ text: string }>> };
            };
        const text = (column: number) => {
            const cell = get_cell_content([column, 0]);
            return typeof cell.data === 'object'
                ? cell.data.lines.flat().map((part) => part.text).join('')
                : cell.displayData;
        };

        expect(text(0)).toBe('3');
        expect(text(1)).toBe('$4.00 → ??');
        expect(text(2)).toBe('$12.00 → ??');
        expect(text(3)).toBe('$99.00');

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                formula_results: new Map([
                    ['0:1', '6'],
                    ['0:2', '?? (unsupported function)'],
                ]),
            }));
        });
        expect(text(1)).toBe('$4.00 → $6.00');
        expect(text(2)).toBe('$12.00 → ?? (unsupported function)');

    });

    it('paints a formula recalculated to its cached value plainly', async () => {
        // A row or column change recalculates every formula on the sheet;
        // only a result that differs is a change worth a before and after.
        grid_mock.get_row.mockImplementation(() => [{
            raw: '4',
            formatted: '$4.00',
            bold: false,
            italic: false,
            rawType: 'number' as const,
            formula: '=C1*2',
            numberFormat: { code: '$0.00' },
        }, {
            raw: '12',
            formatted: '$12.00',
            bold: false,
            italic: false,
            rawType: 'number' as const,
            formula: '=SUM(C1:C3)',
            numberFormat: { code: '$0.00' },
        }] as any);
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            sheet_meta: {
                ...props().sheet_meta,
                columnCount: 2,
            },
            column_projection: {
                visible_to_source: [0, 1],
                source_to_visible: [0, 1],
                hidden_count: 0,
            },
            formula_results: new Map([
                ['0:0', '4'],
                ['0:1', '17'],
            ]),
        }));
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => {
                kind: string;
                displayData?: string;
                data?: string | { lines: Array<Array<{ text: string }>> };
            };
        expect(get_cell_content([0, 0])).toMatchObject({ kind: 'text', displayData: '$4.00' });
        const changed = get_cell_content([1, 0]);
        expect(typeof changed.data === 'object'
            && changed.data.lines.flat().map((part) => part.text).join(''))
            .toBe('$12.00 → $17.00');
    });

    it('paints a recalculated General number with the digits it shows once saved', async () => {
        // The calculator reports 15 significant digits; a cell with no number
        // format displays them through General, as its cached value does.
        const ninths = (raw: string, formatted: string, formula: string) => ({
            raw, formatted, bold: false, italic: false, rawType: 'number' as const, formula,
        });
        grid_mock.get_row.mockImplementation(() => [
            ninths('1.8888888888888888', '1.888888889', '=C1/9'),
            ninths('1.8888888888888888', '1.888888889', '=SUM(C1:C3)/9'),
        ] as any);
        const formula_results = new Map([
            ['0:0', '1.88888888888889'],
            ['0:1', '2.11111111111111'],
        ]);
        const sheet_meta = { ...props().sheet_meta, columnCount: 2 };
        const column_projection = {
            visible_to_source: [0, 1],
            source_to_visible: [0, 1],
            hidden_count: 0,
        };
        const shown = props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            sheet_meta,
            column_projection,
            formula_results,
        });
        const GridShell = await render_grid(shown);
        const get_cell_content = () => grid_mock.props!.getCellContent as
            (cell: [number, number]) => {
                kind: string;
                displayData?: string;
                data?: string | { lines: Array<Array<{ text: string }>> };
            };
        const painted = (column: number) => {
            const content = get_cell_content()([column, 0]);
            return typeof content.data === 'object'
                ? content.data.lines.flat().map((part) => part.text).join('')
                : content.displayData;
        };
        expect(painted(0)).toBe('1.888888889');
        expect(painted(1)).toBe('1.888888889 → 2.111111111');

        // Formatting off shows values, not display text.
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...shown, show_formatting: false }));
        });
        expect(painted(1)).toBe('1.8888888888888888 → 2.11111111111111');
    });

    it('paints a 16-digit integer result and edit through General, as they read once saved', async () => {
        // 1000000000000000 has one significant digit, so Excel stores it as a
        // number and General shows 1E+15; the calculator's 1234567890123460 is
        // 15 digits and shows 1.23457E+15. A typed 1.50 shows 1.5.
        const general = (raw: string, formatted: string, formula?: string) => ({
            raw, formatted, bold: false, italic: false, rawType: 'number' as const,
            ...(formula === undefined ? {} : { formula }),
        });
        grid_mock.get_row.mockImplementation(() => [
            general('1', '1', '=C1*1'),
            general('1', '1', '=C1+6'),
            general('1', '1'),
        ] as any);
        const formula_results = new Map([
            ['0:0', '1000000000000000'],
            ['0:1', '1234567890123460'],
        ]);
        const sheet_meta = { ...props().sheet_meta, columnCount: 3 };
        const column_projection = {
            visible_to_source: [0, 1, 2],
            source_to_visible: [0, 1, 2],
            hidden_count: 0,
        };
        const shown = props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            sheet_meta,
            column_projection,
            formula_results,
            initial_edits: { '0:2': { value: '1000000000000000', base: '1' } },
        });
        const GridShell = await render_grid(shown);
        const painted = (column: number) => {
            const content = (grid_mock.props!.getCellContent as (cell: [number, number]) => {
                displayData?: string;
                data?: string | { lines: Array<Array<{ text: string }>> };
            })([column, 0]);
            return typeof content.data === 'object'
                ? content.data.lines.flat().map((part) => part.text).join('')
                : content.displayData;
        };
        expect(painted(0)).toBe('1 → 1E+15');
        expect(painted(1)).toBe('1 → 1.23457E+15');
        expect(painted(2)).toBe('1E+15');

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...shown,
                initial_edits: { '0:2': { value: '1.50', base: '1' } },
                key: 'retyped',
            }));
        });
        expect(painted(2)).toBe('1.5');

        // Formatting off shows values.
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...shown, show_formatting: false }));
        });
        expect(painted(0)).toBe('1 → 1000000000000000');
        expect(painted(2)).toBe('1000000000000000');
    });

    it('auto-fits a source column by the edits and recalculated results it paints', async () => {
        const canvas_context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue({
                font: '',
                measureText: (text: string) => ({ width: text.length * 7 }),
            } as unknown as CanvasRenderingContext2D);
        onTestFinished(() => canvas_context.mockRestore());
        grid_mock.get_row.mockImplementation(() => [
            { raw: '1', formatted: '1', bold: false, italic: false, rawType: 'number', formula: '=C1/9' },
            { raw: '1', formatted: '1', bold: false, italic: false, rawType: 'number' },
        ] as any);
        grid_mock.sampled_row_count = 1;
        const auto_fit_ref: { current: (() => Record<number, number> | null) | null } = { current: null };
        const sheet_meta = { ...props().sheet_meta, columnCount: 2 };
        const column_projection = { visible_to_source: [0, 1], source_to_visible: [0, 1], hidden_count: 0 };
        const shown = props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            sheet_meta,
            column_projection,
            auto_fit_ref,
            formula_results: new Map([['0:0', '2.11111111111111']]),
            initial_edits: { '0:1': { value: '0.123456789012345', base: '1' } },
        });
        await render_grid(shown);
        const painted = (column: number) => {
            const content = (grid_mock.props!.getCellContent as (cell: [number, number]) => {
                displayData?: string;
                data?: string | { lines: Array<Array<{ text: string }>> };
            })([column, 0]);
            return typeof content.data === 'object'
                ? content.data.lines.flat().map((part) => part.text).join('')
                : content.displayData;
        };
        // The loaded text is 1; the cells paint 1 → 2.111111111 and 0.123456789.
        expect(painted(0)).toBe('1 → 2.111111111');
        expect(painted(1)).toBe('0.123456789');
        const widths = auto_fit_ref.current!()!;
        expect(widths[0]).toBe('1 → 2.111111111'.length * 7 + 16);
        expect(widths[1]).toBe('0.123456789'.length * 7 + 16);
    });

    /** A 7-px-per-character canvas, a 2-column sheet with `b` loaded, and its auto-fit. */
    const render_auto_fit = async (overrides: Partial<GridShellProps>) => {
        const canvas_context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue({
                font: '',
                measureText: (text: string) => ({ width: text.length * 7 }),
            } as unknown as CanvasRenderingContext2D);
        onTestFinished(() => canvas_context.mockRestore());
        grid_mock.get_row.mockImplementation(() => [
            { raw: 'b', formatted: 'b', bold: false, italic: false },
            { raw: 'b', formatted: 'b', bold: false, italic: false },
        ] as any);
        const auto_fit_ref: { current: (() => Record<number, number> | null) | null } = { current: null };
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            sheet_meta: { ...props().sheet_meta, columnCount: 2, rowCount: 2, sourceRowCount: 2 },
            row_count: 2,
            column_projection: { visible_to_source: [0, 1], source_to_visible: [0, 1], hidden_count: 0 },
            auto_fit_ref,
            ...overrides,
        }));
        return auto_fit_ref;
    };
    const painted_text = (column: number, row: number) => {
        const content = (grid_mock.props!.getCellContent as (cell: [number, number]) => {
            displayData?: string;
            data?: string | { lines: Array<Array<{ text: string }>> };
        })([column, row]);
        return typeof content.data === 'object'
            ? content.data.lines.flat().map((part) => part.text).join('')
            : content.displayData;
    };

    it('auto-fits a masked follower by its pending text and keeps plain cells at their measured width', async () => {
        const { all_workbook_formula_cells_impact } = await import('../formula-dependencies');
        const { grid_formula_impact } = await import('../webview/formula-grid-impact');
        grid_mock.sampled_row_count = 2;
        const owners = all_workbook_formula_cells_impact([{ formulaCells: [0, 1] }]).forSheet(0);
        const auto_fit_ref = await render_auto_fit({
            pending_formula_impact: grid_formula_impact(owners, {
                onEdit: [], outputs: [{ firstRow: 0, lastRow: 1, firstColumn: 1, lastColumn: 1 }],
            }),
        });
        const literal = 'plain value';
        const cache = 'a very long cached value';
        const text = (value: string) => ({ raw: value, formatted: value, bold: false, italic: false });
        grid_mock.get_row.mockImplementation((r = 0) => [text(literal), r ? text(cache) : { ...text(''), formula: '=A1:A2' }] as any);
        expect(painted_text(1, 1)).toBe('??');
        const widths = auto_fit_ref.current!()!;
        expect(widths[0]).toBe(literal.length * 7 + 16);
        expect(widths[1]).toBe(40); // minimum width for the two question marks
    });

    it('auto-fits a source column by what a Pending Appended Row paints: a formula result, a number through General', async () => {
        grid_mock.sampled_row_count = 2;
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['appended'], {
            id: 'xlsx-template',
            format: { kind: 'xlsx', templateSourceRow: 0, styleFingerprint: 'style', cellStyleIndexes: [null, null] },
        }, 1);
        pending.set_cell('session', 'appended', 0, { value: '=19/9' });
        pending.set_cell('session', 'appended', 1, { value: '1000000000000000' });
        const auto_fit_ref = await render_auto_fit({
            edit_syntax: 'markdown',
            pending_row_store: pending,
            // The appended row is prospective row 2.
            formula_results: new Map([['2:0', '2.11111111111111']]),
        });
        expect(painted_text(0, 2)).toBe('2.111111111');
        expect(painted_text(1, 2)).toBe('1E+15');
        const widths = auto_fit_ref.current!()!;
        expect(widths[0]).toBe('2.111111111'.length * 7 + 16);
        expect(widths[1]).toBe('1E+15'.length * 7 + 16);
    });

    it('keeps a Pending Appended Row wrapping while a toolbar fit is active', async () => {
        grid_mock.sampled_row_count = 2;
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['appended'], {
            id: 'xlsx-template',
            format: { kind: 'xlsx', templateSourceRow: 0, styleFingerprint: 'style', cellStyleIndexes: [null, null] },
        }, 1);
        pending.set_cell('session', 'appended', 1, { value: 'a value longer than the fit ceiling allows' });
        await render_auto_fit({
            edit_syntax: 'markdown',
            pending_row_store: pending,
            auto_fit_active: true,
            column_widths: { 1: MAX_AUTO_FIT_COLUMN_WIDTH_PX },
        });

        // The fit's width ceiling can leave a long value wider than its column;
        // it wraps, as a loaded row's does, rather than clipping until Save.
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { allowWrapping?: boolean };
        expect(get_cell_content([1, 2]).allowWrapping).toBe(true);
    });

    it('auto-fits a source column by what a Pending Inserted Row paints', async () => {
        grid_mock.sampled_row_count = 2;
        const pending = create_pending_row_store({ session_id: 'session' });
        expect(pending.install({ session_id: 'session' }, {
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
            appendedRows: [{
                id: 'inserted',
                origin: 'insert',
                cells: { 1: { value: 'a long inserted value' } },
                formatTemplateId: 'plain',
                createdOrder: 1,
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
        })).toBe(true);
        const auto_fit_ref = await render_auto_fit({ pending_row_store: pending });
        expect(painted_text(1, 1)).toBe('a long inserted value');
        const widths = auto_fit_ref.current!()!;
        expect(widths[0]).toBe(40);
        expect(widths[1]).toBe('a long inserted value'.length * 7 + 16);
    });

    it('auto-fits with no loaded rows, by the Pending Rows alone', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['appended'], { id: 'plain', format: { kind: 'none' } }, 1);
        pending.set_cell('session', 'appended', 0, { value: 'only row' });
        const auto_fit_ref = await render_auto_fit({ pending_row_store: pending });
        expect(auto_fit_ref.current!()![0]).toBe('only row'.length * 7 + 16);
    });

    it('measures at most as many Pending Rows as loaded rows, spread across them', async () => {
        const measured: string[] = [];
        const canvas_context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue({
                font: '',
                measureText: (text: string) => {
                    measured.push(text);
                    return { width: text.length * 7 };
                },
            } as unknown as CanvasRenderingContext2D);
        onTestFinished(() => canvas_context.mockRestore());
        // 5,000 rows: every third is measured, the last among them.
        const ids = Array.from({ length: 5_000 }, (_, index) => `row-${index}`);
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ids, { id: 'plain', format: { kind: 'none' } }, 1);
        ids.forEach((id, index) => pending.set_cell('session', id, 0, {
            value: index === 4_998 ? 'the widest value' : 'x',
        }));
        const auto_fit_ref: { current: (() => Record<number, number> | null) | null } = { current: null };
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            auto_fit_ref,
        }));
        measured.length = 0;
        expect(auto_fit_ref.current!()![0]).toBe('the widest value'.length * 7 + 16);
        expect(measured).toHaveLength(Math.ceil(5_000 / 3));
    }, 60_000);

    it('does not invalidate formulas for a hyperlink-only edit', async () => {
        grid_mock.get_row.mockImplementation(() => [{
            raw: '2', formatted: '2', bold: false, italic: false,
        }, {
            raw: '4', formatted: '$4.00', bold: false, italic: false,
            formula: '=A1*2',
        }] as any);
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            sheet_meta: {
                ...props().sheet_meta,
                columnCount: 2,
            },
            column_projection: {
                visible_to_source: [0, 1],
                source_to_visible: [0, 1],
                hidden_count: 0,
            },
            initial_edits: {
                '0:0': {
                    value: '2',
                    base: '2',
                    link: { kind: 'external', target: 'https://new.test/' },
                    baseLink: null,
                },
            },
        }));
        const cell = (grid_mock.props!.getCellContent as
            (location: [number, number]) => {
                displayData: string;
                clipboardData?: {
                    formula?: string;
                    location: [number, number];
                    gridLocation: [number, number];
                };
            })([1, 0]);
        expect(cell.displayData).toBe('$4.00');
        expect(cell.clipboardData).toMatchObject({
            formula: '=A1*2',
            location: [1, 0],
            gridLocation: [1, 0],
        });
    });

    it('keeps a CSV value beginning with equals as literal text', async () => {
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'plain',
            initial_edits: {
                '0:0': { value: '=not a formula', base: 'source-a' },
            },
        }));
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { kind: string; displayData: string };
        expect(get_cell_content([0, 0])).toMatchObject({
            kind: 'text',
            displayData: '=not a formula',
        });
    });

    it('keeps formula-shaped XLSX rich text literal even if a result is present', async () => {
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            initial_edits: {
                '0:0': {
                    value: '=1+1',
                    base: 'source-a',
                    valueRuns: {
                        runs: [{ text: '=1+1', style: { bold: true } }],
                    },
                },
            },
            formula_results: new Map([['0:0', '2']]),
        }));
        const cell = (grid_mock.props!.getCellContent as
            (location: [number, number]) => {
                copyData: string;
                data: { lines: Array<Array<{ text: string }>> };
            })([0, 0]);

        expect(cell.copyData).toBe('=1+1');
        expect(cell.data.lines.flat().map((part) => part.text).join('')).toBe('=1+1');
    });

    it('formats dirty runs that reduce to the cell font as a scalar', async () => {
        grid_mock.get_row.mockImplementation(() => [{
            raw: '1234.5',
            formatted: '1,234.50',
            bold: true,
            italic: false,
            rawType: 'number' as const,
            numberFormat: { code: '#,##0.00' },
        }, null, null] as any);
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            initial_edits: {
                '0:0': {
                    value: '9876.5',
                    base: '1234.5',
                    valueRuns: { runs: [{ text: '9876.5', style: { bold: true } }] },
                },
            },
        }));
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data: string; displayData: string };
        const cell = get_cell_content([0, 0]);
        // The editor still receives Markdown spelling, while the canvas receives
        // the formatted scalar preview under the cell's whole-cell bold style.
        expect(cell.data).toBe('**9876.5**');
        expect(cell.displayData).toBe('9,876.50');
    });

    it('keeps dirty runs that differ from the cell font as literal rich text', async () => {
        grid_mock.get_row.mockImplementation(() => [{
            raw: '1234.5',
            formatted: '1,234.50',
            bold: true,
            italic: false,
            rawType: 'number' as const,
            numberFormat: { code: '#,##0.00' },
        }, null, null] as any);
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            initial_edits: {
                '0:0': {
                    value: '9876.5',
                    base: '1234.5',
                    valueRuns: { runs: [{ text: '9876.5' }] },
                },
            },
        }));
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => {
                copyData: string;
                data: { kind: string; lines: { text: string; style?: { bold?: true } }[][] };
            };
        const cell = get_cell_content([0, 0]);
        expect(cell.copyData).toBe('9876.5');
        expect(cell.data).toMatchObject({
            kind: 'rich-text',
            lines: [[{ text: '9876.5' }]],
        });
        expect(cell.data.lines[0][0].style).toBeUndefined();
    });

    it('uses the same literal rich edit in the overflow tooltip', async () => {
        vi.useFakeTimers();
        grid_mock.get_row.mockImplementation(() => [{
            raw: '1234.5',
            formatted: '1,234.50',
            bold: true,
            italic: false,
            rawType: 'number' as const,
            numberFormat: { code: '#,##0.00' },
        }, null, null] as any);
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            column_widths: { 0: 20, 1: 150, 2: 200 },
            initial_edits: {
                '0:0': {
                    value: '9876.5',
                    base: '1234.5',
                    valueRuns: { runs: [{ text: '9876.5' }] },
                },
            },
        }));
        const on_item_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;
        await act(async () => {
            on_item_hovered({
                kind: 'cell', location: [0, 0], buttons: 0,
                bounds: { x: 30, y: 10, width: 20, height: 36 },
                localEventX: 10, localEventY: 18,
            });
            await vi.runAllTimersAsync();
        });
        expect(container!.querySelector('[role="tooltip"]')?.textContent)
            .toBe('9876.5');
    });

    it('uses the painted formula result in the overflow tooltip', async () => {
        vi.useFakeTimers();
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            column_widths: { 0: 20, 1: 150, 2: 200 },
            initial_edits: {
                '0:0': { value: '=1+1', base: 'source-a' },
            },
            formula_results: new Map([['0:0', '2']]),
        }));
        const cell = (grid_mock.props!.getCellContent as
            (location: [number, number]) => {
                data: { lines: Array<Array<{ text: string }>> };
            })([0, 0]);
        expect(cell.data.lines.flat().map((part) => part.text).join(''))
            .toBe('source-a → 2');

        const on_item_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;
        await act(async () => {
            on_item_hovered({
                kind: 'cell', location: [0, 0], buttons: 0,
                bounds: { x: 30, y: 10, width: 20, height: 36 },
                localEventX: 10, localEventY: 18,
            });
            await vi.runAllTimersAsync();
        });
        expect(container!.querySelector('[role="tooltip"]')?.textContent)
            .toBe('source-a → 2');
    });

    it.each([false, true])('repaints a TRANSPOSE follower with an offscreen anchor (clear-only %s)', async fallback => {
        const { XlsxDataSource } = await import('../data-source/xlsx-source');
        const { compile_workbook_formula_graph } = await import('../formula-dependencies');
        const { grid_formula_impact } = await import('../webview/formula-grid-impact');
        const data = await XlsxDataSource.create(readFileSync('src/test/fixtures/cache-groups/transpose.xlsx'));
        const sheets = data.meta().sheets;
        if (fallback) sheets[0].formulaCache!.unknownOutput = true;
        const graph = compile_workbook_formula_graph(sheets);
        const plan = graph.invalidatedBy([{ sheetIndex: 0, row: 2, column: 0 }]);
        expect(!!plan.clearOnly).toBe(fallback);
        const impact = grid_formula_impact(plan.forSheet(0), sheets[0].formulaCache);
        // Sorted rows and hidden B. D1 is at display [2,1], while C1 is offscreen.
        grid_mock.source_row_for_display = r => [3, 0, 1, 2][r];
        grid_mock.get_row.mockImplementation((r = 0) => data.read_rows(0, mock_get_source_row(r)!, 1).rows[0] as any);
        const initial = props({
            sheet_meta: sheets[0], row_count: 4, edit_syntax: 'markdown',
            column_projection: { visible_to_source: [0, 2, 3, 4], source_to_visible: [0, undefined, 1, 2, 3], hidden_count: 1 },
            source_formula_results: new Map([['0:3', '3']]),
        });
        const GridShell = await render_grid(initial);
        const visible = grid_mock.props!.onVisibleRegionChanged as (region: {
            x: number; y: number; width: number; height: number;
        }) => void;
        act(() => visible({ x: 2, y: 1, width: 1, height: 1 }));
        const painted = (column: number) => painted_text(column, 1);
        expect(painted(2)).toBe('3');
        for (const dirty of [true, false, true, false]) {
            grid_mock.update_cells.mockClear();
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, pending_formula_impact: dirty ? impact : undefined }));
            });
            expect(grid_mock.update_cells).toHaveBeenCalledWith([{ cell: [2, 1] }]);
            expect(painted(2)).toBe(dirty ? '??' : '3');
            // A newly visible cell reads the current mask without waiting for the host.
            expect(painted(3)).toBe(dirty ? '??' : '4');
            if (dirty) expect(painted(1)).toContain('??');
        }
    });

    it('shows ?? only inside the stored SEQUENCE spill after editing its input', async () => {
        const { XlsxDataSource } = await import('../data-source/xlsx-source');
        const { plan_workbook_formula_recalculation } = await import('../formula-dependencies');
        const { grid_formula_impact } = await import('../webview/formula-grid-impact');
        const data = await XlsxDataSource.create(readFileSync('src/test/fixtures/cache-groups/sequence.xlsx'));
        const sheets = data.meta().sheets;
        const plan = plan_workbook_formula_recalculation(sheets, [
            { sheetIndex: 0, row: 0, column: 0, value: '2', writesFormula: false },
        ]);
        grid_mock.get_row.mockImplementation((r = 0) => data.read_rows(0, r, 1).rows[0] as any);
        await render_grid(props({
            sheet_meta: sheets[0], row_count: 4, edit_syntax: 'markdown',
            column_projection: { visible_to_source: [0, 1, 2, 3], source_to_visible: [0, 1, 2, 3], hidden_count: 0 },
            pending_formula_impact: grid_formula_impact(plan.impact.forSheet(0), sheets[0].formulaCache),
        }));
        expect([1, 2, 3].map(row => painted_text(3, row))).toEqual(['??', '??', '99']);
    });

    it('repaints a moved SUM and unsupported ROW() with their actual prospective results', async () => {
        const { XlsxDataSource } = await import('../data-source/xlsx-source');
        const { calculate_workbook_formulas, displayed_formula_result } = await import('../formula-calculation');
        const { compile_workbook_formula_graph, workbook_impact_with_cells } = await import('../formula-dependencies');
        const { layout_affected_formula_cells, prospective_formula_request, prospective_formula_targets }
            = await import('../webview/formula-anchor-model');
        const data = await XlsxDataSource.create(readFileSync('src/test/fixtures/cache-groups/moved-total.xlsx'));
        const sheets = data.meta().sheets;
        const changes_for = () => ({
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            rowLayout: {
                runs: [{ kind: 'source' as const, start: 0, count: 3 }],
                removedSourceRows: [{ start: 0, count: 1 }], discardedPendingRows: [],
            },
        });
        const workbook = webview_formula_workbook(true, sheets, changes_for);
        const request = prospective_formula_request({ workbook, changes_for, edits: [], pending_edits: [] });
        const roots = layout_affected_formula_cells(workbook, sheets);
        const impact = workbook_impact_with_cells(compile_workbook_formula_graph(sheets).invalidatedBy(roots), roots);
        const { targets } = prospective_formula_targets(workbook, impact, request.editTargets);
        grid_mock.get_row.mockImplementation((r = 0) => data.read_rows(0, r, 1).rows[0] as any);
        const initial = props({
            sheet_meta: sheets[0], row_count: 3, formula_anchor_workbook: workbook, formula_results_prospective: true,
            column_projection: { visible_to_source: [0, 1], source_to_visible: [0, 1], hidden_count: 0 },
            pending_formula_impact: impact.forSheet(0),
        });
        const GridShell = await render_grid(initial);
        const visible = grid_mock.props!.onVisibleRegionChanged as (region: {
            x: number; y: number; width: number; height: number;
        }) => void;
        act(() => visible({ x: 0, y: 1, width: 2, height: 2 }));
        expect(painted_text(0, 2)).toContain('??');
        grid_mock.update_cells.mockClear();
        const results = calculate_workbook_formulas(data, { ...request, targets });
        const formula_results = new Map(results.map(r => [`${r.row}:${r.column}`, displayed_formula_result(r)]));
        expect(formula_results.get('1:0')).toBe('6');
        expect(formula_results.get('1:1')).toBe('?? (unsupported function)');
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...initial, formula_results }));
        });
        expect(grid_mock.update_cells).toHaveBeenCalledWith([{ cell: [0, 2] }, { cell: [1, 2] }]);
        expect(painted_text(0, 2)).toBe('11 → 6');
        expect(painted_text(1, 2)).toBe('3 → ?? (unsupported function)');
    });

    it('paints a textless what-if anchor and masks its follower until undo', async () => {
        const { all_workbook_formula_cells_impact } = await import('../formula-dependencies');
        const { grid_formula_impact } = await import('../webview/formula-grid-impact');
        grid_mock.get_row.mockImplementation(() => [null, null, {
            raw: '6', formatted: '6', bold: false, italic: false, rawType: 'number',
        }, {
            raw: '9', formatted: '9', bold: false, italic: false, rawType: 'number',
        }] as any);
        const owners = all_workbook_formula_cells_impact([{ formulaCells: [1, 2] }]).forSheet(0);
        const initial = props({
            sheet_meta: { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2, columnCount: 4 },
            column_projection: { visible_to_source: [0, 2, 3], source_to_visible: [0, undefined, 1, 2], hidden_count: 1 },
            pending_formula_impact: grid_formula_impact(owners, {
                onEdit: [], outputs: [{ firstRow: 1, lastRow: 1, firstColumn: 2, lastColumn: 3 }],
            }),
        });
        const GridShell = await render_grid(initial);
        expect(painted_text(1, 1)).toBe('6 → ??'); // C2 with B hidden
        expect(painted_text(2, 1)).toBe('??');
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...initial, pending_formula_impact: undefined }));
        });
        expect(painted_text(1, 1)).toBe('6');
        expect(painted_text(2, 1)).toBe('9');
    });

    it('refreshes a hovered dependent formula when its result settles', async () => {
        vi.useFakeTimers();
        grid_mock.get_row.mockImplementation(() => [{
            raw: '4',
            formatted: '4',
            bold: false,
            italic: false,
            rawType: 'number' as const,
            formula: '=B1*2',
        }, null, null] as any);
        const impact = {
            size: 1,
            has: (row: number, column: number) => row === 0 && column === 0,
            *keys() { yield '0:0'; },
            *cells() { yield { row: 0, column: 0 }; },
        };
        const initial = props({
            show_formatting: true,
            column_widths: { 0: 20, 1: 150, 2: 200 },
            pending_formula_impact: impact,
            source_formula_results: new Map([['0:0', '4']]),
        });
        const GridShell = await render_grid(initial);
        const painted_text = () => {
            const cell = (grid_mock.props!.getCellContent as
                (location: [number, number]) => {
                    data: { lines: Array<Array<{ text: string }>> };
                })([0, 0]);
            return cell.data.lines.flat().map((part) => part.text).join('');
        };
        expect(painted_text()).toBe('4 → ??');

        const on_item_hovered = grid_mock.props!.onItemHovered as
            (args: Record<string, unknown>) => void;
        await act(async () => {
            on_item_hovered({
                kind: 'cell', location: [0, 0], buttons: 0,
                bounds: { x: 30, y: 10, width: 20, height: 36 },
                localEventX: 10, localEventY: 18,
            });
            await vi.runAllTimersAsync();
        });
        expect(container!.querySelector('[role="tooltip"]')?.textContent)
            .toBe('4 → ??');

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                formula_results: new Map([['0:0', '6']]),
            }));
        });
        await act(async () => {
            await vi.runAllTimersAsync();
        });
        expect(painted_text()).toBe('4 → 6');
        expect(container!.querySelector('[role="tooltip"]')?.textContent)
            .toBe('4 → 6');
    });

    it('still substitutes the dirty text when the value itself changed', async () => {
        grid_mock.get_row.mockImplementation(() => [
            { raw: '1234.5', formatted: '1,234.50', bold: false, italic: false },
            { raw: 'hidden-b', formatted: 'hidden-b', bold: false, italic: false },
            { raw: 'source-c', formatted: 'source-c', bold: false, italic: false },
        ] as any);
        await render_grid(props({
            show_formatting: true,
            editing_session_held: true,
            csv_editable: true,
            initial_edits: {
                '0:0': {
                    value: 'typed',
                    base: '1234.5',
                    link: { kind: 'external', target: 'https://a.test/' },
                    baseLink: null,
                },
            },
        }));
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data: { lines: Array<Array<{ text: string }>> } };
        const { data } = get_cell_content([0, 0]);
        expect(data).toMatchObject({ hyperlink: { target: 'https://a.test/' } });
        expect(data.lines.flat().map((part) => part.text).join('')).toBe('typed');
    });
});

// The append dock replaced Glide's trailing append row, so the append tests
// drive the real control: open the launcher, then activate quick add.
function append_launcher(): HTMLButtonElement | null {
    return document.querySelector('.append-dock-launcher');
}

async function open_append_dock(): Promise<void> {
    const launcher = append_launcher();
    if (!launcher) throw new Error('append dock launcher is not rendered');
    await act(async () => { launcher.click(); });
}

async function quick_add_rows(count = 1): Promise<void> {
    if (count !== 1) {
        const input = field('append-dock-count') as HTMLInputElement;
        await act(async () => set_input_value(input, String(count)));
    }
    const add = button(count === 1 ? 'Add row' : `Add ${count} rows`);
    // Not awaited to settlement: the click issues a host admission the test
    // resolves itself, so awaiting the handler here would deadlock.
    await act(async () => { add.click(); });
}

describe('GridShell edit-admission lifetime', () => {
    const editable = (overrides: Partial<GridShellProps> = {}) => props({
        editing_session_held: true,
        edit_activation_id: 1,
        csv_editable: true,
        edit_session_id: 'session-1',
        ...overrides,
    });
    const cell_is_editable = () => {
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { allowOverlay: boolean };
        return get_cell_content([0, 0]).allowOverlay;
    };

    it('drops a host append admission after the committed edit activation closes', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        let settle_admission!: (result: AppendRowsAdmission | undefined) => void;
        const on_append_rows = vi.fn(() => new Promise<
            AppendRowsAdmission | undefined
        >((resolve) => { settle_admission = resolve; }));
        await render_grid(editable({
            editing_ref,
            pending_row_store: pending,
            on_append_rows,
        }));
        await open_append_dock();
        await quick_add_rows();
        await vi.waitUntil(() => on_append_rows.mock.calls.length === 1);

        await act(async () => editing_ref.current!.stop_edit_admission());
        const settle = vi.fn();
        await act(async () => {
            settle_admission({
                rowIds: ['host-row-1'],
                formatTemplate: { id: 'plain', format: { kind: 'none' } },
                appendBasis: {
                    sourceRowCount: 1,
                    provisionalStartRow: 1,
                    columnCount: 3,
                    schemaFingerprint: 'schema',
                },
                settle,
            });
        });
        await vi.waitUntil(() => settle.mock.calls.length === 1);

        expect(pending.snapshot().appendedRows).toEqual([]);
        expect(settle).toHaveBeenCalledWith(false);
    });

    it('installs an append admission through its own committed busy affordance', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        let settle_admission!: (result: AppendRowsAdmission | undefined) => void;
        const on_append_rows = vi.fn(() => new Promise<
            AppendRowsAdmission | undefined
        >((resolve) => { settle_admission = resolve; }));
        const initial = editable({
            pending_row_store: pending,
            on_append_rows,
        });
        const GridShell = await render_grid(initial);
        await open_append_dock();
        await quick_add_rows();
        await vi.waitUntil(() => on_append_rows.mock.calls.length === 1);

        // App commits this prop while the host owns the request. It is an
        // affordance fence, not evidence that the activation which issued the
        // request has gone stale. The dock stays mounted across it and shows a
        // busy state rather than vanishing under its own request.
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                append_in_flight: true,
            }));
        });
        expect(append_launcher()).not.toBeNull();
        expect(button('Adding…').disabled).toBe(true);

        const settle = vi.fn();
        await act(async () => {
            settle_admission({
                rowIds: ['host-row-1'],
                formatTemplate: { id: 'plain', format: { kind: 'none' } },
                appendBasis: {
                    sourceRowCount: 1,
                    provisionalStartRow: 1,
                    columnCount: 3,
                    schemaFingerprint: 'schema',
                },
                settle,
            });
        });
        await vi.waitUntil(() => settle.mock.calls.length === 1);

        expect(pending.snapshot().appendedRows.map((row) => row.id))
            .toEqual(['host-row-1']);
        expect(settle).toHaveBeenCalledWith(true);
    });

    it('serializes two rapid append gestures instead of dropping the second', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const resolvers: Array<(result: AppendRowsAdmission | undefined) => void> = [];
        const on_append_rows = vi.fn(() => new Promise<AppendRowsAdmission | undefined>(
            (resolve) => { resolvers.push(resolve); },
        ));
        await render_grid(editable({
            pending_row_store: pending,
            on_append_rows,
        }));
        // Tab past the last cell, then quick add before the host has answered
        // it. Neither control repeats its own request while it is in flight:
        // the dock latches busy, and the grid holds keys typed after the Tab
        // for the new row.
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: {
                cell: [1, 0],
                range: { x: 1, y: 0, width: 1, height: 1 },
                rangeStack: [],
            },
        }));
        const on_key_down = grid_mock.props!.onKeyDown as
            (args: Record<string, unknown>) => void;
        const press_tab = () => on_key_down({
            key: 'Tab',
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            cancel: () => {},
            preventDefault: () => {},
        });
        await act(async () => { press_tab(); });
        await open_append_dock();
        await quick_add_rows();
        await vi.waitUntil(() => on_append_rows.mock.calls.length === 1);

        const first_settle = vi.fn();
        await act(async () => resolvers[0]({
            rowIds: ['host-row-1'],
            formatTemplate: { id: 'plain', format: { kind: 'none' } },
            appendBasis: {
                sourceRowCount: 1,
                provisionalStartRow: 1,
                columnCount: 3,
                schemaFingerprint: 'schema',
            },
            settle: first_settle,
        }));
        await vi.waitUntil(() => on_append_rows.mock.calls.length === 2);

        const second_settle = vi.fn();
        await act(async () => resolvers[1]({
            rowIds: ['host-row-2'],
            formatTemplate: { id: 'plain', format: { kind: 'none' } },
            appendBasis: {
                sourceRowCount: 1,
                provisionalStartRow: 1,
                provisionalRowCount: 2,
                columnCount: 3,
                schemaFingerprint: 'schema',
            },
            settle: second_settle,
        }));
        await vi.waitUntil(() =>
            pending.snapshot().appendedRows.length === 2);

        expect(pending.snapshot().appendedRows.map((row) => row.id))
            .toEqual(['host-row-1', 'host-row-2']);
        expect(first_settle).toHaveBeenCalledWith(true);
        expect(second_settle).toHaveBeenCalledWith(true);
    });

    it('rejects a paste admission when unrelated pending topology changes before projection', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        pending.append_rows('session-1', ['pending-a', 'pending-b'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        let resolve_admission!: (result: AppendRowsAdmission | undefined) => void;
        const on_append_rows = vi.fn(() => new Promise<
            AppendRowsAdmission | undefined
        >((resolve) => { resolve_admission = resolve; }));
        await render_grid(editable({
            pending_row_store: pending,
            on_append_rows,
        }));
        const topology_before = grid_mock.props!.pasteTopologyKey;
        const admit_for_paste = grid_mock.props!.onPasteRowsNeeded as (
            count: number,
            topology_key: unknown,
        ) => Promise<unknown>;
        const completion = admit_for_paste(1, topology_before);
        await vi.waitUntil(() => on_append_rows.mock.calls.length === 1);

        const settle = vi.fn((accepted: boolean) => {
            if (accepted) pending.remove_rows('session-1', new Set(['pending-a']));
        });
        let result: unknown;
        await act(async () => {
            resolve_admission({
                rowIds: ['host-row-1'],
                formatTemplate: { id: 'plain', format: { kind: 'none' } },
                appendBasis: {
                    sourceRowCount: 1,
                    provisionalStartRow: 1,
                    provisionalRowCount: 3,
                    columnCount: 3,
                    schemaFingerprint: 'schema',
                },
                settle,
            });
            result = await completion;
        });

        expect(result).toBe(false);
        expect(settle).toHaveBeenCalledWith(true);
        expect(pending.snapshot().appendedRows.map((row) => row.id))
            .toEqual(['pending-b']);
    });

    it('answers a paste admission once App has rendered its answer, so the paste then lands on the row', async () => {
        // App marks the row request in flight while the host has it, and the
        // grid takes no edit until App renders the answer. Resolved before
        // that, the paste would meet a grid that refuses it.
        const pending = create_pending_row_store({ session_id: 'session-1' });
        let settle_admission!: (result: AppendRowsAdmission | undefined) => void;
        const on_append_rows = vi.fn(() => new Promise<
            AppendRowsAdmission | undefined
        >((resolve) => { settle_admission = resolve; }));
        const history = create_history_store();
        const initial = editable({
            pending_row_store: pending,
            on_append_rows,
            history_store: history,
        });
        const GridShell = await render_grid(initial);
        // The admission polls each animation frame for the rows to render.
        // The test runs the frames itself, so it can tell when the poll has
        // stopped to wait for App's answer.
        const frames: FrameRequestCallback[] = [];
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        onTestFinished(() => raf.mockRestore());
        const run_frames = async () => {
            await act(async () => {
                for (const callback of frames.splice(0)) callback(0);
            });
        };
        const admit_for_paste = grid_mock.props!.onPasteRowsNeeded as (
            count: number,
            topology_key: unknown,
        ) => Promise<unknown>;
        let admitted: unknown;
        void admit_for_paste(1, grid_mock.props!.pasteTopologyKey).then((result) => { admitted = result; });
        await vi.waitUntil(() => on_append_rows.mock.calls.length === 1);
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...initial, append_in_flight: true }));
        });
        await act(async () => {
            settle_admission({
                rowIds: ['host-row-1'],
                formatTemplate: { id: 'plain', format: { kind: 'none' } },
                appendBasis: {
                    sourceRowCount: 1,
                    provisionalStartRow: 1,
                    columnCount: 3,
                    schemaFingerprint: 'schema',
                },
                settle: vi.fn(),
            });
        });
        // The row is in the grid. The poll's next frame finds it there, and
        // the poll asks for no more frames: it waits for App's answer.
        await vi.waitUntil(() => grid_mock.props!.rows === 2);
        await run_frames();
        expect(frames).toEqual([]);
        expect(admitted).toBeUndefined();
        raf.mockRestore();

        await act(async () => {
            root!.render(React.createElement(GridShell, { ...initial, append_in_flight: false }));
        });
        await vi.waitFor(async () => {
            await act(async () => {});
            expect(admitted).toBeDefined();
        });
        expect(admitted).not.toBe(false);
        const paste = grid_mock.props!.onCellsEdited as (
            items: readonly {
                location: [number, number];
                value: { kind: string; data: string };
                targetRowIdentity?: { kind: 'pending'; pendingRowId: string };
                targetSourceColumn?: number;
            }[],
            source: string,
        ) => unknown;
        let result: unknown;
        await act(async () => {
            result = paste([{
                location: [0, 1],
                value: { kind: 'text', data: 'below' },
                targetRowIdentity: { kind: 'pending', pendingRowId: 'host-row-1' },
                targetSourceColumn: 0,
            }], 'paste');
        });
        expect(result).not.toBe('refused');
        expect(pending.snapshot().appendedRows[0]?.cells[0]?.value).toBe('below');
        const undo = peek_history(history.snapshot(), 'undo');
        expect(undo.kind === 'available' ? undo.entry.action.label : undo.kind).toBe('Paste');
    });

    it('ends a paste waiting on App\'s answer quietly when its grid goes away, taking its rows back', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        let settle_admission!: (result: AppendRowsAdmission | undefined) => void;
        const on_append_rows = vi.fn(() => new Promise<
            AppendRowsAdmission | undefined
        >((resolve) => { settle_admission = resolve; }));
        const initial = editable({ pending_row_store: pending, on_append_rows });
        const GridShell = await render_grid(initial);
        const admit_for_paste = grid_mock.props!.onPasteRowsNeeded as (
            count: number,
            topology_key: unknown,
        ) => Promise<unknown>;
        let admitted: unknown;
        void admit_for_paste(1, grid_mock.props!.pasteTopologyKey).then((result) => { admitted = result; });
        await vi.waitUntil(() => on_append_rows.mock.calls.length === 1);
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...initial, append_in_flight: true }));
        });
        await act(async () => {
            settle_admission({
                rowIds: ['host-row-1'],
                formatTemplate: { id: 'plain', format: { kind: 'none' } },
                appendBasis: {
                    sourceRowCount: 1,
                    provisionalStartRow: 1,
                    columnCount: 3,
                    schemaFingerprint: 'schema',
                },
                settle: vi.fn(),
            });
        });
        await vi.waitUntil(() => grid_mock.props!.rows === 2);

        await act(async () => root!.unmount());
        root = null;
        await vi.waitFor(() => expect(admitted).toBe(false));
        expect(pending.snapshot().appendedRows).toEqual([]);
    });

    it('keeps an edit admission fenced across an ordinary rerender', async () => {
        // A failed close/reload remains fenced. The boundary is a real new
        // activation, not "some render happened after stop_edit_admission".
        const editing_ref = React.createRef<EditingHandle | null>();
        const initial = editable({ editing_ref });
        const GridShell = await render_grid(initial);
        expect(cell_is_editable()).toBe(true);

        await act(async () => editing_ref.current!.stop_edit_admission());
        expect(cell_is_editable()).toBe(false);

        await act(async () => {
            root!.render(React.createElement(GridShell, { ...initial }));
        });
        expect(cell_is_editable()).toBe(false);
    });

    it('reopens cell editing for a new edit-mode activation in the same session', async () => {
        // The desktop host deliberately reuses an already-owned session ID. The
        // close fence belongs to the activation that raised it, so false→true
        // must open a new one without requiring a remount or a different ID.
        const editing_ref = React.createRef<EditingHandle | null>();
        const initial = editable({ editing_ref });
        const GridShell = await render_grid(initial);
        expect(cell_is_editable()).toBe(true);

        await act(async () => editing_ref.current!.stop_edit_admission());
        expect(cell_is_editable()).toBe(false);

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                editing_session_held: false,
            }));
        });
        expect(cell_is_editable()).toBe(false);

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...initial,
                editing_session_held: true,
                edit_activation_id: 2,
            }));
        });
        expect(cell_is_editable()).toBe(true);
        const close_overlay = await open_tracking_overlay([0, 0], 'source-a');
        expect(document.querySelector('.cell-editor-input')).not.toBeNull();
        await close_overlay();
    });

    it('does not let an abandoned re-entry render reopen the mounted admission', async () => {
        // Reproduce the concurrent-render leak directly. The committed tree is
        // fenced and inactive, then a transition renders the next activation far
        // enough to execute GridShell before a sibling suspends it. The mounted
        // imperative handle must still observe activation 1 until React commits 2.
        const editing_ref = React.createRef<EditingHandle | null>();
        const store = create_edit_session_store({ session_id: 'session-1' });
        const initial = editable({ editing_ref, edit_session: store });
        vi.resetModules();
        vi.stubGlobal('acquireVsCodeApi', () => ({
            postMessage: grid_mock.post_message,
            getState: vi.fn(),
            setState: vi.fn(),
        }));
        const { GridShell } = await import('../webview/grid-shell');
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        const never = new Promise<void>(() => {});
        function Suspend(): React.JSX.Element {
            throw never;
        }
        function Harness({
            active,
            activation,
            suspend,
        }: {
            active: boolean;
            activation: number;
            suspend: boolean;
        }): React.JSX.Element {
            return React.createElement(
                React.Suspense,
                { fallback: null },
                React.createElement(GridShell, {
                    ...initial,
                    editing_session_held: active,
                    edit_activation_id: activation,
                }),
                suspend ? React.createElement(Suspend) : null,
            );
        }
        await act(async () => {
            root!.render(React.createElement(Harness, {
                active: true,
                activation: 1,
                suspend: false,
            }));
        });
        const close_overlay = await open_tracking_overlay([0, 0], 'typed');
        await act(async () => editing_ref.current!.stop_edit_admission());
        await act(async () => {
            root!.render(React.createElement(Harness, {
                active: false,
                activation: 1,
                suspend: false,
            }));
        });

        await act(async () => {
            React.startTransition(() => {
                root!.render(React.createElement(Harness, {
                    active: true,
                    activation: 2,
                    suspend: true,
                }));
            });
        });
        await act(async () => editing_ref.current!.commit_live_edit());

        expect(store.snapshot().size).toBe(0);
        await close_overlay();
    });

    it('keeps callback mirrors aligned with the committed tree during abandoned renders', async () => {
        const store = create_edit_session_store({ session_id: 'session-1' });
        const initial = editable({ edit_session: store });
        vi.resetModules();
        vi.stubGlobal('acquireVsCodeApi', () => ({
            postMessage: grid_mock.post_message,
            getState: vi.fn(),
            setState: vi.fn(),
        }));
        const { GridShell } = await import('../webview/grid-shell');
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        const never = new Promise<void>(() => {});
        function Suspend(): React.JSX.Element {
            throw never;
        }
        function Harness({
            highlight,
            session,
            suspend,
        }: {
            highlight: boolean;
            session: string;
            suspend: boolean;
        }): React.JSX.Element {
            return React.createElement(
                React.Suspense,
                { fallback: null },
                React.createElement(GridShell, {
                    ...initial,
                    highlight_in_flight: highlight,
                    edit_session_id: session,
                }),
                suspend ? React.createElement(Suspend) : null,
            );
        }
        const render = async (highlight: boolean, session: string, suspend: boolean) => {
            await act(async () => {
                root!.render(React.createElement(Harness, { highlight, session, suspend }));
            });
        };
        await render(false, 'session-1', false);

        // A queued callback belongs to the still-mounted editable tree. A render
        // that would disable editing must not reject it unless that render commits.
        const committed_edit = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => {
            React.startTransition(() => {
                root!.render(React.createElement(Harness, {
                    highlight: true,
                    session: 'session-1',
                    suspend: true,
                }));
            });
        });
        await act(async () => committed_edit([0, 0], {
            kind: 'text',
            data: 'committed admission',
        }));
        expect(store.snapshot().get('0:0')?.value).toBe('committed admission');

        // Cancel that transition, open an overlay under session 1, then abandon a
        // render for session 2. The mounted finish still belongs to session 1.
        await render(false, 'session-1', false);
        const close_overlay = await open_tracking_overlay([0, 0], 'session one finish');
        const committed_overlay_edit = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => {
            React.startTransition(() => {
                root!.render(React.createElement(Harness, {
                    highlight: false,
                    session: 'session-2',
                    suspend: true,
                }));
            });
        });
        await act(async () => committed_overlay_edit([0, 0], {
            kind: 'text',
            data: 'session one finish',
        }));
        expect(store.snapshot().get('0:0')?.value).toBe('session one finish');
        await close_overlay();
    });

    it('blocks ordinary overlay folds after the fence but permits one barrier fold', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const store = create_edit_session_store({ session_id: 'session-1' });
        await render_grid(editable({ editing_ref, edit_session: store }));
        const close_overlay = await open_tracking_overlay([0, 0], 'typed');
        const changed = vi.fn();
        const unsubscribe = store.subscribe(changed);

        await act(async () => editing_ref.current!.stop_edit_admission());
        await act(async () => editing_ref.current!.commit_live_edit());
        await act(async () => editing_ref.current!.flush_live_edit());
        expect(store.snapshot().size).toBe(0);

        await act(async () => editing_ref.current!.commit_live_edit_at_close_barrier());
        expect(store.snapshot().get('0:0')).toEqual({
            value: 'typed',
            base: 'source-a',
            formattingKnown: true,
        });
        expect(changed).toHaveBeenCalledTimes(1);

        await act(async () => editing_ref.current!.commit_live_edit_at_close_barrier());
        expect(changed).toHaveBeenCalledTimes(1);
        unsubscribe();
        await close_overlay();
    });

    it('refuses a cell-menu discard after the admission fence', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const store = create_edit_session_store(
            { session_id: 'session-1' },
            { '0:0': { value: 'dirty', base: 'source-a' } },
        );
        await render_grid(editable({ editing_ref, edit_session: store }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([0, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 0, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        const discard = Array.from(document.querySelectorAll('button'))
            .find((candidate) => candidate.textContent === 'Discard edit');
        expect(discard).toBeDefined();

        await act(async () => editing_ref.current!.stop_edit_admission());
        await act(async () => discard!.click());

        expect(store.snapshot().get('0:0')).toEqual({
            value: 'dirty',
            base: 'source-a',
        });
    });
});

// Every test here installs a NON-IDENTITY display→source mapping. Under identity
// a display-keyed and a source-keyed implementation are indistinguishable, so an
// identity fixture would make each of these assertions vacuous.
describe('GridShell source-row edit identity', () => {
    // Display row 1's source identity is unresolved (its page has not landed);
    // every other display row maps to itself.
    const unresolved_row_1 = (display_row: number) => (
        display_row === 1 ? undefined : display_row
    );

    it('refuses to open an overlay on a row whose source identity is unresolved', async () => {
        grid_mock.source_row_for_display = unresolved_row_1;
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
        }));
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { allowOverlay: boolean; readonly?: boolean };

        // No source row ⇒ no durable key ⇒ no overlay, and `readonly` closes
        // Glide's paste path, which never consults allowOverlay.
        const blocked = get_cell_content([0, 1]);
        expect(blocked.allowOverlay).toBe(false);
        expect(blocked.readonly).toBe(true);

        // A resolved row on the same render stays editable.
        const open = get_cell_content([0, 0]);
        expect(open.allowOverlay).toBe(true);
        expect(open.readonly).toBeUndefined();
    });

    it('keeps a resident blank cell editable', async () => {
        // Today's behavior, and the thing the overlay-open gate must not regress:
        // a resident row whose cell is empty is still typeable.
        grid_mock.get_row.mockImplementation(() => [
            { raw: '', formatted: '', bold: false, italic: false },
            { raw: '', formatted: '', bold: false, italic: false },
            { raw: '', formatted: '', bold: false, italic: false },
        ] as any);
        grid_mock.source_row_for_display = unresolved_row_1;
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
        }));
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data: string; allowOverlay: boolean };
        const blank = get_cell_content([0, 2]);
        expect(blank.data).toBe('');
        expect(blank.allowOverlay).toBe(true);
    });

    // Mid-edit eviction. The overlay's lifetime spans "opened" and "committed", and
    // Glide's overlay does not close on scroll, so the page holding the edited row
    // can be evicted between the two. Re-deriving identity at commit time then
    // yields undefined for a row that was resolvable when the user started typing,
    // and the commit guards — there to refuse a *genuinely* unresolvable row —
    // silently drop the text instead. `has_uncommitted_changes` would then report
    // false, so the exit dialog would not even offer to save it.
    //
    // Both tests below use display 0 ↔ source 5 so the surviving key proves *which*
    // identity was used, and flip the mapping to fully-unresolved to model the
    // eviction rather than a permutation change.
    const evict_everything = () => { grid_mock.source_row_for_display = () => undefined; };

    it('commits an evicted overlay under the source key it opened with', async () => {
        const statuses: { edits: Record<string, { value: string; base: string }> }[] = [];
        const editing_ref = React.createRef<EditingHandle | null>();
        grid_mock.source_row_for_display = (display_row: number) => (
            display_row === 0 ? 5 : display_row + 100
        );
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            editing_ref,
            on_editing_change: (status) => { statuses.push(status as never); },
        }));
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { allowOverlay: boolean };
        // Resolvable at open time — the precondition the drop silently violates.
        expect(get_cell_content([0, 0]).allowOverlay).toBe(true);

        const close_overlay = await open_tracking_overlay([0, 0], 'typed');
        // Opening takes an eviction hold on the edited display row, which is the
        // other half of the fix: without it the base below is unreadable.
        expect(grid_mock.pin_rows).toHaveBeenCalledWith(0, 0);

        evict_everything();
        const on_cell_edited = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => on_cell_edited([0, 0], { kind: 'text', data: 'typed' }));

        // Under the captured identity, not a guess and not nothing: '0:0' would be
        // some other row's cell, and dropping it would lose typed text.
        expect(Object.keys(statuses.at(-1)!.edits)).toEqual(['5:0']);
        expect(statuses.at(-1)!.edits['5:0'].value).toBe('typed');
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);

        // And the hold is given back on close, so the pin cannot outlive the edit.
        await close_overlay();
        const token = grid_mock.pin_rows.mock.results[0]!.value as symbol;
        expect(grid_mock.unpin_rows).toHaveBeenCalledWith(token);
    });

    it('reports the same edit map when only an open editor changed', async () => {
        const statuses: { has_live_uncommitted: boolean; edits: Record<string, unknown> }[] = [];
        const edit_session = create_edit_session_store({ session_id: 'session-1' });
        edit_session.commit('session-1', '1:0', { value: 'held', base: 'source-a' });
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session-1',
            edit_session,
            on_editing_change: (status) => { statuses.push(status as never); },
        }));
        const before = statuses.at(-1)!;
        expect(before.edits).toEqual({ '1:0': { value: 'held', base: 'source-a' } });

        const close_overlay = await open_tracking_overlay([0, 0], 'typed');
        expect(statuses.at(-1)!.has_live_uncommitted).toBe(true);
        expect(statuses.at(-1)!.edits).toBe(before.edits);
        await close_overlay();

        await act(async () => {
            edit_session.commit('session-1', '1:0', { value: 'again', base: 'source-a' });
        });
        expect(statuses.at(-1)!.edits).toEqual({ '1:0': { value: 'again', base: 'source-a' } });
    });

    it('folds an evicted overlay into the save under the key it opened with', async () => {
        // The same drop on the read_live_edit path, which is what collect_save_payload
        // consumes: an overlay the user never closed before hitting Save.
        const editing_ref = React.createRef<EditingHandle | null>();
        grid_mock.source_row_for_display = (display_row: number) => (
            display_row === 0 ? 5 : display_row + 100
        );
        const edit_session = create_edit_session_store({ session_id: 'session-1' });
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            editing_ref,
            edit_session_id: 'session-1',
            edit_session,
            on_save_request: () => {
                const snapshot = edit_session.snapshot();
                const operation: CsvSaveOperation = {
                    editSessionId: 'session-1',
                    saveRequestId: 'save-1',
                    worksheets: [{
                        sheetIndex: 0,
                        edits: Object.fromEntries([...snapshot].map(([key, entry]) => [
                            key,
                            entry.value,
                        ])),
                        dirtyEdits: Object.fromEntries(snapshot),
                    }],
                };
                grid_mock.post_message({ type: 'saveCsv', operation });
                return operation;
            },
        }));

        await open_tracking_overlay([0, 0], 'live text');
        evict_everything();

        let posted = false;
        await act(async () => { posted = editing_ref.current!.request_save(); });
        expect(posted).toBe(true);

        const save = [...grid_mock.post_message.mock.calls]
            .reverse()
            .map(([message]) => message as { type?: string; operation?: CsvSaveOperation })
            .find((message) => message?.type === 'saveCsv');
        // Dropped, this save posts nothing at all (request_save returns false on an
        // empty map); display-keyed, it posts '0:0'.
        expect(save!.operation!.worksheets[0].edits).toEqual({ '5:0': 'live text' });
    });

    it('commits nothing when onCellEdited fires on an unresolved row', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        grid_mock.source_row_for_display = unresolved_row_1;
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            editing_ref,
        }));
        const on_cell_edited = edit_one(grid_mock.props!.onCellsEdited);

        // Glide's paste path can reach onCellEdited without an overlay, so this is
        // the second guard: an unresolvable row must land no edit at all rather
        // than land one under a guessed key.
        await act(async () => on_cell_edited([0, 1], { kind: 'text', data: 'pasted' }));
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(false);

        // Same grid, resolved row: the edit does land, so the guard is not simply
        // disabling all editing.
        await act(async () => on_cell_edited([0, 0], { kind: 'text', data: 'typed' }));
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);
    });

    it('discards the edit under the clicked row\'s source key and reports it dirty', async () => {
        // Display row 1 ↔ source row 7. A display-keyed discard would target
        // '1:2' — an entry that does not exist — and leave '7:2' dirty.
        grid_mock.source_row_for_display = (display_row: number) => (
            display_row === 1 ? 7 : display_row
        );
        const editing_ref = React.createRef<EditingHandle | null>();
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            editing_ref,
            initial_edits: { '7:2': { value: 'dirty-c', base: 'source-c' } },
        }));
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(true);

        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 1], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        // The menu's `dirty` probe is source-keyed too: a display-keyed probe would
        // miss and hide this item entirely.
        const discard = Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Discard edit');
        expect(discard).toBeDefined();

        await act(async () => discard!.click());
        expect(editing_ref.current?.has_uncommitted_changes()).toBe(false);
    });

    it('copies a dirty cell keyed by source row under a permuted mapping', async () => {
        const write_text = vi.fn(async () => {});
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: write_text },
        });
        grid_mock.source_row_for_display = (display_row: number) => (
            display_row === 1 ? 7 : display_row
        );
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            initial_edits: { '7:2': { value: 'edited-c', base: 'source-c' } },
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 1], {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 36, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent === 'Copy cell')!.click());
        // A display-keyed copy overlay would miss the edit and copy 'source-c'.
        expect(write_text).toHaveBeenCalledWith('edited-c');
    });

    it('damages the display coordinates of a source-keyed tint change', async () => {
        // Source row 7 is displayed at row 1. A tint repaint that treated the
        // changed key's row as a display coordinate would damage row 7 — outside
        // the visible region entirely — and paint nothing.
        grid_mock.source_row_for_display = (display_row: number) => (
            display_row === 1 ? 7 : display_row
        );
        const editing_ref = React.createRef<EditingHandle | null>();
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            editing_ref,
            initial_edits: { '7:2': { value: 'dirty-c', base: 'source-c' } },
        }));
        const on_visible_region_changed = grid_mock.props!.onVisibleRegionChanged as
            (region: { x: number; y: number; width: number; height: number }) => void;
        act(() => on_visible_region_changed({ x: 0, y: 0, width: 2, height: 3 }));
        grid_mock.update_cells.mockClear();

        // Bulk transition: clear_dirty drops '7:2' from the dirty set.
        await act(async () => editing_ref.current!.clear_dirty());

        // Source column 2 is display column 1; source row 7 is display row 1.
        expect(grid_mock.update_cells).toHaveBeenCalledWith([{ cell: [1, 1] }]);
    });

    it('repaints a cell the host named on a rejected save', async () => {
        // The webview cannot derive this conflict: '7:2' still agrees with source
        // row 7's text, so is_entry_conflicted is false for it. Only the union with
        // the host's rejected keys can tint the cell — and the targeted repaint
        // effect has to actually notice that union change, which is the leg this
        // test pins rather than assumes.
        grid_mock.source_row_for_display = (display_row: number) => (
            display_row === 1 ? 7 : display_row
        );
        const base_props = props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            initial_edits: { '7:2': { value: 'dirty-c', base: 'source-c' } },
        });
        const GridShell = await render_grid(base_props);
        const on_visible_region_changed = grid_mock.props!.onVisibleRegionChanged as
            (region: { x: number; y: number; width: number; height: number }) => void;
        act(() => on_visible_region_changed({ x: 0, y: 0, width: 2, height: 3 }));
        grid_mock.update_cells.mockClear();

        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...base_props,
                host_rejected_keys: ['7:2'],
            }));
        });
        expect(grid_mock.update_cells).toHaveBeenCalledWith([{ cell: [1, 1] }]);

        // Un-marked by the same machinery once the rejection is resolved.
        grid_mock.update_cells.mockClear();
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...base_props,
                host_rejected_keys: [],
            }));
        });
        expect(grid_mock.update_cells).toHaveBeenCalledWith([{ cell: [1, 1] }]);
    });
});

/**
 * Rows must never move mid-edit. A sort or filter now survives an editing session, and it
 * deliberately does not recompute while the session is live: the user keeps typing
 * into the cell they clicked, exactly as a spreadsheet behaves. These are the
 * user-facing guarantees of the admission change, so they are pinned here rather
 * than left implied by the absence of re-sorting code.
 */
describe('GridShell stable rows during an edit session', () => {
    // Column 0 values by *source* row. Distinct per row, so the value a display row
    // paints identifies which source row that display row is showing — which is how
    // the display→source mapping below is observed rather than asserted against the
    // harness knob that produces it.
    const SOURCE_VALUES = ['q', 'a', 'z', 'm'];

    function install_permutation(display_to_source: readonly number[]) {
        // Non-identity on purpose: with display === source, a grid that silently
        // re-sorted and one that did not are indistinguishable, so an identity
        // mapping would make everything below pass trivially.
        grid_mock.source_row_for_display = (display_row: number) => (
            display_to_source[display_row]
        );
        grid_mock.get_row.mockImplementation(((display_row?: number) => {
            const source_row = display_to_source[display_row ?? 0];
            if (source_row === undefined) return undefined;
            const value = SOURCE_VALUES[source_row]!;
            return [
                { raw: value, formatted: value, bold: false, italic: false },
                { raw: `b${source_row}`, formatted: `b${source_row}`, bold: false, italic: false },
                { raw: `c${source_row}`, formatted: `c${source_row}`, bold: false, italic: false },
            ];
        }) as never);
    }

    function stable_props(
        display_to_source: readonly number[],
        transform_state: SheetTransformState,
        overrides: Partial<GridShellProps> = {},
    ): GridShellProps {
        return props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: display_to_source.length,
                sourceRowCount: SOURCE_VALUES.length,
            },
            row_count: display_to_source.length,
            // All three columns visible, so display column 0 is source column 0 and
            // the sorted/filtered column is the one being edited.
            column_projection: {
                visible_to_source: [0, 1, 2],
                source_to_visible: [0, 1, 2],
                hidden_count: 0,
            },
            transform_state,
            transform_sections: true,
            editing_session_held: true,
            csv_editable: true,
            ...overrides,
        });
    }

    /** What every display row paints in column 0 — the observable display order. */
    function displayed_column_0(row_count: number): string[] {
        const get_cell_content = grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data: string };
        return Array.from(
            { length: row_count },
            (_, display_row) => get_cell_content([0, display_row]).data,
        );
    }

    function posted_transforms() {
        return grid_mock.post_message.mock.calls
            .map(([message]) => message as { type?: string })
            .filter((message) => message?.type === 'setTransform');
    }

    it('committing an edit to a sorted column does not change any row\'s display position', async () => {
        // Ascending on column 0 over ['q','a','z','m'] puts the sources in this
        // order — no display row keeps its source row, so nothing here can pass by
        // the two row spaces happening to coincide.
        const display_to_source = [1, 3, 0, 2];
        install_permutation(display_to_source);
        const on_transform_change = vi.fn();
        const statuses: { edits: Record<string, { value: string; base: string }> }[] = [];
        await render_grid(stable_props(
            display_to_source,
            { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
            {
                on_transform_change,
                on_editing_change: (status) => { statuses.push(status as never); },
            },
        ));
        const rows_before = grid_mock.props!.rows;
        const before = displayed_column_0(display_to_source.length);
        expect(before).toEqual(['a', 'm', 'q', 'z']);

        // 'zzz' sorts after every other value, so a view that recomputed would move
        // this row from display 0 to display 3.
        const on_cell_edited = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => on_cell_edited([0, 0], { kind: 'text', data: 'zzz' }));
        await vi.waitUntil(() => statuses.some(
            (status) => status.edits['1:0']?.value === 'zzz',
        ));

        // Positively applied, and readable where the user left it: without this the
        // test would also pass if the edit had simply been dropped.
        expect(statuses.at(-1)!.edits['1:0']!.value).toBe('zzz');
        const after = displayed_column_0(display_to_source.length);
        expect(after[0]).toBe('zzz');
        // Every other display row still shows the same source row's value, so the
        // whole display→source mapping is unchanged.
        expect(after.slice(1)).toEqual(before.slice(1));
        expect(grid_mock.props!.rows).toBe(rows_before);
        // The mechanized form of the product rule: nothing asks the host to re-sort.
        expect(on_transform_change).not.toHaveBeenCalled();
        expect(posted_transforms()).toEqual([]);
    });

    it('an edited row that fails an enabled filter stays visible until save', async () => {
        const filter: FilterEntry = {
            id: 'filter-1',
            colIndex: 0,
            operator: 'notEquals',
            value: 'q',
            caseSensitive: false,
            enabled: true,
        };
        // Anti-vacuity first: if the filter accepted the new value too, everything
        // below would hold for reasons having nothing to do with stable rows.
        const cell = (raw: string) => ({
            raw, formatted: raw, bold: false, italic: false,
        });
        expect(matches_filter(cell('a'), filter)).toBe(true);
        expect(matches_filter(cell('q'), filter)).toBe(false);

        // Source 0 ('q') is filtered out, so the surviving display rows are 1, 2, 3.
        const display_to_source = [1, 2, 3];
        install_permutation(display_to_source);
        const on_transform_change = vi.fn();
        const statuses: { edits: Record<string, { value: string; base: string }> }[] = [];
        await render_grid(stable_props(
            display_to_source,
            { sort: [], filters: [filter] },
            {
                on_transform_change,
                on_editing_change: (status) => { statuses.push(status as never); },
            },
        ));
        const rows_before = grid_mock.props!.rows;
        const before = displayed_column_0(display_to_source.length);
        expect(before).toEqual(['a', 'z', 'm']);

        const on_cell_edited = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => on_cell_edited([0, 0], { kind: 'text', data: 'q' }));
        await vi.waitUntil(() => statuses.some(
            (status) => status.edits['1:0']?.value === 'q',
        ));

        expect(statuses.at(-1)!.edits['1:0']!.value).toBe('q');
        // Still there, still where it was, showing the value that no longer matches.
        // It leaves the view on the next save + reload, not before.
        expect(grid_mock.props!.rows).toBe(rows_before);
        const after = displayed_column_0(display_to_source.length);
        expect(after).toEqual(['q', 'z', 'm']);
        expect(on_transform_change).not.toHaveBeenCalled();
        expect(posted_transforms()).toEqual([]);
    });

    // Multiline auto-grow used to be gated on a `transformed` prop, because the height it
    // wrote was keyed by the display row it measured and that named another source row
    // under a permutation. The write is now a display *interval* the host maps through
    // the permutation it installed, so the gate is gone — and so is the prop, since
    // nothing in the shell needed to know any more.
    //
    // Still asserted as a pair, over rules that describe a permutation and rules that do
    // not, because a permuted view is the one place transforms and an editing session coexist and
    // this row's rendered position is a permuted one in both runs. That the two runs now
    // differ only in the rule set — and grow the same row to the same height either way —
    // is the point: the shell has no notion of being permuted left to branch on.
    const MULTILINE = 'one\ntwo\nthree';
    const expected_grown_height = natural_row_height(
        MULTILINE,
        line_height_for_font(13),
        undefined,
        default_row_height_for_font(13),
    );

    async function commit_multiline(sorted: boolean, on_row_resize: () => void) {
        const display_to_source = [1, 3, 0, 2];
        install_permutation(display_to_source);
        await render_grid(stable_props(
            display_to_source,
            sorted
                ? { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] }
                : { sort: [], filters: [] },
            { on_row_resize },
        ));
        grid_mock.update_cells.mockClear();
        const on_cell_edited = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => on_cell_edited([0, 0], { kind: 'text', data: MULTILINE }));
    }

    it('grows the row for a multiline edit while transformed', async () => {
        const on_row_resize = vi.fn();
        await commit_multiline(true, on_row_resize);

        // The display row it was measured at, as a one-row interval. This site knows the
        // source row too (it resolved one to key the edit) and deliberately does not use
        // it: the host is the only display→source mapper.
        //
        // Exactly once, for the same reason as the forced-commit case below: one commit
        // must produce one durable host write, and `auto_grow_row_for_text` now has two
        // callers between which a double post is the plausible regression.
        // Not a resize the person made: it is no step in undo history.
        expect(on_row_resize).toHaveBeenCalledExactlyOnceWith(
            [{ start: 0, end: 0 }],
            expected_grown_height,
            { gesture: false },
        );
    });

    it('grows no row for a gesture the replay reservation refuses', async () => {
        // `run_edit_gesture` drops a batch that is not admitted, so nothing reaches
        // the store or the history. The row resize is a DURABLE host write and runs
        // per item on the way there, so without the same gate a refused paste
        // persisted a height for text the document never took.
        const on_row_resize = vi.fn();
        const display_to_source = [1, 3, 0, 2];
        install_permutation(display_to_source);
        await render_grid(stable_props(
            display_to_source,
            { sort: [], filters: [] },
            { on_row_resize, gestures_admitted: () => false },
        ));
        const on_cell_edited = edit_one(grid_mock.props!.onCellsEdited);
        await act(async () => on_cell_edited([0, 0], { kind: 'text', data: MULTILINE }));

        expect(on_row_resize).not.toHaveBeenCalled();
    });

    it('grows the row for a multiline edit when not transformed', async () => {
        const on_row_resize = vi.fn();
        await commit_multiline(false, on_row_resize);

        // Not a resize the person made: it is no step in undo history.
        expect(on_row_resize).toHaveBeenCalledExactlyOnceWith(
            [{ start: 0, end: 0 }],
            expected_grown_height,
            { gesture: false },
        );
    });

    /**
     * An open Glide overlay editor holding `value`, portalled where the shell reads it.
     *
     * A `textarea`, not an `input`, and that is not incidental: `HTMLInputElement.value`
     * strips newlines, so a single-line element cannot express the only value auto-grow
     * reacts to — the multiline case would silently arrive as `onetwothree` and the test
     * would pass against an implementation that never grew anything. Glide's overlay is a
     * textarea for a multiline editor anyway, and the shell's selector accepts both.
     */
    function open_overlay_editor(value: string): () => void {
        const clip = document.createElement('div');
        clip.className = 'gdg-clip-region';
        const editor = document.createElement('textarea');
        editor.value = value;
        clip.appendChild(editor);
        document.body.appendChild(clip);
        return () => clip.remove();
    }

    /**
     * Mount permuted with an editor open on display row 1 — not row 0, so a handler that
     * read a source row (3 here) or defaulted to the first row would name a visibly wrong
     * interval — then fold it the way App does.
     */
    async function fold_open_editor(value: string): Promise<ReturnType<typeof vi.fn>> {
        const display_to_source = [1, 3, 0, 2];
        const editing_ref = React.createRef<EditingHandle | null>();
        const on_row_resize = vi.fn();
        install_permutation(display_to_source);
        await render_grid(stable_props(
            display_to_source,
            { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
            { on_row_resize, editing_ref },
        ));
        await act(async () => {
            (grid_mock.props!.onGridSelectionChange as (selection: unknown) => void)({
                columns: {},
                rows: {},
                current: {
                    cell: [0, 1],
                    range: { x: 0, y: 1, width: 1, height: 1 },
                    rangeStack: [],
                },
            });
        });
        const close = open_overlay_editor(value);
        try {
            await act(async () => editing_ref.current?.commit_live_edit());
        } finally {
            close();
        }
        return on_row_resize;
    }

    it('grows the row when a forced commit folds an open multiline editor', async () => {
        // The commit path that is *not* Glide's. App folds an open editor through
        // `commit_live_edit` whenever something is about to remount or re-project the grid
        // — a transform completing, a column-visibility change — and that path wrote through
        // `commit_edit` directly, so it skipped auto-grow entirely: the text survived, the
        // row kept its old height, and it clipped what the user had just typed with nothing
        // to explain why. Newly reachable precisely because auto-grow stopped being gated
        // on an unpermuted view, which is what makes it this change's to fix.
        //
        // Whether the *host* keeps the height depends on why the fold happened, and that is
        // deliberately not the shell's business: a fold for a column-visibility change or an
        // install on another sheet is accepted (`mapping_generation` in `viewer-controller`),
        // one for an install on this sheet is refused like any other resize naming an
        // arrangement that has moved. The shell's job is to ask.
        const on_row_resize = await fold_open_editor(MULTILINE);

        // Exactly once, not merely at least once, and the exactness is the point of the
        // refactor this test guards: `auto_grow_row_for_text` is now reached from two
        // callers (`on_cell_edited` and this forced-commit path), so a fold that reached it
        // through both would post two `setRowHeights` — two durable host writes and two
        // deliveries for one keystroke — and the permissive matcher would have passed.
        expect(on_row_resize).toHaveBeenCalledExactlyOnceWith(
            [{ start: 1, end: 1 }],
            expected_grown_height,
            { gesture: false },
        );
    });

    it('leaves the row alone when a forced commit folds a single-line editor', async () => {
        // The negative half, so the test above pins "grows for hard line breaks" rather
        // than "posts a resize on every fold" — which would cost a durable write and a
        // delivery on every column-visibility change made with an editor open.
        //
        // Held *jointly* by the two guards in `auto_grow_row_for_text`, and probing says so:
        // the newline test survives its own deletion because `natural_row_height` floors at
        // the default, so a one-line value measures exactly the default and the height
        // comparison refuses it; the comparison survives its deletion because the newline
        // test refuses it first. This fails only when both are gone. What is pinned is the
        // behaviour, therefore, not either line.
        const on_row_resize = await fold_open_editor('one line only');

        expect(on_row_resize).not.toHaveBeenCalled();
    });

    it('caps auto-grow at the ceiling and stops re-posting once it is reached', async () => {
        // `natural_row_height` is `lines * line_height + padding`, unbounded in the number
        // of hard newlines a cell holds — so this path, not a malformed message, is the
        // realistic way to reach an absurd height. It is also the path where an unclamped
        // height does more than persist a silly number: the comparison guarding this post
        // is against the *stored* height, which is clamped, so an unclamped `needed` stays
        // strictly greater forever and re-posts a resize on every single edit commit to
        // that row — each one a no-op the host now answers with a delivery.
        //
        // Both halves in one case because they are one behaviour: the value posted is the
        // ceiling, and a row already sitting at the ceiling posts nothing at all.
        const huge = 'x\n'.repeat(5_000);
        expect(natural_row_height(huge, line_height_for_font(13)))
            .toBeGreaterThan(MAX_ROW_HEIGHT_PX);
        const display_to_source = [1, 3, 0, 2];

        const from_default = vi.fn();
        install_permutation(display_to_source);
        await render_grid(stable_props(
            display_to_source,
            { sort: [], filters: [] },
            { on_row_resize: from_default },
        ));
        await act(async () => edit_one(grid_mock.props!.onCellsEdited)(
            [0, 0], { kind: 'text', data: huge }));

        expect(from_default).toHaveBeenCalledWith(
            [{ start: 0, end: 0 }],
            MAX_ROW_HEIGHT_PX,
            { gesture: false },
        );

        const already_capped = vi.fn();
        install_permutation(display_to_source);
        await render_grid(stable_props(
            display_to_source,
            { sort: [], filters: [] },
            { on_row_resize: already_capped, row_heights: { 0: MAX_ROW_HEIGHT_PX } },
        ));
        await act(async () => edit_one(grid_mock.props!.onCellsEdited)(
            [0, 0], { kind: 'text', data: huge }));

        expect(already_capped).not.toHaveBeenCalled();
    });
});

describe('GridShell row auto-fit', () => {
    // Column 0 is 100px wide (84px of text, 12 characters a line at 7px),
    // column 2 is 200px (26 characters). Three lines need 3 × 18 + 8 = 62px
    // (the tooltip's budget, above the painter's 13 + 1.4 × 13 × 2 + 6), two
    // need 44px, and one keeps the 24px default.
    const cells = (first: string, last = 'short') => [
        { raw: first, formatted: first, bold: false, italic: false },
        { raw: 'hidden', formatted: 'hidden', bold: false, italic: false },
        { raw: last, formatted: last, bold: false, italic: false },
    ];
    const render_fit = async (
        rows: Record<number, string | undefined>,
        overrides: Partial<GridShellProps> = {},
    ) => {
        const canvas_context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue({
                font: '',
                // As the split mock measures: 7px a glyph, "i" 2px.
                measureText: (text: string) => ({
                    width: [...text].reduce((width, glyph) => width + (glyph === 'i' ? 2 : 7), 0),
                }),
            } as unknown as CanvasRenderingContext2D);
        onTestFinished(() => canvas_context.mockRestore());
        grid_mock.get_row.mockImplementation(((row: number) => {
            const text = rows[row];
            return text === undefined ? undefined : cells(text);
        }) as any);
        const on_row_fit = vi.fn();
        fit_props = props({
            sheet_meta: { ...props().sheet_meta, rowCount: 4, sourceRowCount: 4 },
            row_count: 4,
            on_row_fit,
            ...overrides,
        });
        fit_shell = await render_grid(fit_props);
        return on_row_fit;
    };
    let fit_props: GridShellProps;
    let fit_shell: Awaited<ReturnType<typeof render_grid>>;
    /** One press on a row border, released without moving it. */
    const click_border = (row: number, height = 24) => act(() => {
        window.dispatchEvent(new Event('pointerdown'));
        (grid_mock.row_resize_props!.on_resize_start as (row: number, height: number) => void)(row, height);
        (grid_mock.row_resize_props!.on_resize_end as (row: number, height: number) => void)(row, height);
    });
    /** The double-click itself, landing at `client_y` (the mocked grid puts every row's bottom at 46). */
    const fit = (row: number, client_y = 46) => act(() =>
        (grid_mock.row_resize_props!.on_fit as (row: number, client_y: number) => void)(row, client_y));
    const double_click_border = (row: number, height = 24) => {
        click_border(row, height);
        click_border(row, height);
        fit(row);
    };
    const select_rows = (rows: number[]) => act(() =>
        (grid_mock.props!.onGridSelectionChange as (selection: unknown) => void)({
            columns: compact([]),
            rows: compact(rows),
        }));

    describe('Auto-fit Rows', () => {
        const rows = { 0: 'x'.repeat(30), 1: 'x'.repeat(30), 2: 'two\nlines', 3: 'x'.repeat(30) };
        const actions = () => {
            const grid_actions_ref: { current: import('../webview/grid-shell').GridActionsHandle | null } = { current: null };
            return grid_actions_ref;
        };

        it('measures every row, loading them first, and writes nothing itself', async () => {
            const grid_actions_ref = actions();
            const on_row_fit = await render_fit(rows, { grid_actions_ref });
            const progress: [number, number][] = [];
            let outcome: import('../webview/grid-shell').RowFitScanOutcome | undefined;
            await act(async () => {
                outcome = await grid_actions_ref.current!.scan_row_fits((done, total) => progress.push([done, total]));
            });
            expect(outcome).toEqual({
                kind: 'fitted',
                runs: [
                    { start: 0, end: 1, height: 62 },
                    { start: 2, end: 2, height: 44 },
                    { start: 3, end: 3, height: 62 },
                ],
            });
            expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledWith(0, 3, 'abandon');
            expect(grid_mock.unpin_rows).toHaveBeenCalled();
            expect(progress.at(0)).toEqual([0, 4]);
            expect(progress.at(-1)).toEqual([4, 4]);
            expect(on_row_fit).not.toHaveBeenCalled();
        });

        it('plans a chunk again when the host shrinks the pages mid-load', async () => {
            const grid_actions_ref = actions();
            await render_fit(rows, { grid_actions_ref });
            grid_mock.ensure_rows_loaded.mockImplementationOnce(async () => {
                grid_mock.repage_count += 1;
                return false;
            });
            let outcome: import('../webview/grid-shell').RowFitScanOutcome | undefined;
            await act(async () => {
                outcome = await grid_actions_ref.current!.scan_row_fits();
            });
            expect(outcome?.kind).toBe('fitted');
            expect(grid_mock.ensure_rows_loaded.mock.calls).toEqual([[0, 3, 'abandon'], [0, 3, 'abandon']]);
        });

        it('ends fileChanged, saying nothing itself, when the file changed while its rows loaded', async () => {
            const grid_actions_ref = actions();
            await render_fit(rows, { grid_actions_ref });
            grid_mock.ensure_rows_loaded.mockImplementation(async () => {
                grid_mock.rows_unavailable = true;
                return false;
            });
            let outcome: import('../webview/grid-shell').RowFitScanOutcome | undefined;
            await act(async () => {
                outcome = await grid_actions_ref.current!.scan_row_fits();
            });
            expect(outcome).toEqual({ kind: 'fileChanged' });
            // The window shows the outcome's one warning.
            expect(grid_mock.post_message.mock.calls.filter(([message]) =>
                (message as { type?: string }).type === 'showWarning')).toEqual([]);
        });

        it('answers cancelled at once when cancelled mid-load, and lets the load\'s pins go when it settles', async () => {
            const grid_actions_ref = actions();
            await render_fit(rows, { grid_actions_ref });
            let land!: (loaded: boolean) => void;
            grid_mock.ensure_rows_loaded.mockImplementation(() => new Promise<boolean>((resolve) => {
                land = resolve;
            }));
            let outcome: import('../webview/grid-shell').RowFitScanOutcome | undefined;
            let scanning!: Promise<void>;
            act(() => {
                scanning = grid_actions_ref.current!.scan_row_fits().then((answer) => {
                    outcome = answer;
                });
            });
            await act(async () => {
                grid_actions_ref.current!.cancel_row_fit_scan();
                await scanning;
            });
            expect(outcome).toEqual({ kind: 'cancelled' });
            expect(grid_mock.unpin_rows).not.toHaveBeenCalled();
            await act(async () => land(true));
            expect(grid_mock.unpin_rows).toHaveBeenCalled();
        });

        it('is cancelled by Cmd+S, which the window takes before the grid', async () => {
            const grid_actions_ref = actions();
            const on_save_paused = vi.fn();
            await render_fit(rows, {
                grid_actions_ref,
                edits_paused: true,
                on_save_paused,
                on_request_edit_session: vi.fn(),
            });
            grid_mock.ensure_rows_loaded.mockImplementation(() => new Promise<boolean>(() => {}));
            let outcome: import('../webview/grid-shell').RowFitScanOutcome | undefined;
            act(() => {
                void grid_actions_ref.current!.scan_row_fits().then((answer) => {
                    outcome = answer;
                });
            });
            await act(async () => {
                window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, cancelable: true }));
            });
            expect(on_save_paused).toHaveBeenCalledOnce();
            expect(outcome).toEqual({ kind: 'cancelled' });
        });

        it('stops when the rows it measures change under it, or one cannot be read', async () => {
            const grid_actions_ref = actions();
            await render_fit(rows, { grid_actions_ref });
            let land!: (loaded: boolean) => void;
            grid_mock.ensure_rows_loaded.mockImplementationOnce(() => new Promise<boolean>((resolve) => {
                land = resolve;
            }));
            let outcome: import('../webview/grid-shell').RowFitScanOutcome | undefined;
            act(() => {
                void grid_actions_ref.current!.scan_row_fits().then((answer) => {
                    outcome = answer;
                });
            });
            await act(async () => {
                // A column shown: the rows measured so far are not the view's.
                root!.render(React.createElement(fit_shell, {
                    ...fit_props,
                    column_projection: {
                        visible_to_source: [0, 1, 2],
                        source_to_visible: [0, 1, 2],
                        hidden_count: 0,
                    },
                }));
            });
            await act(async () => land(true));
            await vi.waitFor(() => expect(outcome).toEqual({ kind: 'changed' }));

            grid_mock.get_row.mockImplementation(((row: number) =>
                row === 1 ? undefined : cells('x')) as any);
            await act(async () => {
                outcome = await grid_actions_ref.current!.scan_row_fits();
            });
            expect(outcome).toEqual({ kind: 'unloaded' });
        });
    });

    it('fits the row to the lines its cells paint, written by source row', async () => {
        // Display row 1 is source row 3.
        grid_mock.source_row_for_display = (display_row: number) => [2, 3, 0, 1][display_row];
        const on_row_fit = await render_fit({ 0: 'a', 1: 'x'.repeat(30), 2: 'b', 3: 'c' });
        double_click_border(1);
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith(
            [{ start: 3, end: 3, height: 62 }],
            undefined,
        );
    });

    it('fits every selected row to its own height, shrinking a row that fits the default', async () => {
        const on_row_fit = await render_fit(
            { 0: 'a', 1: 'x'.repeat(30), 2: 'two\nlines', 3: 'c' },
            { row_heights: { 0: 80 } },
        );
        await select_rows([0, 1, 2]);
        double_click_border(1);
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith([
            // At the default, the row keeps no custom height.
            { start: 0, end: 0, height: null },
            { start: 1, end: 1, height: 62 },
            { start: 2, end: 2, height: 44 },
        ], undefined);
    });

    it('keeps a row tall enough to wrap when one line would be cut at a quarter of its width in characters', async () => {
        // 30 narrow glyphs fit 84px on one line, but the one-line painter
        // draws at most 100 / 4 = 25 characters.
        const on_row_fit = await render_fit({ 0: 'i'.repeat(30), 1: 'i'.repeat(25), 2: 'c', 3: 'd' });
        await select_rows([0, 1]);
        double_click_border(0);
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith([
            { start: 0, end: 0, height: 44 },
            { start: 1, end: 1, height: null },
        ], undefined);
    });

    it('gives blank lines after the last visible one no room', async () => {
        const on_row_fit = await render_fit({ 0: 'a\n', 1: 'a\n\n  ', 2: 'a\n\nb', 3: 'd' });
        await select_rows([0, 1, 2]);
        double_click_border(0);
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith([
            { start: 0, end: 1, height: null },
            { start: 2, end: 2, height: 62 },
        ], undefined);
    });

    it('keeps the default for text that paints whole there, reaching into the right padding', async () => {
        // 13 × 7 = 91px: two lines at the 84px wrap width, but whole at the
        // default height, where it is clipped only at the cell's 92px edge.
        const on_row_fit = await render_fit({ 0: 'x'.repeat(13), 1: 'x'.repeat(14), 2: 'c', 3: 'd' });
        await select_rows([0, 1]);
        double_click_border(0);
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith([
            { start: 0, end: 0, height: null },
            { start: 1, end: 1, height: 44 },
        ], undefined);
    });

    it('lets one line keep the default height when Auto-fit Columns has the default height wrap', async () => {
        const on_row_fit = await render_fit({ 0: 'i'.repeat(30), 1: 'b', 2: 'c', 3: 'd' }, { auto_fit_active: true });
        double_click_border(0);
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith([{ start: 0, end: 0, height: null }], undefined);
    });

    it('fits only the row whose border it was when that row is not selected', async () => {
        const on_row_fit = await render_fit({ 0: 'x'.repeat(30), 1: 'x'.repeat(30), 2: 'b', 3: 'c' });
        await select_rows([2, 3]);
        double_click_border(0);
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith(
            [{ start: 0, end: 0, height: 62 }],
            undefined,
        );
    });

    it('is not a double-click after a drag, or with a press elsewhere between the clicks', async () => {
        const on_row_fit = await render_fit({ 0: 'x'.repeat(30), 1: 'b', 2: 'c', 3: 'd' });
        // A drag that came back to where it started is still a drag.
        act(() => {
            window.dispatchEvent(new Event('pointerdown'));
            (grid_mock.row_resize_props!.on_resize_start as (row: number, height: number) => void)(0, 24);
            (grid_mock.row_resize_props!.on_resize as (row: number, height: number) => void)(0, 40);
            (grid_mock.row_resize_props!.on_resize as (row: number, height: number) => void)(0, 24);
            (grid_mock.row_resize_props!.on_resize_end as (row: number, height: number) => void)(0, 24);
        });
        click_border(0);
        fit(0);
        click_border(0);
        act(() => window.dispatchEvent(new Event('pointerdown')));
        click_border(0);
        fit(0);
        // Clicks on two different borders.
        click_border(1);
        click_border(0);
        fit(0);
        expect(on_row_fit).not.toHaveBeenCalled();
        double_click_border(0);
        expect(on_row_fit).toHaveBeenCalledOnce();
    });

    it('skips rows that are not loaded, and says how many', async () => {
        const on_row_fit = await render_fit({ 0: 'a', 1: 'x'.repeat(30) });
        await select_rows([1, 2, 3]);
        double_click_border(1);
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith(
            [{ start: 1, end: 1, height: 62 }],
            undefined,
        );
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: 'Auto-fit skipped 2 rows that are not loaded. Scroll to them and try again.',
        });
    });

    it('reads a selection larger than the loaded rows through the rows the loader holds', async () => {
        // The loader holds rows 1 and 3, and only they have cells; the
        // selection (rows 0-2) is larger than what it holds, so the fit reads
        // the held rows (3 is outside the selection) and never asks for 0 or 2.
        grid_mock.resident_row_ranges = [{ start: 1, end: 1 }, { start: 3, end: 3 }];
        const on_row_fit = await render_fit({ 1: 'x'.repeat(30), 3: 'x'.repeat(30) });
        await select_rows([0, 1, 2]);
        grid_mock.get_row.mockClear();
        double_click_border(1);
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith(
            [{ start: 1, end: 1, height: 62 }],
            undefined,
        );
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: 'Auto-fit skipped 2 rows that are not loaded. Scroll to them and try again.',
        });
        const asked = new Set(grid_mock.get_row.mock.calls.map(([row]) => row));
        expect(asked.has(0)).toBe(false);
        expect(asked.has(2)).toBe(false);
    });

    it('takes the border strip down when the grid scrolls under a still pointer', async () => {
        await render_fit({ 0: 'a', 1: 'b', 2: 'c', 3: 'd' });
        grid_mock.row_resize_set_target.mockClear();
        // Glide scrolls an element inside the root; scroll does not bubble.
        const root_element = container!.querySelector('.grid-shell-root')!;
        // An editor's text scrolling inside the grid moves no row.
        const textarea = document.createElement('textarea');
        root_element.appendChild(textarea);
        act(() => textarea.dispatchEvent(new Event('scroll')));
        expect(grid_mock.row_resize_set_target).not.toHaveBeenCalled();
        const scroller = document.createElement('div');
        scroller.className = 'dvn-scroller';
        root_element.appendChild(scroller);
        act(() => scroller.dispatchEvent(new Event('scroll')));
        expect(grid_mock.row_resize_set_target).toHaveBeenCalledWith(null);
    });

    it('fits only while the row\'s border is under the double-click, and drops a strip that is out of date', async () => {
        const on_row_fit = await render_fit({ 0: 'x'.repeat(30), 1: 'b', 2: 'c', 3: 'd' });
        grid_mock.row_resize_set_target.mockClear();
        // Row 0 ends at 46 now, after an undo under a still pointer at 70.
        click_border(0);
        click_border(0);
        fit(0, 70);
        expect(on_row_fit).not.toHaveBeenCalled();
        expect(grid_mock.row_resize_set_target).toHaveBeenCalledWith(null);
        // Its border moved 3px (inside the strip): the double-click is on it.
        click_border(0);
        click_border(0);
        fit(0, 49);
        expect(on_row_fit).toHaveBeenCalledOnce();
        // A grid that cannot say where the row is fits nothing.
        grid_mock.get_bounds.mockImplementation(() => undefined);
        double_click_border(0);
        expect(on_row_fit).toHaveBeenCalledOnce();
    });

    it('fits nothing when the gesture may not start', async () => {
        const on_row_fit = await render_fit(
            { 0: 'x'.repeat(30), 1: 'b', 2: 'c', 3: 'd' },
            { size_gesture_may_start: () => false },
        );
        double_click_border(0);
        expect(on_row_fit).not.toHaveBeenCalled();
    });
});

describe('GridShell row resizing', () => {
    type IndexedHeight = ((row: number) => number) & {
        readonly rowHeightIndex: { top(row: number): number; height(row: number): number; rowAtY(y: number): number };
    };
    const indexed_height = () => {
        const row_height = grid_mock.props!.rowHeight;
        expect(typeof row_height).toBe('function');
        return row_height as IndexedHeight;
    };
    const six_rows = (overrides: Partial<GridShellProps> = {}) => props({
        sheet_meta: { ...props().sheet_meta, rowCount: 6, sourceRowCount: 6 },
        row_count: 6,
        ...overrides,
    });

    it('hands the grid its row heights with an index that agrees with them', async () => {
        await render_grid(six_rows({
            row_heights: { 1: 36, 3: 52, 9: 99 },
            row_height_overlay: [{ rows: [{ start: 3, end: 4 }], height: 40, requestId: 'drag' }],
        }));
        const row_height = indexed_height();
        const expected = [24, 36, 24, 40, 40, 24];
        expect(expected.map((_, row) => row_height(row))).toEqual(expected);
        expect(expected.map((_, row) => row_height.rowHeightIndex.height(row))).toEqual(expected);
        // Past the last row every row takes the default, whatever is stored at its number.
        expect(row_height(9)).toBe(24);
        let top = 0;
        for (let row = 0; row <= expected.length; row++) {
            expect(row_height.rowHeightIndex.top(row)).toBe(top);
            top += expected[row] ?? 24;
        }
        expect(row_height.rowHeightIndex.rowAtY(24 + 36 + 1)).toBe(2);
    });

    it('keeps the same row heights across a page arrival, and changes them with the stored heights', async () => {
        const shell_props = six_rows({ row_heights: { 1: 36 } });
        const GridShell = await render_grid(shell_props);
        const before = indexed_height();
        grid_mock.loader_version = 1;
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...shell_props }));
        });
        expect(grid_mock.props!.rowHeight).toBe(before);
        // Another record with the same heights: still the same.
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...shell_props, row_heights: { 1: 36 } }));
        });
        expect(grid_mock.props!.rowHeight).toBe(before);
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...shell_props, row_heights: { 1: 36, 2: 48 } }));
        });
        const after = indexed_height();
        expect(after).not.toBe(before);
        expect(after(2)).toBe(48);
        expect(after.rowHeightIndex.top(3)).toBe(24 + 36 + 48);
    });

    it('follows a pending row whose height changes, through the store', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['band-a'], { id: 'plain', format: { kind: 'none' } }, 1);
        await render_grid(six_rows({
            row_heights: { 0: 30 },
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        expect(indexed_height()(6)).toBe(24);
        await act(async () => {
            pending.set_row_heights('session', new Set(['band-a']), 64);
        });
        const row_height = indexed_height();
        expect(row_height(6)).toBe(64);
        expect(row_height.rowHeightIndex.top(7)).toBe(30 + 5 * 24 + 64);
    });

    it('saves a drag of a fractional height by the distance dragged, unrounded', async () => {
        const on_row_resize = vi.fn();
        await render_grid(six_rows({ row_heights: { 1: 26.8 }, on_row_resize }));
        const drawn = indexed_height()(1);
        expect(drawn).not.toBe(26.8);
        expect(Math.abs(drawn - 26.8)).toBeLessThan(2 ** -16);
        const resize = grid_mock.row_resize_props as Record<string, (row: number, height: number) => void>;
        act(() => resize.on_resize_start!(1, drawn));
        act(() => resize.on_resize!(1, drawn + 1));
        act(() => resize.on_resize_end!(1, drawn + 1));
        expect(on_row_resize).toHaveBeenCalledWith([{ start: 1, end: 1 }], 27.8, { gesture: true });
    });

    it('saves a drag of a capped row by where it was dragged to', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['band-a'], { id: 'plain', format: { kind: 'none' } }, 1);
        pending.set_row_heights('session', new Set(['band-a']), 8192);
        const on_row_resize = vi.fn();
        await render_grid(six_rows({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            on_row_resize,
        }));
        const resize = grid_mock.row_resize_props as Record<string, (row: number, height: number) => void>;
        act(() => resize.on_resize_start!(6, 4096));
        act(() => resize.on_resize!(6, 3000));
        act(() => resize.on_resize_end!(6, 3000));
        // An unsaved row's height is the session's: it changes in the store.
        expect(on_row_resize.mock.calls.map((call) => call[1])).not.toContain(4096);
        expect(pending.snapshot().appendedRows[0]!.viewerRowHeight).toBe(3000);
    });

    it('saves a drag that stopped at a limit at the limit', async () => {
        for (const [stored, dragged_to] of [[14.3 * 96 / 72, 20], [4096.000011444092, 3000], [4000.3, 4096]]) {
            const pending = create_pending_row_store({ session_id: 'session' });
            pending.append_rows('session', ['band-a'], { id: 'plain', format: { kind: 'none' } }, 1);
            pending.set_row_heights('session', new Set(['band-a']), stored);
            await render_grid(six_rows({
                editing_session_held: true,
                csv_editable: true,
                edit_session_id: 'session',
                pending_row_store: pending,
            }));
            const drawn = indexed_height()(6);
            const resize = grid_mock.row_resize_props as Record<string, (row: number, height: number) => void>;
            act(() => resize.on_resize_start!(6, drawn));
            act(() => resize.on_resize!(6, dragged_to));
            act(() => resize.on_resize_end!(6, dragged_to));
            expect(pending.snapshot().appendedRows[0]!.viewerRowHeight, `${stored} → ${dragged_to}`).toBe(dragged_to);
            act(() => root?.unmount());
        }
    });

    it('caps the default row height of a huge font as it caps every drawn height', async () => {
        theme_mock.font_size_px = 3000;
        await render_grid(six_rows());
        expect(grid_mock.props!.rowHeight).toBe(4096);
    });

    it('starts a border drag at the drawn height of a row taller than the grid draws', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['band-a'], { id: 'plain', format: { kind: 'none' } }, 1);
        pending.set_row_heights('session', new Set(['band-a']), 8192);
        await render_grid(six_rows({
            row_heights: { 0: 30 },
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }));
        expect(indexed_height()(6)).toBe(4096);
        // A drag on its bottom border starts from the 4,096 px the grid draws,
        // so the guide does not jump to 8,192 px less on its first move.
        const on_mouse_move = grid_mock.props!.onMouseMove as (args: Record<string, unknown>) => void;
        grid_mock.row_resize_set_target.mockClear();
        on_mouse_move({
            kind: 'cell', location: [0, 6], buttons: 0,
            bounds: { x: 30, y: 60, width: 100, height: 4096 },
            localEventX: 10, localEventY: 4094,
        });
        expect(grid_mock.row_resize_set_target).toHaveBeenLastCalledWith({ row: 6, boundary_y: 60 + 4096, height: 4096 });
    });

    it('resizes every selected row when the dragged row belongs to the selection', async () => {
        const on_row_resize = vi.fn();
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 6,
                sourceRowCount: 6,
            },
            row_count: 6,
            on_row_resize,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => {
            on_selection_change({
                columns: compact([]),
                rows: compact([1, 3, 4]),
            });
        });
        const on_visible_region_changed = grid_mock.props!.onVisibleRegionChanged as
            (region: { x: number; y: number; width: number; height: number }) => void;
        act(() => on_visible_region_changed({ x: 0, y: 3, width: 2, height: 1 }));

        const on_resize_start = grid_mock.row_resize_props!.on_resize_start as
            (row: number, height: number) => void;
        const on_resize = grid_mock.row_resize_props!.on_resize as
            (row: number, height: number) => void;
        const on_resize_end = grid_mock.row_resize_props!.on_resize_end as
            (row: number, height: number) => void;
        act(() => on_resize_start(3, 24));
        act(() => on_resize(3, 52));

        expect(on_row_resize).not.toHaveBeenCalled();
        const get_row_height = grid_mock.props!.rowHeight as (row: number) => number;
        // Row 3 is not the first selected row, so previewing row 1 would shift
        // the dragged boundary away from the pointer. All rows commit on end.
        expect(get_row_height(1)).toBe(24);
        expect(get_row_height(2)).toBe(24);
        expect(get_row_height(3)).toBe(52);
        expect(get_row_height(4)).toBe(24);
        expect(grid_mock.update_cells).toHaveBeenCalledWith([
            { cell: [0, 3] }, { cell: [1, 3] },
        ]);
        act(() => on_resize_end(3, 52));
        expect(on_row_resize).toHaveBeenCalledOnce();
        // Coalesced into display-row intervals: 1 alone, then 3–4.
        // A drag is a gesture: it is answered and becomes a step.
        expect(on_row_resize).toHaveBeenCalledWith(
            [{ start: 1, end: 1 }, { start: 3, end: 4 }],
            52,
            { gesture: true },
        );
    });

    it('previews all selected rows when dragging the first selected row', async () => {
        const on_row_resize = vi.fn();
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 6,
                sourceRowCount: 6,
            },
            row_count: 6,
            row_heights: { 1: 24, 3: 36, 4: 44 },
            on_row_resize,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([1, 3, 4]),
        }));
        const on_resize_start = grid_mock.row_resize_props!.on_resize_start as
            (row: number, height: number) => void;
        const on_resize = grid_mock.row_resize_props!.on_resize as
            (row: number, height: number) => void;
        act(() => on_resize_start(1, 24));
        let get_row_height = grid_mock.props!.rowHeight as (row: number) => number;
        expect(get_row_height(1)).toBe(24);
        expect(get_row_height(3)).toBe(36);
        expect(get_row_height(4)).toBe(44);
        act(() => on_resize(1, 48));

        get_row_height = grid_mock.props!.rowHeight as (row: number) => number;
        expect(get_row_height(1)).toBe(48);
        expect(get_row_height(2)).toBe(24);
        expect(get_row_height(3)).toBe(48);
        expect(get_row_height(4)).toBe(48);
        expect(on_row_resize).not.toHaveBeenCalled();
    });

    it('resizes only the dragged row when it is outside the selection', async () => {
        const on_row_resize = vi.fn();
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 6,
                sourceRowCount: 6,
            },
            row_count: 6,
            on_row_resize,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => {
            on_selection_change({
                columns: compact([]),
                rows: compact([1, 3, 4]),
            });
        });

        const on_resize_start = grid_mock.row_resize_props!.on_resize_start as
            (row: number, height: number) => void;
        const on_resize = grid_mock.row_resize_props!.on_resize as
            (row: number, height: number) => void;
        const on_resize_end = grid_mock.row_resize_props!.on_resize_end as
            (row: number, height: number) => void;
        act(() => on_resize_start(2, 24));
        act(() => on_resize(2, 48));

        expect(on_row_resize).not.toHaveBeenCalled();
        act(() => on_resize_end(2, 48));
        expect(on_row_resize).toHaveBeenCalledOnce();
        expect(on_row_resize).toHaveBeenCalledWith([{ start: 2, end: 2 }], 48, { gesture: true });
        expect(grid_mock.update_cells).not.toHaveBeenCalled();
    });

    it('commits nothing when the rows under a held border change', async () => {
        // A row insert undone from the keyboard while a row border is held:
        // the drag's display indexes, the dragged row and the selection it
        // resizes with, name other rows by the time the button comes up.
        const on_row_resize = vi.fn();
        const pending = create_pending_row_store({ session_id: 'session' });
        const template = { id: 'plain', format: { kind: 'none' as const } };
        pending.append_rows('session', ['pending-row-1', 'pending-row-2'], template, 1);
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
            on_row_resize,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([0, 2]) }));
        const on_resize_start = grid_mock.row_resize_props!.on_resize_start as
            (row: number, height: number) => void;
        const on_resize = grid_mock.row_resize_props!.on_resize as
            (row: number, height: number) => void;
        act(() => on_resize_start(0, 24));
        act(() => on_resize(0, 48));
        // One of the rows is taken out from under the drag.
        await act(async () => {
            pending.remove_rows('session', new Set(['pending-row-1']));
        });
        const on_resize_end = grid_mock.row_resize_props!.on_resize_end as
            (row: number, height: number) => void;
        act(() => on_resize_end(0, 48));
        expect(on_row_resize).not.toHaveBeenCalled();

        // The next drag, on the rows as they now stand, is an ordinary one.
        act(() => (grid_mock.row_resize_props!.on_resize_start as typeof on_resize_start)(0, 24));
        act(() => (grid_mock.row_resize_props!.on_resize as typeof on_resize)(0, 40));
        act(() => (grid_mock.row_resize_props!.on_resize_end as typeof on_resize_end)(0, 40));
        expect(on_row_resize).toHaveBeenCalledOnce();
    });

    it('bounds repaint damage for a large selected range to the visible viewport', async () => {
        const on_row_resize = vi.fn();
        const selected = Array.from({ length: 10_000 }, (_, row) => row);
        await render_grid(props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 20_000,
                sourceRowCount: 20_000,
            },
            row_count: 20_000,
            on_row_resize,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => {
            on_selection_change({ columns: compact([]), rows: compact(selected) });
        });
        const on_visible_region_changed = grid_mock.props!.onVisibleRegionChanged as
            (region: { x: number; y: number; width: number; height: number }) => void;
        act(() => on_visible_region_changed({ x: 1, y: 0, width: 1, height: 2 }));

        const on_resize_start = grid_mock.row_resize_props!.on_resize_start as
            (row: number, height: number) => void;
        const on_resize = grid_mock.row_resize_props!.on_resize as
            (row: number, height: number) => void;
        const on_resize_end = grid_mock.row_resize_props!.on_resize_end as
            (row: number, height: number) => void;
        act(() => on_resize_start(0, 24));
        act(() => on_resize(0, 40));
        act(() => on_resize(0, 50));
        act(() => on_resize(0, 60));

        expect(on_row_resize).not.toHaveBeenCalled();
        expect(grid_mock.update_cells).toHaveBeenCalledWith([
            { cell: [1, 0] },
            { cell: [1, 1] },
        ]);
        act(() => on_resize_end(0, 60));
        expect(on_row_resize).toHaveBeenCalledOnce();
        // Ten thousand contiguous selected rows leave as one interval, not ten thousand
        // row numbers: the request that crosses to the host is the size of the gesture,
        // not of the selection.
        expect(on_row_resize.mock.calls[0][0]).toEqual([{ start: 0, end: 9_999 }]);
    });
});

describe('GridShell cut hyperlinks', () => {
    const link = { kind: 'external' as const, target: 'https://example.com/' };
    const other = { kind: 'external' as const, target: 'https://other.example/' };

    async function cut(override?: typeof link | null) {
        const store = create_edit_session_store({ session_id: 'cut' }, {
            ...(override === undefined ? {} : {
                '0:0': { value: 'site', base: 'site', link: override, baseLink: link },
            }),
            '0:2': { value: 'plain', base: 'plain', link: other, baseLink: null },
        });
        const history = create_history_store();
        grid_mock.get_row.mockImplementation(() => [
            { raw: 'site', formatted: 'site', bold: false, italic: false, hyperlink: link },
            null,
            { raw: 'plain', formatted: 'plain', bold: false, italic: false },
        ] as any);
        const initial = props({
            editing_session_held: true, csv_editable: true, edit_syntax: 'markdown',
            edit_session_id: 'cut', edit_session: store, history_store: history,
        });
        const GridShell = await render_grid(initial);
        const paste = grid_mock.props!.onCellsEdited as (items: unknown[], source: string) => unknown;
        await act(async () => {
            expect(paste([
                { location: [1, 0], value: { kind: 'text', data: 'site' }, movedFrom: [0, 0] },
                { location: [0, 0], value: { kind: 'text', data: '' } },
            ], 'paste')).toBe(true);
        });
        expect(history.snapshot().undoStack).toHaveLength(1);
        expect(history.snapshot().undoStack[0].action.changes).toHaveLength(2);
        expect(store.get('0:0')?.link).toBeUndefined();
        const move = store.get('0:2')!.movedFrom!;
        const render_moves = async (active: boolean) => {
            await act(async () => root!.render(React.createElement(GridShell, {
                ...initial,
                cell_moves: active ? [{
                    sheetIndex: 0, sourceRow: 0, sourceColumn: 0,
                    destinationRow: 0, destinationColumn: 2, order: move.order,
                }] : [],
            })));
        };
        await render_moves(true);
        const painted = (column: number) => (grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data: { hyperlink?: typeof link } })([column, 0]).data.hyperlink;
        expect(painted(0)).toBeUndefined();
        return { store, painted };
    }

    it('shows the moved link when a restored draft’s source page arrives', async () => {
        const initial = props({
            editing_session_held: true, csv_editable: true, edit_syntax: 'markdown',
            edit_session_id: 'draft', edit_session: create_edit_session_store({ session_id: 'draft' }, {
                '0:2': { value: 'site', base: 'plain', movedFrom: { row: 0, col: 0, order: 1 } },
            }),
            cell_moves: [{ sheetIndex: 0, sourceRow: 0, sourceColumn: 0,
                destinationRow: 0, destinationColumn: 2, order: 1 }],
        });
        grid_mock.unloaded_source_rows.add(0);
        grid_mock.get_row.mockImplementation(row => [
            { raw: 'site', formatted: 'site', bold: false, italic: false, hyperlink: row === 0 ? link : undefined },
            null,
            { raw: 'plain', formatted: 'plain', bold: false, italic: false },
        ] as any);
        const GridShell = await render_grid(initial);
        const painted = () => (grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data: { hyperlink?: typeof link } })([1, 0]).data.hyperlink;
        expect(painted()).toBeUndefined();
        grid_mock.unloaded_source_rows.delete(0);
        grid_mock.loader_version++;
        await act(async () => root!.render(React.createElement(GridShell, { ...initial })));
        expect(painted()).toEqual(link);
    });

    it.each(['site', ''])('removes the moved link in an appended row with text %j', async text => {
        const pending = create_pending_row_store({ session_id: 'cut' });
        pending.append_rows('cut', ['new'], { id: 'plain', format: { kind: 'none' } }, 1);
        grid_mock.get_row.mockImplementation(() => [
            { raw: text, formatted: text, bold: false, italic: false, hyperlink: link },
        ] as any);
        const initial = props({
            editing_session_held: true, csv_editable: true, edit_syntax: 'markdown',
            edit_session_id: 'cut', pending_row_store: pending,
            edit_session: create_edit_session_store({ session_id: 'cut' }),
        });
        const GridShell = await render_grid(initial);
        const paste = grid_mock.props!.onCellsEdited as (items: unknown[], source: string) => unknown;
        await act(async () => {
            expect(paste([
                { location: [1, 1], value: { kind: 'text', data: text }, movedFrom: [0, 0] },
                { location: [0, 0], value: { kind: 'text', data: '' } },
            ], 'paste')).toBe(true);
        });
        const destination = () => pending.snapshot().appendedRows[0].cells[2];
        const move = destination()!.movedFrom!;
        await act(async () => root!.render(React.createElement(GridShell, {
            ...initial,
            cell_moves: [{ sheetIndex: 0, order: move.order, sourceRow: 0, sourceColumn: 0,
                destinationRow: 1, destinationColumn: 2 }],
        })));
        const menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => menu([1, 1], {
            preventDefault: vi.fn(), bounds: { x: 0, y: 0, width: 40, height: 24 },
            localEventX: 10, localEventY: 10,
        }));
        await act(async () => find_button((label) => label.startsWith('Edit hyperlink'))!.click());
        expect((field('hyperlink-target') as HTMLInputElement).value).toBe(link.target);
        await act(async () => button('Remove link').click());
        expect(destination()).toMatchObject({ value: text, movedFrom: move, link: null });
        const painted = (grid_mock.props!.getCellContent as
            (cell: [number, number]) => { data: { hyperlink?: typeof link } })([1, 1]);
        expect(painted.data.hyperlink).toBeUndefined();
    });

    it('paints the original link on the destination and allows its removal before Save', async () => {
        const { store, painted } = await cut();
        expect(store.get('0:2')?.link).toBeUndefined();
        expect(painted(1)).toEqual(link);
        const menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => menu([1, 0], {
            preventDefault: vi.fn(), bounds: { x: 0, y: 0, width: 40, height: 24 },
            localEventX: 10, localEventY: 10,
        }));
        await act(async () => find_button((text) => text.startsWith('Edit hyperlink'))!.click());
        expect((field('hyperlink-target') as HTMLInputElement).value).toBe(link.target);
        await act(async () => button('Remove link').click());
        expect(painted(1)).toBeUndefined();
        expect(store.get('0:2')).toMatchObject({ link: null, baseLink: null, value: 'site' });
    });

    it.each([null, other])('moves a pending link override (%j) as part of the cut', async (override) => {
        const { store, painted } = await cut(override);
        expect(store.get('0:2')).toMatchObject({ link: override, baseLink: null });
        expect(painted(1)).toEqual(override ?? undefined);
    });
});

describe('GridShell hyperlink dialog admission', () => {
    // Opening the dialog: a session held on a markdown sheet, right-click a cell,
    // click "Hyperlink…", then Save a valid target.
    async function open_dialog() {
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([0, 0], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 0, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        const open = find_button((text) => text.startsWith('Hyperlink'));
        expect(open).toBeDefined();
        await act(async () => open!.click());
    }

    async function save_link() {
        await act(async () => set_input_value(
            field('hyperlink-target') as HTMLInputElement,
            'https://link.test/',
        ));
        await act(async () => button('Save').click());
    }

    const link_props = (editing_ref: React.RefObject<EditingHandle | null>) => props({
        editing_session_held: true,
        csv_editable: true,
        edit_syntax: 'markdown',
        editing_ref,
        edit_session_id: 'session-1',
    });

    it('commits a hyperlink while edits are still admitted', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        await render_grid(link_props(editing_ref));
        await open_dialog();
        await save_link();
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(true);
    });

    it('folds a hyperlink draft into a Cmd/Ctrl+S save', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const store = create_edit_session_store({ session_id: 'session-1' });
        let submitted: Record<string, DirtyEntry> = {};
        const on_save_request = vi.fn((): CsvSaveOperation => {
            submitted = Object.fromEntries(store.snapshot());
            return {
                editSessionId: 'session-1',
                saveRequestId: 'save-link-draft',
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'Sheet1',
                    edits: Object.fromEntries(
                        Object.entries(submitted).map(([key, entry]) => [key, entry.value]),
                    ),
                    dirtyEdits: submitted,
                }],
            };
        });
        await render_grid({
            ...link_props(editing_ref),
            edit_session: store,
            on_save_request,
        });
        await open_dialog();
        const dialog_pin = grid_mock.pin_rows.mock.results.at(-1)!.value as symbol;
        await act(async () => set_input_value(
            field('hyperlink-target') as HTMLInputElement,
            'https://shortcut.test/path',
        ));

        await act(async () => {
            field('hyperlink-target').dispatchEvent(new KeyboardEvent('keydown', {
                key: 's',
                ctrlKey: true,
                bubbles: true,
                cancelable: true,
            }));
        });

        expect(on_save_request).toHaveBeenCalledOnce();
        expect(submitted['0:0']).toEqual(expect.objectContaining({
            link: { kind: 'external', target: 'https://shortcut.test/path' },
            baseLink: null,
        }));
        expect(document.getElementById('hyperlink-target')).toBeNull();
        expect(grid_mock.unpin_rows).toHaveBeenCalledWith(dialog_pin);
    });

    it('allows Cmd/Ctrl+S through an untouched empty hyperlink dialog', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const store = create_edit_session_store({ session_id: 'session-1' }, {
            '0:1': { value: 'pending', base: 'middle' },
        });
        const on_save_request = vi.fn((): CsvSaveOperation => ({
            editSessionId: 'session-1',
            saveRequestId: 'save-with-untouched-link-dialog',
            worksheets: [],
        }));
        await render_grid({
            ...link_props(editing_ref),
            edit_session: store,
            on_save_request,
        });
        await open_dialog();

        await act(async () => {
            field('hyperlink-target').dispatchEvent(new KeyboardEvent('keydown', {
                key: 's',
                ctrlKey: true,
                bubbles: true,
                cancelable: true,
            }));
        });

        expect(on_save_request).toHaveBeenCalledOnce();
        expect(document.getElementById('hyperlink-target')).toBeNull();
        expect(store.get('0:1')).toMatchObject({ value: 'pending', base: 'middle' });
        expect(store.get('0:1')?.link).toBeUndefined();
        expect(store.get('0:0')).toBeUndefined();
    });

    it('keeps an invalid hyperlink draft open and blocks Cmd/Ctrl+S', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const on_save_request = vi.fn();
        await render_grid({ ...link_props(editing_ref), on_save_request });
        await open_dialog();
        await act(async () => set_input_value(
            field('hyperlink-target') as HTMLInputElement,
            'not a web address',
        ));

        await act(async () => {
            field('hyperlink-target').dispatchEvent(new KeyboardEvent('keydown', {
                key: 'S',
                metaKey: true,
                bubbles: true,
                cancelable: true,
            }));
        });

        expect(on_save_request).not.toHaveBeenCalled();
        expect((field('hyperlink-target') as HTMLInputElement).value)
            .toBe('not a web address');
    });

    it('keeps a hyperlink draft when history replay refuses the gesture', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const store = create_edit_session_store({ session_id: 'session-1' });
        let gestures_admitted = false;
        const on_save_request = vi.fn((): CsvSaveOperation => ({
            editSessionId: 'session-1',
            saveRequestId: 'save-after-replay',
            worksheets: [{ sheetIndex: 0, edits: {}, dirtyEdits: {} }],
        }));
        await render_grid({
            ...link_props(editing_ref),
            edit_session: store,
            gestures_admitted: () => gestures_admitted,
            on_save_request,
        });
        await open_dialog();
        await act(async () => set_input_value(
            field('hyperlink-target') as HTMLInputElement,
            'https://after-replay.test',
        ));

        const save_shortcut = () => field('hyperlink-target').dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 's',
                ctrlKey: true,
                bubbles: true,
                cancelable: true,
            }),
        );
        await act(async () => { save_shortcut(); });
        expect(on_save_request).not.toHaveBeenCalled();
        expect(store.size()).toBe(0);
        expect(document.getElementById('hyperlink-target')).not.toBeNull();

        gestures_admitted = true;
        await act(async () => { save_shortcut(); });
        expect(on_save_request).toHaveBeenCalledOnce();
        expect(store.get('0:0')?.link).toEqual({
            kind: 'external',
            target: 'https://after-replay.test/',
        });
        expect(document.getElementById('hyperlink-target')).toBeNull();
    });

    it('keeps a hyperlink draft when its history row is no longer resident', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const store = create_edit_session_store({ session_id: 'session-1' });
        const on_save_request = vi.fn();
        await render_grid({
            ...link_props(editing_ref),
            edit_session: store,
            history_store: create_history_store(),
            on_save_request,
        });
        await open_dialog();
        await act(async () => set_input_value(
            field('hyperlink-target') as HTMLInputElement,
            'https://evicted-row.test',
        ));
        // The dialog owns the source identity, but history can no longer describe
        // the persisted side once the row leaves the loader. The gesture must be
        // refused without turning that refusal into permission to save.
        grid_mock.source_row_for_display = () => undefined;

        await act(async () => {
            field('hyperlink-target').dispatchEvent(new KeyboardEvent('keydown', {
                key: 's',
                ctrlKey: true,
                bubbles: true,
                cancelable: true,
            }));
        });

        expect(on_save_request).not.toHaveBeenCalled();
        expect(store.size()).toBe(0);
        expect(document.getElementById('hyperlink-target')).not.toBeNull();
    });

    it('closes a hyperlink once the close barrier is raised', async () => {
        // The barrier goes up while the dialog is already open — the one
        // ordering the menu gate cannot catch. Past it `post_pending_edits`
        // refuses to publish, so a link accepted here would sit in the store
        // and never reach the host: a silently dropped edit rather than a
        // refused one. Every other mutation path refuses at the same gate.
        const editing_ref = React.createRef<EditingHandle | null>();
        await render_grid(link_props(editing_ref));
        await open_dialog();
        await act(async () => editing_ref.current!.stop_edit_admission());
        expect(document.getElementById('hyperlink-target')).toBeNull();
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(false);
    });

    it('closes a hyperlink draft when the edit session ends', async () => {
        // A successful save no longer remounts GridShell. The dialog therefore
        // has to follow the session identity explicitly instead of relying on
        // unmount to make its now-sessionless Save button disappear.
        const editing_ref = React.createRef<EditingHandle | null>();
        const GridShell = await render_grid(link_props(editing_ref));
        await open_dialog();
        const dialog_pin = grid_mock.pin_rows.mock.results.at(-1)!.value as symbol;
        expect(field('hyperlink-target')).not.toBeNull();

        await act(async () => root!.render(React.createElement(GridShell, {
            ...link_props(editing_ref),
            editing_session_held: false,
            edit_session_id: undefined,
        })));
        expect(document.getElementById('hyperlink-target')).toBeNull();
        expect(grid_mock.unpin_rows).toHaveBeenCalledWith(dialog_pin);
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(false);

        // Reusing the same stable mount for a later session must not resurrect
        // the previous session's draft.
        await act(async () => root!.render(React.createElement(
            GridShell,
            link_props(editing_ref),
        )));
        expect(document.getElementById('hyperlink-target')).toBeNull();
    });

    it('does not carry a hyperlink draft into a replacement edit session', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const GridShell = await render_grid(link_props(editing_ref));
        await open_dialog();
        const dialog_pin = grid_mock.pin_rows.mock.results.at(-1)!.value as symbol;
        await act(async () => set_input_value(
            field('hyperlink-target') as HTMLInputElement,
            'https://old-session.test',
        ));
        field('hyperlink-target').focus();
        expect(document.activeElement).toBe(field('hyperlink-target'));

        await act(async () => root!.render(React.createElement(GridShell, {
            ...link_props(editing_ref),
            edit_session_id: 'session-2',
            edit_session: create_edit_session_store({ session_id: 'session-2' }),
        })));

        expect(document.getElementById('hyperlink-target')).toBeNull();
        expect(grid_mock.unpin_rows).toHaveBeenCalledWith(dialog_pin);
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(false);
        await vi.waitUntil(() => document.activeElement
            === document.querySelector('.data-editor-stub'));
    });

    it('does not steal focus on session replacement when another control owns it', async () => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const GridShell = await render_grid(link_props(editing_ref));
        await open_dialog();
        const surviving_target = document.createElement('button');
        document.body.appendChild(surviving_target);
        surviving_target.focus();

        await act(async () => root!.render(React.createElement(GridShell, {
            ...link_props(editing_ref),
            edit_session_id: 'session-2',
            edit_session: create_edit_session_store({ session_id: 'session-2' }),
        })));

        expect(document.getElementById('hyperlink-target')).toBeNull();
        expect(document.activeElement).toBe(surviving_target);
    });
});

describe('GridShell append dock', () => {
    const MAX_PENDING = 10_000;

    function admit_immediately(prefix = 'host-row') {
        let issued = 0;
        return vi.fn(async (count: number) => ({
            rowIds: Array.from(
                { length: count },
                () => `${prefix}-${(issued += 1)}`,
            ),
            formatTemplate: { id: 'plain', format: { kind: 'none' as const } },
            appendBasis: {
                sourceRowCount: 1,
                provisionalStartRow: 1,
                columnCount: 3,
                schemaFingerprint: 'schema',
            },
            settle: () => {},
        }));
    }

    function dock_props(overrides: Partial<GridShellProps> = {}) {
        return props({
            editing_session_held: true,
            edit_activation_id: 1,
            csv_editable: true,
            edit_session_id: 'session-1',
            ...overrides,
        });
    }

    it('withholds the launcher until appending is available', async () => {
        const GridShell = await render_grid(dock_props({
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
        }));
        // No `on_append_rows`: the host cannot reserve rows, so there is
        // nothing for the dock to offer.
        expect(document.querySelector('.append-dock-launcher')).toBeNull();

        await act(async () => {
            root!.render(React.createElement(GridShell, dock_props({
                pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
                on_append_rows: admit_immediately(),
            })));
        });
        expect(document.querySelector('.append-dock-launcher')).not.toBeNull();
    });

    it('names its expanded state and returns focus to the launcher on dismiss', async () => {
        await render_grid(dock_props({
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
            on_append_rows: admit_immediately(),
        }));
        const launcher = document.querySelector('.append-dock-launcher') as HTMLButtonElement;
        expect(launcher.getAttribute('aria-expanded')).toBe('false');
        expect(launcher.getAttribute('aria-label')).toBe('Add rows');

        await act(async () => { launcher.click(); });
        expect(launcher.getAttribute('aria-expanded')).toBe('true');
        expect(launcher.getAttribute('aria-label')).toBe('Close add rows');
        expect(document.querySelector('[role="group"]')?.getAttribute('aria-label'))
            .toBe('Add rows to the end of this worksheet');

        await act(async () => {
            document.querySelector('.append-dock')!.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            );
        });
        expect(launcher.getAttribute('aria-expanded')).toBe('false');
        expect(document.activeElement).toBe(launcher);
    });

    it('clamps the requested count to the remaining pending-append capacity', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        pending.append_rows(
            'session-1',
            Array.from({ length: MAX_PENDING - 3 }, (_, at) => `existing-${at}`),
            { id: 'plain', format: { kind: 'none' } },
            1,
        );
        await render_grid(dock_props({
            pending_row_store: pending,
            on_append_rows: admit_immediately(),
        }));
        await act(async () => {
            (document.querySelector('.append-dock-launcher') as HTMLButtonElement).click();
        });
        const count = field('append-dock-count') as HTMLInputElement;
        expect(count.max).toBe('3');

        await act(async () => set_input_value(count, '50'));
        expect(count.value).toBe('3');
        expect(button('Add 3 rows').disabled).toBe(false);
    });

    it('respects a format ceiling lower than the pending-append cap', async () => {
        await render_grid(dock_props({
            // Two source rows against a four-row ceiling leaves room for two.
            sheet_meta: { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 },
            row_count: 2,
            append_row_ceiling: 4,
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
            on_append_rows: admit_immediately(),
        }));
        await act(async () => {
            (document.querySelector('.append-dock-launcher') as HTMLButtonElement).click();
        });
        const count = field('append-dock-count') as HTMLInputElement;
        await act(async () => set_input_value(count, '9'));
        expect(count.value).toBe('2');
        expect(button('Add 2 rows')).toBeTruthy();
    });

    it('lets a delimited source append past the worksheet row ceiling', async () => {
        await render_grid(dock_props({
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 1_048_600,
                sourceRowCount: 1_048_600,
            },
            row_count: 1_048_600,
            append_row_ceiling: Number.POSITIVE_INFINITY,
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
            on_append_rows: admit_immediately(),
        }));
        expect(document.querySelector('.append-dock-launcher')).not.toBeNull();
    });

    it('stages N rows as one history entry and lands focus in the first of them', async () => {
        const history = create_history_store();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        await render_grid(dock_props({
            pending_row_store: pending,
            history_store: history,
            on_append_rows: admit_immediately(),
        }));
        await act(async () => {
            (document.querySelector('.append-dock-launcher') as HTMLButtonElement).click();
        });
        await act(async () => set_input_value(
            field('append-dock-count') as HTMLInputElement,
            '3',
        ));
        await act(async () => { button('Add 3 rows').click(); });
        await vi.waitUntil(() => pending.snapshot().appendedRows.length === 3);

        expect(history.snapshot().undoStack.map((entry) => entry.action.label))
            .toEqual(['Append 3 rows']);
        // The staged band starts at the row after the single source row, and
        // the caret lands in its first visible column.
        await vi.waitUntil(() => (grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current !== undefined);
        expect((grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell).toEqual([0, 1]);
        // Focus left the dock for the grid rather than staying on the button.
        expect(document.activeElement?.closest('.append-dock')).toBeFalsy();
        // Staging moved focus into the grid, so the dock closed behind it.
        expect(document.getElementById('append-dock-count')).toBeNull();
    });

    it('keeps the dock open when admission refuses the gesture', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const on_append_rows = vi.fn(async () => undefined);
        await render_grid(dock_props({
            pending_row_store: pending,
            on_append_rows,
        }));
        await act(async () => {
            (document.querySelector('.append-dock-launcher') as HTMLButtonElement).click();
        });
        await act(async () => { button('Add row').click(); });
        await vi.waitUntil(() => on_append_rows.mock.calls.length === 1);
        await vi.waitUntil(() => document.querySelector('.append-dock-add')
            ?.textContent === 'Add row');

        expect(pending.snapshot().appendedRows).toEqual([]);
        expect(document.getElementById('append-dock-count')).not.toBeNull();
    });
});

// The composer is an input method on the same append path: it collects text
// against the visible column names and hands it to the same pending band quick
// add stages into.
describe('GridShell append composer', () => {
    function admit_immediately(prefix = 'host-row') {
        let issued = 0;
        return vi.fn(async (count: number) => ({
            rowIds: Array.from(
                { length: count },
                () => `${prefix}-${(issued += 1)}`,
            ),
            formatTemplate: { id: 'plain', format: { kind: 'none' as const } },
            appendBasis: {
                sourceRowCount: 1,
                provisionalStartRow: 1,
                columnCount: 3,
                schemaFingerprint: 'schema',
            },
            settle: () => {},
        }));
    }

    function composer_props(overrides: Partial<GridShellProps> = {}) {
        return props({
            editing_session_held: true,
            edit_activation_id: 1,
            csv_editable: true,
            edit_session_id: 'session-1',
            on_append_rows: admit_immediately(),
            ...overrides,
        });
    }

    async function open_composer(): Promise<void> {
        await act(async () => {
            (document.querySelector('.append-dock-launcher') as HTMLButtonElement).click();
        });
        await act(async () => { button('Compose row…').click(); });
    }

    function field_labels(): string[] {
        return Array.from(document.querySelectorAll('.append-composer-field > label'))
            .map((label) => label.textContent ?? '');
    }

    it('offers one labeled field per visible column and nothing for hidden ones', async () => {
        await render_grid(composer_props({
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
        }));
        await open_composer();

        // The default projection hides source column 1.
        expect(field_labels()).toEqual(['A name', 'C name']);
        expect(document.querySelector('.append-composer-panel')?.getAttribute('aria-label'))
            .toBe('Compose a row from the visible columns');
        // Every field is a real label/control pair, and the first one has focus.
        for (const label of document.querySelectorAll<HTMLLabelElement>(
            '.append-composer-field > label',
        )) {
            expect(document.getElementById(label.htmlFor)).not.toBeNull();
        }
        expect(document.activeElement).toBe(field('append-composer-0-0'));
    });

    it('stages the composed values into the pending band as one history entry', async () => {
        const history = create_history_store();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const grid_focus_ref = React.createRef<GridFocusHandle | null>();
        await render_grid(composer_props({
            pending_row_store: pending,
            history_store: history,
            grid_focus_ref,
        }));
        await open_composer();
        await act(async () => set_input_value(
            field('append-composer-0-0') as HTMLInputElement,
            'left',
        ));
        await act(async () => set_input_value(
            field('append-composer-0-1') as HTMLInputElement,
            'right',
        ));
        await act(async () => { button('Stage row').click(); });
        await vi.waitUntil(() => pending.snapshot().appendedRows.length === 1);

        const [row] = pending.snapshot().appendedRows;
        // Display column 1 is source column 2; the hidden column stages blank.
        expect(row.cells[0]?.value).toBe('left');
        expect(row.cells[1]).toBeUndefined();
        expect(row.cells[2]?.value).toBe('right');
        // One staging gesture, one entry: the append and its values undo together.
        expect(history.snapshot().undoStack.map((entry) => entry.action.label))
            .toEqual(['Compose row']);
        // Focus followed the rows into the grid, as quick add does.
        await vi.waitUntil(() => (grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current !== undefined);
        expect((grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell).toEqual([0, 1]);
        await vi.waitUntil(() => grid_focus_ref.current?.has_focus() === true);
        expect(document.querySelector('.append-composer-panel')).toBeNull();
        expect(document.querySelector('.append-dock-panel')).toBeNull();
        expect(document.querySelector('.append-dock-launcher')?.getAttribute('aria-expanded'))
            .toBe('false');
    });

    it('offers a Pending Column and stages its value into the column, in the same history entry', async () => {
        const history = create_history_store();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const before = pending.snapshot();
        pending.stage_replace('session-1', before, {
            ...before,
            columnLayout: {
                columns: [
                    { kind: 'source', sourceColumn: 0 },
                    { kind: 'pending', pendingColumnId: 'c1' },
                    { kind: 'source', sourceColumn: 1 },
                    { kind: 'source', sourceColumn: 2 },
                ],
                removedSourceColumns: [],
                discardedPendingColumns: [],
            },
            pendingColumns: [{ id: 'c1', header: 'New column', cells: {}, format: { kind: 'none' }, createdOrder: 1 }],
        })!.commit();
        await render_grid(composer_props({ pending_row_store: pending, history_store: history }));
        await open_composer();
        expect(field_labels()).toEqual(['A name', 'New column', 'C name']);
        await act(async () => set_input_value(field('append-composer-0-0') as HTMLInputElement, 'left'));
        await act(async () => set_input_value(field('append-composer-0-1') as HTMLInputElement, 'typed'));
        // One store write, so the host gets one payload with the row and its Pending Column cell.
        const notifications: string[] = [];
        pending.subscribe((change) => notifications.push(change.kind));
        await act(async () => { button('Stage row').click(); });
        await vi.waitUntil(() => pending.snapshot().appendedRows.length === 1);
        const [row] = pending.snapshot().appendedRows;
        expect(row.cells[0]?.value).toBe('left');
        expect(pending.snapshot().pendingColumns?.[0]?.cells[`p:${row.id}`]?.value).toBe('typed');
        expect(notifications).toHaveLength(1);
        const entries = history.snapshot().undoStack;
        expect(entries.map((entry) => entry.action.label)).toEqual(['Compose row']);
        expect(entries[0]!.action.changes.map((change) => change.kind)).toContain('columnLayout');
        const undo = plan_pending_row_history_replay(entries[0]!.action, 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(undo.kind);
        const undone = undo.plans.at(-1)!.next;
        expect(undone.appendedRows).toEqual([]);
        expect(undone.pendingColumns?.[0]?.cells).toEqual({});
    });

    it('stages a batch composed with Add another row as one gesture', async () => {
        const history = create_history_store();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        await render_grid(composer_props({
            pending_row_store: pending,
            history_store: history,
        }));
        await open_composer();
        await act(async () => set_input_value(
            field('append-composer-0-0') as HTMLInputElement,
            'first',
        ));
        await act(async () => set_input_value(
            field('append-composer-0-1') as HTMLInputElement,
            'first right',
        ));
        await act(async () => { button('Add another row').click(); });
        await act(async () => set_input_value(
            field('append-composer-1-0') as HTMLInputElement,
            'second',
        ));
        await act(async () => { button('Stage 2 rows').click(); });
        await vi.waitUntil(() => pending.snapshot().appendedRows.length === 2);

        expect(pending.snapshot().appendedRows.map((row) => row.cells[0]?.value))
            .toEqual(['first', 'second']);
        expect(pending.snapshot().appendedRows[0]?.cells[2]?.value).toBe('first right');
        const value_edit_orders = pending.snapshot().appendedRows.flatMap((row) =>
            Object.values(row.cells).map((cell) => cell.valueEditOrder));
        expect(value_edit_orders).toHaveLength(3);
        expect(value_edit_orders.every((order) =>
            Number.isSafeInteger(order))).toBe(true);
        expect(new Set(value_edit_orders).size).toBe(1);
        expect(history.snapshot().undoStack.map((entry) => entry.action.label))
            .toEqual(['Compose 2 rows']);
    });

    it('stages a leading-equals field as the text a cell edit would produce', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        await render_grid(composer_props({
            pending_row_store: pending,
        }));
        await open_composer();
        await act(async () => set_input_value(
            field('append-composer-0-0') as HTMLInputElement,
            '=SUM(A1:A2)',
        ));
        await act(async () => { button('Stage row').click(); });
        await vi.waitUntil(() => pending.snapshot().appendedRows.length === 1);

        // No formula path of the composer's own: the same text, verbatim.
        expect(pending.snapshot().appendedRows[0].cells[0]?.value).toBe('=SUM(A1:A2)');
    });

    it('captures formula bases against every row in the composed batch', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const formula_reference_bases = vi.fn((
            _value: string,
            additional_pending_rows = 0,
        ) => additional_pending_rows === 2 ? [{
            targetSheetIndex: 0,
            targetSheetName: 'Sheet1',
            provisionalStartRow: 1,
            provisionalRowCount: 2,
        }] : []);
        await render_grid(composer_props({
            pending_row_store: pending,
            edit_syntax: 'markdown',
            formula_reference_bases,
        }));
        await open_composer();
        await act(async () => { button('Add another row').click(); });
        await act(async () => set_input_value(
            field('append-composer-1-0') as HTMLInputElement,
            '=A2',
        ));
        await act(async () => { button('Stage 2 rows').click(); });
        await vi.waitUntil(() => pending.snapshot().appendedRows.length === 2);

        expect(formula_reference_bases).toHaveBeenCalledWith('=A2', 2);
        expect(pending.snapshot().appendedRows[1].cells[0]?.formulaReferenceBases)
            .toMatchObject([{
                targetSheetIndex: 0,
                provisionalStartRow: 1,
                provisionalRowCount: 2,
            }]);
    });

    it('numbers composed rows by the worksheet row they will land on', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        await render_grid(composer_props({ pending_row_store: pending }));
        await open_composer();

        // The fixture's rows are already on the sheet, so the first composed
        // row is the one after them — not "Row 1".
        const legends = () => Array.from(
            document.querySelectorAll('.append-composer-row > legend'),
        ).map((legend) => legend.textContent);
        const [first] = legends();
        expect(first).not.toBe('Row 1');
        const first_number = Number.parseInt((first ?? '').replace(/\D/g, ''), 10);
        expect(first_number).toBeGreaterThan(1);

        await act(async () => { button('Add another row').click(); });
        expect(legends()).toEqual([
            `Row ${first_number}`,
            `Row ${first_number + 1}`,
        ]);
    });

    it('keys composed values by source column, not display position', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        await render_grid(composer_props({ pending_row_store: pending }));
        await open_composer();

        // The default projection hides source column 1, so the second field on
        // screen is source column 2. A draft keyed by display position would
        // stage this into column 1 — a column the user never saw.
        await act(async () => set_input_value(
            field('append-composer-0-1') as HTMLInputElement,
            'third column',
        ));
        await act(async () => { button('Stage row').click(); });
        await vi.waitUntil(() => pending.snapshot().appendedRows.length === 1);

        const { cells } = pending.snapshot().appendedRows[0];
        expect(cells['2']?.value).toBe('third column');
        expect(cells['1']).toBeUndefined();
    });

    it('returns focus to the count when an add is refused', async () => {
        await render_grid(composer_props({
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
            // Admission refuses, so the dock stays open. The controls were
            // disabled for the attempt, which blurs them.
            on_append_rows: vi.fn(async () => undefined),
        }));
        await act(async () => {
            (document.querySelector('.append-dock-launcher') as HTMLButtonElement).click();
        });
        const count = document.getElementById('append-dock-count');
        await act(async () => {
            (document.querySelector('.append-dock-add') as HTMLButtonElement).click();
        });

        await vi.waitUntil(() => document.activeElement === count);
        expect(document.querySelector('.append-dock-panel')).not.toBeNull();
    });

    it('stages composed rows as one publication carrying their values', async () => {
        await render_grid(composer_props({
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
        }));
        await open_composer();
        await act(async () => set_input_value(
            field('append-composer-0-0') as HTMLInputElement,
            'seeded',
        ));
        grid_mock.post_message.mockClear();
        await act(async () => { button('Stage row').click(); });

        // Appending blank and then writing the values was two store mutations,
        // so the host saw the row blank before it saw it filled — a flicker in
        // the grid and a second structural payload left outstanding behind it.
        const structural = () => grid_mock.post_message.mock.calls
            .map((call) => call[0])
            .filter((message) => message?.type === 'pendingChangesChanged');
        await vi.waitUntil(() => structural().length > 0);
        expect(structural()).toHaveLength(1);
        const [published] = structural();
        expect(published.changes.appendedRows).toHaveLength(1);
        expect(published.changes.appendedRows[0].cells['0']?.value).toBe('seeded');
    });

    it('stands the quick-add controls down while the composer is open', async () => {
        await render_grid(composer_props({
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
        }));
        await act(async () => {
            (document.querySelector('.append-dock-launcher') as HTMLButtonElement).click();
        });
        expect(document.getElementById('append-dock-count')).not.toBeNull();

        await act(async () => { button('Compose row…').click(); });
        // Two `add` buttons at once read as alternatives to each other, when in
        // fact quick add has nothing to do with the composed values.
        expect(document.getElementById('append-dock-count')).toBeNull();
        expect(document.querySelector('.append-dock-add')).toBeNull();
        expect(Array.from(document.querySelectorAll('button')).some(
            (candidate) => candidate.textContent === 'Compose row…',
        )).toBe(false);
        expect(document.querySelector('.append-dock-launcher')).toBeNull();
        expect(document.querySelector('.append-dock-panel')?.classList)
            .toContain('is-secondary-open');

        await act(async () => { button('Close').click(); });
        expect(document.getElementById('append-dock-count')).not.toBeNull();
        expect(document.querySelector('.append-dock-add')).not.toBeNull();
        await vi.waitUntil(() => document.activeElement?.textContent === 'Compose row…');
    });

    it('keeps an un-staged draft across close and reopen, and returns focus', async () => {
        await render_grid(composer_props({
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
        }));
        await open_composer();
        await act(async () => set_input_value(
            field('append-composer-0-0') as HTMLInputElement,
            'held',
        ));
        await act(async () => { button('Close').click(); });
        expect(document.querySelector('.append-composer-panel')).toBeNull();
        // Dismiss returns focus to the remounted control that opened the composer,
        // and the dock is still open beneath it.
        expect(document.activeElement?.textContent).toBe('Compose row…');
        expect(document.getElementById('append-dock-count')).not.toBeNull();

        await act(async () => { button('Compose row…').click(); });
        expect((field('append-composer-0-0') as HTMLInputElement).value).toBe('held');
    });

    it('restores focus after a composed row is refused', async () => {
        let finish_admission!: () => void;
        const admission_gate = new Promise<void>((resolve) => { finish_admission = resolve; });
        await render_grid(composer_props({
            pending_row_store: create_pending_row_store({ session_id: 'session-1' }),
            on_append_rows: vi.fn(async () => {
                await admission_gate;
                return undefined;
            }),
        }));
        await open_composer();
        const stage = button('Stage row');
        stage.focus();
        await act(async () => { stage.click(); });
        await vi.waitUntil(() => stage.disabled);
        // Browsers blur a focused control when it becomes disabled. jsdom does
        // not, so reproduce that observable explicitly before admission settles.
        document.body.tabIndex = -1;
        document.body.focus();
        expect(document.activeElement).not.toBe(stage);

        await act(async () => { finish_admission(); });
        await vi.waitUntil(() => document.activeElement === stage);
        expect(document.querySelector('.append-composer-panel')).not.toBeNull();
    });

    it('lets a held batch recover when append capacity shrinks', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const GridShell = await render_grid(composer_props({ pending_row_store: pending }));
        await open_composer();
        await act(async () => { button('Add another row').click(); });
        await act(async () => set_input_value(
            field('append-composer-0-0') as HTMLInputElement,
            'keep me',
        ));

        await act(async () => {
            root!.render(React.createElement(GridShell, composer_props({
                pending_row_store: pending,
                append_row_ceiling: 2,
            })));
        });
        expect(button('Stage 2 rows').disabled).toBe(true);
        const remove = button('Remove last row');
        remove.focus();
        await act(async () => { remove.click(); });
        const stage = button('Stage row');
        expect(stage.disabled).toBe(false);
        await vi.waitUntil(() => document.activeElement === stage);
        expect((field('append-composer-0-0') as HTMLInputElement).value).toBe('keep me');
    });
});

describe('GridShell history capture', () => {
    function capture_props(history_store: HistoryStore, overrides: Partial<GridShellProps> = {}) {
        return props({
            sheet_meta: {
                ...props().sheet_meta,
                name: 'Sheet1',
                worksheetId: 'rId1',
                rowCount: 3,
                sourceRowCount: 3,
            },
            row_count: 3,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session-1',
            history_store,
            ...overrides,
        });
    }

    function cells_edited(
        items: readonly { location: [number, number]; value: string }[],
        source: string,
    ) {
        const handler = grid_mock.props!.onCellsEdited as (
            batch: readonly { location: [number, number]; value: { kind: string; data: string } }[],
            gesture: string,
        ) => boolean;
        return handler(
            items.map(({ location, value }) => ({
                location,
                value: { kind: 'text', data: value },
            })),
            source,
        );
    }

    it('records the final pending-row removal with its append-basis transition', async () => {
        const history = create_history_store();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const basis = {
            sourceRowCount: 3,
            provisionalStartRow: 3,
            provisionalRowCount: 1,
            columnCount: 3,
            schemaFingerprint: 'schema',
        };
        pending.append_rows('session-1', ['pending-a'], {
            id: 'plain', format: { kind: 'none' },
        }, 1, basis);
        await render_grid(capture_props(history, { pending_row_store: pending }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, 3], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 96, width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        await act(async () => Array.from(document.querySelectorAll('button'))
            .find((candidate) => candidate.textContent === 'Remove pending row')!.click());

        expect(pending.snapshot().appendBasis).toBeUndefined();
        const action = history.snapshot().undoStack[0].action;
        expect(action.changes.map((change) => change.kind))
            .toEqual(['rowAppend', 'pendingRows']);
        const metadata = action.changes[1];
        if (metadata.kind !== 'pendingRows') throw new Error('Expected basis history');
        expect(metadata.delta.before.appendBasis).toEqual(basis);
        expect(metadata.delta.after.appendBasis).toBeUndefined();
    });

    it('resolves a stable source-row target before classifying stale coordinates', async () => {
        const history = create_history_store();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const cells = create_edit_session_store({ session_id: 'session-1' });
        pending.append_rows('session-1', ['pending-a'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        await render_grid(capture_props(history, {
            edit_session: cells,
            pending_row_store: pending,
        }));
        const handler = grid_mock.props!.onCellsEdited as (
            batch: readonly Record<string, unknown>[],
            gesture: string,
        ) => boolean;

        // Row 3 is the pending band. The cut payload's stable identity says
        // source row 0, because the numeric coordinate was captured before the
        // topology changed.
        const accepted = handler([{
            location: [0, 3],
            value: { kind: 'text', data: 'stable source edit' },
            targetRowIdentity: { kind: 'source', sourceRow: 0 },
            targetSourceColumn: 0,
        }], 'paste');

        expect(accepted).toBe(true);
        expect(cells.snapshot().get('0:0')?.value).toBe('stable source edit');
        expect(pending.snapshot().appendedRows[0].cells).toEqual({});
    });

    it('refuses both arms of a mixed paste when a source target is not resident', async () => {
        const history = create_history_store();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const cells = create_edit_session_store({ session_id: 'session-1' });
        pending.append_rows('session-1', ['pending-a'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        grid_mock.source_row_for_display = (display_row) => display_row + 1;
        await render_grid(capture_props(history, {
            edit_session: cells,
            pending_row_store: pending,
        }));
        const handler = grid_mock.props!.onCellsEdited as (
            batch: readonly Record<string, unknown>[],
            gesture: string,
        ) => boolean | 'refused' | 'stopped';
        const accepted = handler([{
            location: [0, 0],
            value: { kind: 'text', data: 'source edit' },
            targetRowIdentity: { kind: 'source', sourceRow: 0 },
            targetSourceColumn: 0,
        }, {
            location: [0, 3],
            value: { kind: 'text', data: 'pending edit' },
            targetRowIdentity: { kind: 'pending', pendingRowId: 'pending-a' },
            targetSourceColumn: 0,
        }], 'paste');

        // Refused, and already said why (the target is not loaded): stopped,
        // so Glide adds no "busy" message of its own.
        expect(accepted).toBe('stopped');
        expect(cells.snapshot()).toEqual(new Map());
        expect(pending.snapshot().appendedRows[0].cells).toEqual({});
        expect(history.snapshot().undoStack).toEqual([]);
    });

    it('commits a mixed source/pending highlight as one host-confirmed action', async () => {
        const history = create_history_store();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        pending.append_rows('session-1', ['pending-a'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        const highlight_ref: { current: HighlightSelectionHandle | null } = { current: null };
        const on_highlight_selection = vi.fn();
        await render_grid(capture_props(history, {
            pending_row_store: pending,
            highlight_ref,
            on_highlight_selection,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: {
                cell: [0, 2],
                range: { x: 0, y: 2, width: 1, height: 2 },
                rangeStack: [],
            },
        }));

        expect(highlight_ref.current?.apply('yellow')).toBe(true);
        expect(pending.snapshot().appendedRows[0].highlights).toBeUndefined();
        const pending_gesture = on_highlight_selection.mock.calls[0][2];
        expect(pending_gesture).toBeDefined();
        expect(pending_gesture.commit([{
            kind: 'highlight',
            delta: {
                worksheet: { sheetIndex: 0, sheetName: 'Sheet1', worksheetId: 'rId1' },
                sourceRow: 2,
                sourceColumn: 0,
                before: null,
                after: 'yellow',
            },
        }], 'Highlight cells')).toBe(true);

        expect(pending.snapshot().appendedRows[0].highlights).toEqual({ 0: 'yellow' });
        expect(history.snapshot().undoStack).toHaveLength(1);
        expect(history.snapshot().undoStack[0].action.changes.map((change) => change.kind))
            .toEqual(['highlight', 'rowAppend']);
    });

    it('offers paste only while cells are editable and never offers the fill handle', async () => {
        const history = create_history_store();
        await render_grid(capture_props(history));
        // A vetting callback even without appends: the per-cell refusals
        // cannot tell a paste that a destination row is not loaded yet, so the
        // whole rectangle is vetted first (see `loaded_paste_rows`).
        expect(grid_mock.props!.onPaste).toBeTypeOf('function');
        expect(grid_mock.props!.fillHandle).toBe(false);

        await render_grid(capture_props(history, { editing_session_held: false }));
        expect(grid_mock.props!.onPaste).toBe(false);
        expect(grid_mock.props!.fillHandle).toBe(false);

        await render_grid(capture_props(history, { csv_editable: false }));
        expect(grid_mock.props!.onPaste).toBe(false);
        expect(grid_mock.props!.fillHandle).toBe(false);
    });

    it('records a multi-cell paste as one action, named for the gesture', async () => {
        const history = create_history_store();
        await render_grid(capture_props(history));

        await act(async () => {
            cells_edited([
                { location: [0, 0], value: 'x' },
                { location: [0, 1], value: 'y' },
            ], 'paste');
        });

        const stack = history.snapshot().undoStack;
        expect(stack).toHaveLength(1);
        expect(stack[0].action.label).toBe('Paste');
        expect(stack[0].action.changes).toHaveLength(2);
    });

    it('records formula-conflict removal in the same undoable source edit', async () => {
        const history = create_history_store();
        const pending = create_pending_row_store({ session_id: 'session-1' });
        const conflict = {
            reason: 'ambiguousPendingFormula' as const,
            pendingRowIds: [],
            tailRemovalIds: [],
            formulaCells: [{
                rowIdentity: { kind: 'source' as const, sourceRow: 0 },
                sourceColumn: 0,
            }],
        };
        expect(pending.install({ session_id: 'session-1' }, {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [conflict],
        })).toBe(true);
        await render_grid(capture_props(history, { pending_row_store: pending }));

        await act(async () => {
            cells_edited([{ location: [0, 0], value: 'resolved formula' }], 'edit');
        });

        expect(pending.snapshot().conflicts).toEqual([]);
        const action = history.snapshot().undoStack[0].action;
        expect(action.changes.map((change) => change.kind)).toEqual(['cell', 'pendingRows']);
        const structural = action.changes[1];
        if (structural.kind !== 'pendingRows') throw new Error('Expected structural history');
        expect(structural.delta.before.conflicts).toEqual([conflict]);
        expect(structural.delta.after.conflicts).toEqual([]);
    });

    it('names a gesture from what the user did, not from what the cells became', async () => {
        const history = create_history_store();
        await render_grid(capture_props(history));

        await act(async () => {
            cells_edited([
                { location: [0, 0], value: '' },
                { location: [0, 1], value: '' },
            ], 'delete');
        });
        await act(async () => { cells_edited([{ location: [0, 2], value: '' }], 'delete'); });
        await act(async () => { cells_edited([{ location: [1, 0], value: 'z' }], 'fill'); });

        expect(history.snapshot().undoStack.map((entry) => entry.action.label))
            .toEqual(['Clear cells', 'Clear cell', 'Fill']);
    });

    it('claims the batch, so Glide does not replay it per cell', async () => {
        const history = create_history_store();
        await render_grid(capture_props(history));
        let claimed: boolean | undefined;
        await act(async () => {
            claimed = cells_edited([{ location: [0, 0], value: 'x' }], 'edit');
        });
        expect(claimed).toBe(true);
    });

    it('records the full worksheet identity, not just the index', async () => {
        const history = create_history_store();
        await render_grid(capture_props(history, { sheet_index: 2 }));

        await act(async () => { cells_edited([{ location: [0, 0], value: 'x' }], 'edit'); });

        const change = history.snapshot().undoStack[0].action.changes[0];
        if (change.kind !== 'cell') throw new Error('expected a cell change');
        // A bare index cannot survive a sheet reorder between the edit and the
        // undo, which is a real possibility for a workbook-wide history.
        expect(change.delta.worksheet).toEqual({
            sheetIndex: 2, sheetName: 'Sheet1', worksheetId: 'rId1',
        });
    });

    it('records nothing once the close barrier is raised', async () => {
        const history = create_history_store();
        const editing_ref = React.createRef<EditingHandle | null>();
        await render_grid(capture_props(history, { editing_ref }));
        await act(async () => editing_ref.current!.stop_edit_admission());

        await act(async () => { cells_edited([{ location: [0, 0], value: 'x' }], 'edit'); });

        expect(history.snapshot().undoStack).toEqual([]);
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(false);
    });

    it('records only the cells whose rows resolve', async () => {
        const history = create_history_store();
        // Display row 1's source identity is unresolved (its page has not landed).
        grid_mock.source_row_for_display = (display_row: number) => (
            display_row === 1 ? undefined : display_row
        );
        await render_grid(capture_props(history));

        await act(async () => {
            cells_edited([
                { location: [0, 0], value: 'x' },
                { location: [0, 1], value: 'y' },
            ], 'paste');
        });

        const stack = history.snapshot().undoStack;
        expect(stack[0].action.changes).toHaveLength(1);
    });
});

describe('the cursor and flash an undo leaves behind', () => {
    /** The whole visible viewport, so damage is not clipped away to nothing. */
    async function report_visible(range: { x: number; y: number; width: number; height: number }) {
        const on_visible_region_changed = grid_mock.props!.onVisibleRegionChanged as
            (r: { x: number; y: number; width: number; height: number }) => void;
        await act(async () => on_visible_region_changed(range));
    }

    function cell_background(cell: [number, number]): string | undefined {
        const get_cell_content = grid_mock.props!.getCellContent as
            (item: [number, number]) => { themeOverride?: { bgCell?: string } };
        return get_cell_content(cell).themeOverride?.bgCell;
    }

    function focus_props(overrides: Partial<GridShellProps> = {}): GridShellProps {
        return props({
            row_count: 40,
            // Identity projection, so the source-column interval a request carries
            // reads directly as display columns and the assertions stay about rows.
            column_projection: {
                visible_to_source: [0, 1, 2],
                source_to_visible: [0, 1, 2],
                hidden_count: 0,
            },
            mapping_generation: 3,
            ...overrides,
        });
    }

    const request = {
        sequence: 1,
        // The grid does not read this — it is App that turns it into wording — but
        // the request type carries it, so the fixture does too.
        direction: 'undo' as const,
        sheetIndex: 0,
        displayRowStart: 4,
        displayRowEnd: 5,
        sourceColumnStart: 1,
        sourceColumnEnd: 2,
        mappingGeneration: 3,
    };

    it('selects the replayed region, scrolls to it, and tints it', async () => {
        vi.useFakeTimers();
        try {
            const on_applied = vi.fn();
            const GridShell = await render_grid(focus_props());
            await report_visible({ x: 0, y: 0, width: 3, height: 20 });
            grid_mock.update_cells.mockClear();

            await act(async () => {
                root!.render(React.createElement(GridShell, focus_props({
                    history_focus: request,
                    on_history_focus_applied: on_applied,
                })));
            });

            const selection = grid_mock.props!.gridSelection as {
                current?: { cell: [number, number]; range: { x: number; y: number; width: number; height: number } };
            };
            expect(selection.current?.cell).toEqual([1, 4]);
            expect(selection.current?.range).toEqual({ x: 1, y: 4, width: 2, height: 2 });
            expect(grid_mock.scroll_to).toHaveBeenCalledWith(
                1,
                4,
                'both',
                0,
                0,
                { hAlign: 'start-if-oversized' },
            );
            expect(on_applied).toHaveBeenCalledWith(1, expect.objectContaining({ kind: 'applied' }));

            // Every cell of the region, and only those: the flash outranks whatever
            // persistent tint the cells carry, and a cell outside it is untouched.
            expect(cell_background([1, 4])).toBe(history_flash_rgba(false));
            expect(cell_background([2, 5])).toBe(history_flash_rgba(false));
            expect(cell_background([0, 4])).toBeUndefined();
            expect(cell_background([1, 6])).toBeUndefined();
            expect(grid_mock.update_cells.mock.calls.at(-1)![0]).toEqual([
                { cell: [1, 4] }, { cell: [1, 5] }, { cell: [2, 4] }, { cell: [2, 5] },
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('stops tinting at the deadline, without waiting for one in the test', async () => {
        // The timer is the production mechanism; the assertion advances a fake
        // clock. A real delay here would be a CI flake already written.
        vi.useFakeTimers();
        try {
            const GridShell = await render_grid(focus_props());
            await report_visible({ x: 0, y: 0, width: 3, height: 20 });
            await act(async () => {
                root!.render(React.createElement(GridShell, focus_props({
                    history_focus: request,
                })));
            });
            expect(cell_background([1, 4])).toBe(history_flash_rgba(false));

            await act(async () => { vi.advanceTimersByTime(HISTORY_FLASH_DURATION_MS - 1); });
            expect(cell_background([1, 4])).toBe(history_flash_rgba(false));

            grid_mock.update_cells.mockClear();
            await act(async () => { vi.advanceTimersByTime(1); });
            expect(cell_background([1, 4])).toBeUndefined();
            // The same cells damaged again, so the persistent tint underneath comes
            // back rather than waiting for an unrelated repaint.
            expect(grid_mock.update_cells.mock.calls.at(-1)![0]).toEqual([
                { cell: [1, 4] }, { cell: [1, 5] }, { cell: [2, 4] }, { cell: [2, 5] },
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('applies one request once, however often it rerenders', async () => {
        vi.useFakeTimers();
        try {
            const on_applied = vi.fn();
            const GridShell = await render_grid(focus_props());
            await report_visible({ x: 0, y: 0, width: 3, height: 20 });
            const with_focus = () => React.createElement(GridShell, focus_props({
                history_focus: request,
                on_history_focus_applied: on_applied,
            }));
            await act(async () => { root!.render(with_focus()); });
            grid_mock.scroll_to.mockClear();
            await act(async () => { root!.render(with_focus()); });

            expect(on_applied).toHaveBeenCalledTimes(1);
            expect(grid_mock.scroll_to).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('lets a newer replay supersede an older flash, including its deadline', async () => {
        vi.useFakeTimers();
        try {
            const GridShell = await render_grid(focus_props());
            await report_visible({ x: 0, y: 0, width: 3, height: 20 });
            await act(async () => {
                root!.render(React.createElement(GridShell, focus_props({
                    history_focus: request,
                })));
            });
            await act(async () => { vi.advanceTimersByTime(HISTORY_FLASH_DURATION_MS - 50); });
            await act(async () => {
                root!.render(React.createElement(GridShell, focus_props({
                    history_focus: {
                        ...request,
                        sequence: 2,
                        displayRowStart: 9,
                        displayRowEnd: 9,
                    },
                })));
            });

            // The first flash's timer is about to fire. It must not clear the
            // second flash, which has only just begun.
            await act(async () => { vi.advanceTimersByTime(50); });
            expect(cell_background([1, 9])).toBe(history_flash_rgba(false));
            expect(cell_background([1, 4])).toBeUndefined();

            await act(async () => { vi.advanceTimersByTime(HISTORY_FLASH_DURATION_MS); });
            expect(cell_background([1, 9])).toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });

    it('outranks the persistent tint a flashed cell already carries', async () => {
        // The common case, not an edge one: undoing a cell edit leaves the cell
        // dirty or highlighted, and a flash that lost to those tints would never
        // be visible on the region it exists to point at.
        vi.useFakeTimers();
        try {
            const GridShell = await render_grid(focus_props());
            await report_visible({ x: 0, y: 0, width: 3, height: 20 });
            const highlighted = focus_props({
                cell_highlights: { schema: 'accepted', cells: { '4:1': 'yellow' } },
            });
            await act(async () => { root!.render(React.createElement(GridShell, highlighted)); });
            const persistent = cell_background([1, 4]);
            expect(persistent).toBe(highlight_rgba('yellow', false));

            await act(async () => {
                root!.render(React.createElement(GridShell, focus_props({
                    cell_highlights: { schema: 'accepted', cells: { '4:1': 'yellow' } },
                    history_focus: request,
                })));
            });
            expect(cell_background([1, 4])).toBe(history_flash_rgba(false));

            // And the highlight is not lost — it is underneath, and comes back.
            await act(async () => { vi.advanceTimersByTime(HISTORY_FLASH_DURATION_MS); });
            expect(cell_background([1, 4])).toBe(persistent);
        } finally {
            vi.useRealTimers();
        }
    });

    it('moves nothing when every affected column is hidden', async () => {
        const on_applied = vi.fn();
        const GridShell = await render_grid(focus_props());
        await report_visible({ x: 0, y: 0, width: 3, height: 20 });
        grid_mock.scroll_to.mockClear();

        await act(async () => {
            root!.render(React.createElement(GridShell, focus_props({
                // Only source column 0 is visible; the request names 1-2.
                column_projection: {
                    visible_to_source: [0],
                    source_to_visible: [0, undefined, undefined],
                    hidden_count: 2,
                },
                history_focus: request,
                on_history_focus_applied: on_applied,
            })));
        });

        expect(on_applied).toHaveBeenCalledWith(1, { kind: 'columns-hidden' });
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();
        expect(cell_background([0, 4])).toBeUndefined();
    });

    it('declines a focus resolved against a mapping that has since moved', async () => {
        const on_applied = vi.fn();
        const GridShell = await render_grid(focus_props());
        await report_visible({ x: 0, y: 0, width: 3, height: 20 });
        grid_mock.scroll_to.mockClear();

        await act(async () => {
            root!.render(React.createElement(GridShell, focus_props({
                mapping_generation: 4,
                history_focus: request,
                on_history_focus_applied: on_applied,
            })));
        });

        expect(on_applied).toHaveBeenCalledWith(1, { kind: 'stale-mapping' });
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();
    });

    it('cancels a pending flash timer when the grid goes away', async () => {
        // A cross-sheet undo unmounts this grid while its flash is still running.
        // A timer left armed would fire against a disposed grid.
        vi.useFakeTimers();
        try {
            await render_grid(focus_props());
            await report_visible({ x: 0, y: 0, width: 3, height: 20 });
            const GridShell = await render_grid(focus_props({ history_focus: request }));
            void GridShell;
            grid_mock.update_cells.mockClear();

            const armed = vi.getTimerCount();
            expect(armed).toBeGreaterThan(0);

            await act(async () => { root!.unmount(); });
            root = null;

            // Asserted on the timer, not on a repaint: `grid_ref.current` is null
            // after unmount, so a leaked timer firing would be silent here — and
            // still a leak. Cancelling it is what the cleanup is for.
            expect(vi.getTimerCount()).toBeLessThan(armed);
        } finally {
            vi.useRealTimers();
        }
    });

    it('leaves a request for another sheet unanswered, mid-switch', async () => {
        // App switches sheets first and this grid unmounts; answering here would
        // clear the request before the grid that can honour it ever mounts.
        const on_applied = vi.fn();
        const GridShell = await render_grid(focus_props());
        await report_visible({ x: 0, y: 0, width: 3, height: 20 });

        await act(async () => {
            root!.render(React.createElement(GridShell, focus_props({
                history_focus: { ...request, sheetIndex: 1 },
                on_history_focus_applied: on_applied,
            })));
        });

        expect(on_applied).not.toHaveBeenCalled();
    });
});

/** Answers Find as the host does, over the rows the mocked loader holds. */
function answer_find_requests(row_count: number) {
    const host = { file_changed: false };
    const source: DataSource = {
        meta: () => ({
            hasFormatting: false,
            sheets: [{
                ...props().sheet_meta,
                rowCount: row_count,
                sourceRowCount: Math.max(row_count, 1_000),
                pagedByMeasuredText: true,
            }],
        }),
        file_changed: () => host.file_changed,
        row_unreadable: (_sheet, row) => grid_mock.withheld_rows.has(row),
        source_row_indices: (_sheet, rows) => Uint32Array.from(rows, (row) => mock_get_source_row(row) ?? row),
        read_rows: (_sheet, start, count) => ({
            startRow: start,
            rows: Array.from({ length: Math.min(count, row_count - start) }, (_, i) => grid_mock.get_row(start + i) ?? []),
        }),
        close: () => {},
    };
    const core = new ViewerPanelCore({
        webview: {
            postMessage: (data) => {
                window.dispatchEvent(new MessageEvent('message', { data }));
                return true;
            },
        },
    }, source);
    grid_mock.post_message.mockImplementation((message: WebviewMessage) => {
        if (message.type === 'requestFindCells' || message.type === 'cancelFindCells') {
            void core.handle_message(message);
        }
    });
    return host;
}

describe('GridShell find', () => {
    type Handle = import('../webview/grid-shell').GridActionsHandle;

    function cell(raw: string, formatted = raw) {
        return { raw, formatted, bold: false, italic: false };
    }

    /** Three source columns (B hidden), one row per entry. */
    function rows_of(rows: [string, string, string][]) {
        grid_mock.get_row.mockImplementation(((row?: number) => {
            const values = rows[row ?? -1];
            return values?.map((value) => cell(value));
        }) as any);
    }

    let find_host: ReturnType<typeof answer_find_requests> | undefined;
    let rerender_find: ((next: Partial<GridShellProps>) => void) | undefined;

    /** Keep the host from hearing Find's requests until released. */
    function hold_host() {
        const answer = grid_mock.post_message.getMockImplementation()!;
        const held: unknown[] = [];
        grid_mock.post_message.mockImplementation((message: unknown) => { held.push(message); });
        return {
            release() {
                grid_mock.post_message.mockImplementation(answer);
                for (const message of held) answer(message);
            },
        };
    }

    async function render_find(overrides: Partial<GridShellProps>, row_count: number) {
        const grid_actions_ref = React.createRef<Handle | null>() as
            React.MutableRefObject<Handle | null>;
        const all = (next: Partial<GridShellProps> = {}) => props({
            row_count,
            sheet_meta: { ...props().sheet_meta, rowCount: row_count, sourceRowCount: row_count },
            grid_actions_ref,
            ...overrides,
            ...next,
        });
        const GridShell = await render_grid(all());
        rerender_find = (next) => root!.render(React.createElement(GridShell, all(next)));
        find_host = answer_find_requests(row_count);
        return grid_actions_ref;
    }

    async function find(
        ref: React.MutableRefObject<Handle | null>,
        query: string,
        direction: 1 | -1 = 1,
        inclusive = true,
    ) {
        let result: Awaited<ReturnType<Handle['find']>> | undefined;
        await act(async () => {
            result = await ref.current!.find(query, direction, inclusive);
        });
        return result!;
    }

    /** The messages of one type the grid has sent. */
    function posted(type: string) {
        return grid_mock.post_message.mock.calls.map(([message]) => message as { type: string })
            .filter((message) => message.type === type);
    }

    function selected_cell() {
        return (grid_mock.props!.gridSelection as { current?: { cell: [number, number] } })
            .current?.cell;
    }

    it('says some rows were too large to search when a pass over a withheld row finds nothing', async () => {
        rows_of([['alpha', 'x', 'beta'], ['', '', ''], ['gamma', 'y', 'delta']]);
        const ref = await render_find({}, 3);
        expect(await find(ref, 'needle')).toEqual({ kind: 'none' });
        // Row 1 is the blank stand-in for a row too heavy to post.
        grid_mock.withheld_rows = new Set([1]);
        expect(await find(ref, 'needle')).toEqual({ kind: 'none', skipped: true });
        // A match is still a match.
        expect(await find(ref, 'gamma')).toMatchObject({ kind: 'match', position: { row: 2, column: 0 } });
    });

    it('selects the first visible cell containing the text and skips hidden columns', async () => {
        rows_of([
            ['alpha', 'needle', 'beta'],
            ['gamma', 'delta', 'Needle here'],
            ['needle again', 'x', 'y'],
        ]);
        const ref = await render_find({}, 3);

        expect(await find(ref, 'NEEDLE')).toEqual({
            kind: 'match',
            position: { row: 1, column: 1 },
        });
        expect(selected_cell()).toEqual([1, 1]);
        // A changed selection is scrolled into view by the grid itself; only an
        // unchanged one (the match is already the active cell) scrolls here.
        expect(grid_mock.scroll_to).not.toHaveBeenCalled();
        expect(await find(ref, 'needle')).toMatchObject({ position: { row: 1, column: 1 } });
        expect(grid_mock.scroll_to).toHaveBeenLastCalledWith(1, 1);
        // The page the rows sit on was pinned, loaded, and released.
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalledWith(0, 2, 'abandon');
        expect(grid_mock.unpin_rows).toHaveBeenCalled();
        expect(grid_mock.trim_rows).toHaveBeenCalled();

        // Enter moves past the active cell; the walk wraps.
        expect(await find(ref, 'needle', 1, false)).toMatchObject({
            position: { row: 2, column: 0 },
        });
        expect(await find(ref, 'needle', 1, false)).toMatchObject({
            position: { row: 1, column: 1 },
        });
        expect(await find(ref, 'needle', -1, false)).toMatchObject({
            position: { row: 2, column: 0 },
        });
        expect(await find(ref, 'delta')).toEqual({ kind: 'none' });
    });

    it('matches the formatted text with Formatting on and the raw value with it off', async () => {
        grid_mock.get_row.mockImplementation((() => [
            cell('1234.5', '$1,234.50'),
            cell('b'),
            cell('c'),
        ]) as any);
        const formatted = await render_find({ show_formatting: true }, 1);
        expect(await find(formatted, '$1,234')).toMatchObject({ kind: 'match' });
        expect(await find(formatted, '1234.5')).toEqual({ kind: 'none' });

        act(() => root?.unmount());
        root = null;
        const raw = await render_find({ show_formatting: false }, 1);
        expect(await find(raw, '1234.5')).toMatchObject({ kind: 'match' });
        expect(await find(raw, '$1,234')).toEqual({ kind: 'none' });
    });

    it('finds a pending edit by its new text, not its stored value', async () => {
        rows_of([
            ['stored-old', 'b', 'c'],
            ['other', 'b', 'c'],
        ]);
        const cells = create_edit_session_store({ session_id: 'session' }, {
            '0:0': { value: 'typed-new', base: 'stored-old' },
        });
        const ref = await render_find({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            edit_session: cells,
        }, 2);
        expect(await find(ref, 'typed-new')).toEqual({
            kind: 'match',
            position: { row: 0, column: 0 },
        });
        expect(await find(ref, 'stored-old')).toEqual({ kind: 'none' });
    });

    it('finds text in a Pending Row after the source rows', async () => {
        rows_of([['a', 'b', 'c']]);
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-row-1'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        pending.set_cell('session', 'pending-row-1', 2, { value: 'appended needle' });
        const ref = await render_find({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }, 1);
        expect(await find(ref, 'needle')).toEqual({
            kind: 'match',
            position: { row: 1, column: 1 },
        });
        // The host lets the window look at its own rows on the way.
        expect(posted('requestFindCells')).toEqual([expect.objectContaining({ inParts: true })]);
    });

    it('stops without selecting when the rows cannot be loaded', async () => {
        rows_of([['needle', 'b', 'c']]);
        grid_mock.ensure_rows_loaded.mockImplementation(async () => false);
        const ref = await render_find({}, 1);
        expect(await find(ref, 'needle')).toEqual({ kind: 'stopped' });
        expect(selected_cell()).toBeUndefined();
        expect(grid_mock.unpin_rows).toHaveBeenCalled();
    });

    it('goes on past a match whose row the grid turns out to show empty', async () => {
        rows_of([['needle', 'b', 'c'], ['a', 'b', 'c'], ['needle', 'b', 'c']]);
        // Its page of the grid cannot be read, though the host read the row alone.
        grid_mock.ensure_rows_loaded.mockImplementation(async () => {
            grid_mock.withheld_rows = new Set([0]);
            return true;
        });
        const ref = await render_find({ sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3, readsFileOnDemand: true } }, 3);
        expect(await find(ref, 'needle')).toMatchObject({ kind: 'match', position: { row: 2, column: 0 } });
        expect(selected_cell()).toEqual([0, 2]);
        grid_mock.withheld_rows = new Set();
        rows_of([['needle', 'b', 'c'], ['a', 'b', 'c'], ['a', 'b', 'c']]);
        expect(await find(ref, 'needle')).toEqual({ kind: 'none', skipped: true });
    });

    it('loads no row but the match\'s, however far it is', async () => {
        grid_mock.get_row.mockImplementation(((row?: number) => [
            cell(row === 4_950 ? 'needle' : 'alpha'), cell('hidden'), cell('beta'),
        ]) as never);
        const ref = await render_find({}, 5_000);
        grid_mock.ensure_rows_loaded.mockClear();
        expect(await find(ref, 'zzz')).toEqual({ kind: 'none' });
        expect(grid_mock.ensure_rows_loaded).not.toHaveBeenCalled();
        expect(await find(ref, 'needle')).toMatchObject({ position: { row: 4_950, column: 0 } });
        expect(grid_mock.ensure_rows_loaded.mock.calls).toEqual([[4_900, 4_999, 'abandon']]);
    });

    it('names every cell a recalculation can repaint, and finds the text it paints', async () => {
        rows_of([['1', 'x', '10'], ['2', 'y', '20'], ['3', 'z', '30'], ['4', 'w', '40']]);
        const get_row = grid_mock.get_row.getMockImplementation()!;
        grid_mock.get_row.mockImplementation(((row?: number) => {
            const cells = get_row(row) as { formula?: string }[];
            return cells?.map((each, column) => column === 2 ? { ...each, formula: '=A1*10' } : each);
        }) as never);
        const affected = new Set(['0:2', '1:2']);
        const impact = {
            size: 2,
            has: (row: number, column: number) => affected.has(`${row}:${column}`) || (row === 3 && column === 0),
            *keys() { yield* affected; },
            *cells() { yield { row: 0, column: 2 }; yield { row: 1, column: 2 }; },
            follower: (row: number, column: number) => row === 3 && column === 0,
            outputs: [{ firstRow: 3, firstColumn: 0, lastRow: 3, lastColumn: 0 }],
        };
        const ref = await render_find({
            edit_syntax: 'markdown',
            pending_formula_impact: impact,
            formula_results: new Map([['0:2', '77']]),
            source_formula_results: new Map([['2:2', '88']]),
        }, 4);
        expect(await find(ref, '77')).toMatchObject({ position: { row: 0, column: 1 } });
        expect(await find(ref, '10 →')).toMatchObject({ position: { row: 0, column: 1 } });
        // Affected, with no result yet: it paints `20 → ??`.
        expect(await find(ref, '20 → ??')).toMatchObject({ position: { row: 1, column: 1 } });
        expect(await find(ref, '88')).toMatchObject({ position: { row: 2, column: 1 } });
        // An array output with no value of its own paints `??`, not what the file holds.
        expect(await find(ref, '4', -1)).toMatchObject({ position: { row: 3, column: 1 } });
        expect(await find(ref, '4', -1, false)).toMatchObject({ position: { row: 3, column: 1 } });
    });

    it('finds a just-saved cell by the text it shows until the file is read back', async () => {
        rows_of([['stored-old', 'b', 'c'], ['other', 'b', 'c']]);
        grid_mock.saved_cells = new Map([[0, new Map([[0, (original) => ({ ...original!, raw: 'saved-new', formatted: 'saved-new' })]])]]);
        const ref = await render_find({}, 2);
        expect(await find(ref, 'saved-new')).toMatchObject({ kind: 'match', position: { row: 0, column: 0 } });
        expect(await find(ref, 'stored-old')).toEqual({ kind: 'none' });
    });

    it('a Pending Row edit during a scan stops it rather than reporting stale text', async () => {
        rows_of([['a', 'b', 'c']]);
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-row-1'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        const ref = await render_find({
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            pending_row_store: pending,
        }, 1);
        const host = hold_host();
        let scan: Promise<unknown> | undefined;
        act(() => {
            scan = ref.current!.find('zzz', 1, true);
        });
        await vi.waitFor(() => expect(posted('requestFindCells')).toHaveLength(1));
        await act(async () => {
            pending.set_cell('session', 'pending-row-1', 0, { value: 'zzz' });
        });
        await act(async () => {
            host.release();
            expect(await scan).toEqual({ kind: 'stopped' });
        });
        expect(selected_cell()).toBeUndefined();
    });

    it.each([
        ['closing the bar', (ref: { current: Handle | null }) => act(() => ref.current!.cancel_find())],
        ['a sort, filter or hide', (_ref: unknown, rerender: (next: Partial<GridShellProps>) => void) =>
            rerender({ view_request_in_flight: true })],
        ['a reload', (_ref: unknown, rerender: (next: Partial<GridShellProps>) => void) =>
            rerender({ generation: 2 })],
    ])('%s stops the search on the host at once, and its late answer changes nothing', async (_name, stop) => {
        rows_of([['needle', 'b', 'c']]);
        const ref = await render_find({}, 1);
        const host = hold_host();
        let scan: Promise<unknown> | undefined;
        act(() => { scan = ref.current!.find('needle', 1, true); });
        await vi.waitFor(() => expect(posted('requestFindCells')).toHaveLength(1));
        const [{ requestId }] = posted('requestFindCells') as unknown as [{ requestId: string }];
        await act(async () => { stop(ref, rerender_find!); });
        // Not answered yet: the search ended without waiting for the host.
        expect(await scan).toEqual({ kind: 'stopped' });
        expect(posted('cancelFindCells')).toEqual([{ type: 'cancelFindCells', requestId }]);
        await act(async () => { host.release(); });
        expect(selected_cell()).toBeUndefined();
        expect(grid_mock.ensure_rows_loaded).not.toHaveBeenCalled();
    });

    it('stops, and says once why, when the file changed on disk during the search', async () => {
        rows_of([['needle', 'b', 'c']]);
        const ref = await render_find({}, 1);
        find_host!.file_changed = true;
        expect(await find(ref, 'needle')).toEqual({ kind: 'stopped' });
        expect(selected_cell()).toBeUndefined();
        expect(posted('showWarning')).toEqual([{
            type: 'showWarning',
            message: expect.stringMatching(/^The file changed on disk/u),
        }]);
    });

    it('says once why a search stopped when the file changed on disk', async () => {
        rows_of([['alpha', 'x', 'beta']]);
        grid_mock.ensure_rows_loaded.mockImplementation(async () => {
            grid_mock.rows_unavailable = true;
            return false;
        });
        const ref = await render_find({}, 1);
        expect(await find(ref, 'alpha')).toEqual({ kind: 'stopped' });
        expect(grid_mock.post_message.mock.calls.filter(([message]) =>
            (message as { type?: string }).type === 'showWarning')).toEqual([[{
            type: 'showWarning',
            message: expect.stringMatching(/^The file changed on disk/u),
        }]]);
    });

    it('says nothing about a changed file for a search cancelled while it loaded', async () => {
        rows_of([['alpha', 'x', 'beta']]);
        let finish_load!: (loaded: boolean) => void;
        grid_mock.ensure_rows_loaded.mockImplementationOnce(() => new Promise((resolve) => {
            finish_load = resolve;
        }));
        const ref = await render_find({}, 1);
        let scan: Promise<unknown> | undefined;
        act(() => {
            scan = ref.current!.find('alpha', 1, true);
        });
        await vi.waitFor(() => expect(finish_load).toBeTypeOf('function'));
        act(() => ref.current!.cancel_find());
        await act(async () => {
            grid_mock.rows_unavailable = true;
            finish_load(false);
            await scan;
        });
        expect(grid_mock.post_message.mock.calls.filter(([message]) =>
            (message as { type?: string }).type === 'showWarning')).toEqual([]);
    });

    it('a superseded or cancelled search never moves the selection', async () => {
        rows_of([['needle', 'b', 'c']]);
        let finish_load!: (loaded: boolean) => void;
        grid_mock.ensure_rows_loaded.mockImplementationOnce(() => new Promise((resolve) => {
            finish_load = resolve;
        }));
        const ref = await render_find({}, 1);
        let first: Promise<unknown> | undefined;
        act(() => {
            first = ref.current!.find('needle', 1, true);
        });
        await vi.waitFor(() => expect(finish_load).toBeTypeOf('function'));
        act(() => ref.current!.cancel_find());
        await act(async () => {
            finish_load(true);
            expect(await first).toEqual({ kind: 'stopped' });
        });
        expect(selected_cell()).toBeUndefined();
    });
});

describe('row Delete and Restore in the row-gutter menu', () => {
    const basis = {
        kind: 'delimited' as const,
        byteLength: 10,
        digest: 'digest',
        sourceRowCount: 4,
        sourceColumnCount: 3,
    };
    const supported = {
        rows: { supported: true as const },
        columns: { supported: true as const },
        basis,
    };
    const structure_props = (overrides: Partial<GridShellProps> = {}) => props({
        sheet_meta: { ...props().sheet_meta, rowCount: 4, sourceRowCount: 4 },
        row_count: 4,
        editing_session_held: true,
        csv_editable: true,
        edit_session_id: 'session',
        transform_sections: true,
        ...overrides,
    });
    const open_row_menu = async (row: number) => {
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, row], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 24 * (row + 1), width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
    };
    const menu_item = find_menu_item;

    it('offers no structure items while structural editing is off', async () => {
        await render_grid(structure_props());
        await open_row_menu(1);
        expect(menu_button_labels()).not.toContain('Delete row');
        expect(menu_button_labels()).toContain('Copy row');
    });

    it('shows Delete disabled with the host reason on a worksheet it cannot restructure', async () => {
        const unsupported = { supported: false as const, reason: 'Not available yet' };
        await render_grid(structure_props({
            structural_support: { rows: unsupported, columns: unsupported },
        }));
        await open_row_menu(1);
        const item = menu_item('Delete row')!;
        expect(item.getAttribute('aria-disabled')).toBe('true');
        expect(item.getAttribute('aria-description')).toBe('Not available yet');
        expect(item.title).toBe('Not available yet');
    });

    it('shows the structure items disabled while another change holds structural admission', async () => {
        // An undo replay, a highlight or append round trip, or a full structural
        // backlog closes admission without making the cells read-only. The
        // gestures refuse then, so the menu must say so instead of offering a
        // click that does nothing.
        const pending = create_pending_row_store({ session_id: 'session' });
        let admitted = false;
        await render_grid(structure_props({
            structural_support: supported,
            pending_row_store: pending,
            gestures_admitted: () => admitted,
        }));
        await open_row_menu(1);
        for (const label of ['Insert row above', 'Insert row below', 'Delete row', 'Move rows up', 'Move rows down']) {
            const item = menu_item(label)!;
            expect(item.getAttribute('aria-disabled'), label).toBe('true');
            expect(item.getAttribute('aria-description'), label).toBe(STRUCTURE_BUSY_MESSAGE);
        }
        await act(async () => menu_item('Delete row')!.click());
        expect(pending.snapshot().rowLayout).toBeUndefined();

        admitted = true;
        await open_row_menu(1);
        expect(menu_item('Delete row')!.getAttribute('aria-disabled')).not.toBe('true');
    });

    it.each([
        ['row', 'canMoveRows', 'mouseup'],
        ['column', 'canMoveColumns', 'mouseup'],
        ['row', 'canMoveRows', 'blur'],
    ] as const)('keeps the session a %s drag acquired until the drag ends (%s, %s)', async (_kind, prop, ending) => {
        const editing_ref = React.createRef<EditingHandle | null>();
        const on_edit_session_idle = vi.fn();
        await render_grid(structure_props({
            structural_support: supported,
            editing_session_held: false,
            edit_session_id: undefined,
            editing_ref,
            // Answered at once, so only the drag itself is left holding on.
            on_request_edit_session: vi.fn(async () => false),
            on_edit_session_idle,
        }));

        const can_move = grid_mock.props![prop] as (block: { start: number; end: number }) => boolean;
        expect(can_move({ start: 1, end: 1 })).toBe(true);
        await act(async () => { await Promise.resolve(); });
        // The host has answered and nothing is unsaved, but the drop is still to come.
        expect(editing_ref.current!.session_busy()).toBe(true);

        window.dispatchEvent(new Event(ending));
        await vi.waitFor(() => expect(editing_ref.current!.session_busy()).toBe(false));
        expect(on_edit_session_idle).toHaveBeenCalled();
    });

    /** A session request the test answers, and a rerender as App's grant causes. */
    const quiet_session = async (overrides: Partial<GridShellProps> = {}) => {
        let settle!: (granted: boolean) => void;
        const request = vi.fn((_quiet?: boolean) => new Promise<boolean>((resolve) => { settle = resolve; }));
        const editing_ref = React.createRef<EditingHandle | null>();
        const on_edit_session_idle = vi.fn();
        const initial = structure_props({
            structural_support: supported,
            editing_session_held: false,
            edit_session_id: undefined,
            editing_ref,
            on_request_edit_session: request,
            on_edit_session_idle,
            ...overrides,
        });
        const GridShell = await render_grid(initial);
        const grant = async () => {
            await act(async () => settle(true));
            await act(async () => {
                root!.render(React.createElement(GridShell, {
                    ...initial,
                    editing_session_held: true,
                    edit_session_id: 'session',
                    on_request_edit_session: undefined,
                }));
            });
            await act(async () => { await Promise.resolve(); });
        };
        return { request, editing_ref, on_edit_session_idle, grant };
    };

    it.each([
        ['row', 'canMoveRows'],
        ['column', 'canMoveColumns'],
    ] as const)('lets go of the session a %s press acquired when the button came up before the grant', async (_kind, prop) => {
        const { request, editing_ref, on_edit_session_idle, grant } = await quiet_session();

        const can_move = grid_mock.props![prop] as (block: { start: number; end: number }) => boolean;
        expect(can_move({ start: 1, end: 1 })).toBe(true);
        expect(request).toHaveBeenCalledWith(true);
        // A click: the button is up before the host answers.
        on_edit_session_idle.mockClear();
        window.dispatchEvent(new Event('mouseup'));
        await vi.waitFor(() => expect(on_edit_session_idle).toHaveBeenCalled());
        // App asked too early: the request was still in flight.
        expect(editing_ref.current!.session_busy()).toBe(true);
        on_edit_session_idle.mockClear();

        await grant();
        expect(editing_ref.current!.session_busy()).toBe(false);
        expect(on_edit_session_idle).toHaveBeenCalled();
    });

    it('lets go of the session a menu acquired when it closed before the grant', async () => {
        const { request, editing_ref, on_edit_session_idle, grant } = await quiet_session();

        await open_row_menu(1);
        expect(request).toHaveBeenCalledWith(true);
        on_edit_session_idle.mockClear();
        await act(async () => {
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(menu_button_labels()).toEqual([]);
        await vi.waitFor(() => expect(on_edit_session_idle).toHaveBeenCalled());
        expect(editing_ref.current!.session_busy()).toBe(true);
        on_edit_session_idle.mockClear();

        await grant();
        expect(editing_ref.current!.session_busy()).toBe(false);
        expect(on_edit_session_idle).toHaveBeenCalled();
    });

    it('deletes a row with its cell edits as one action, shows it removed, and restores it', async () => {
        const cells = create_edit_session_store({ session_id: 'session' }, {
            '1:0': { value: 'edited', base: 'source-a' },
            '2:0': { value: 'kept', base: 'source-a' },
        });
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        await render_grid(structure_props({
            structural_support: supported,
            edit_session: cells,
            pending_row_store: pending,
            history_store: history,
        }));
        await open_row_menu(1);
        await act(async () => menu_item('Delete row')!.click());

        expect(pending.snapshot().rowLayout?.removedSourceRows).toEqual([{ start: 1, count: 1 }]);
        expect(pending.snapshot().structuralBasis).toEqual(basis);
        expect([...cells.snapshot().keys()]).toEqual(['2:0']);
        const undo = peek_history(history.snapshot(), 'undo');
        if (undo.kind !== 'available') throw new Error('nothing recorded');
        expect(undo.entry.action.label).toBe('Delete row');
        expect(undo.entry.action.changes.map((change) => change.kind)).toEqual(['rowLayout', 'cell']);

        // The removed row stays in place, read-only, unnumbered, and labeled.
        const get_row_number = (grid_mock.props!.rowMarkers as {
            getRowNumber(row: number): number | undefined;
        }).getRowNumber;
        expect([0, 1, 2, 3].map(get_row_number)).toEqual([1, undefined, 2, 3]);
        const label = grid_mock.props!.getRowAccessibilityLabel as (row: number) => string | undefined;
        expect(label(1)).toBe('Row removed, was row 2');
        expect(label(2)).toBeUndefined();
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => {
            allowOverlay?: boolean;
            readonly?: boolean;
        };
        expect(get_cell_content([0, 1])).toMatchObject({ allowOverlay: false, readonly: true });
        expect(get_cell_content([0, 2]).allowOverlay).toBe(true);
        // Focus moves to the nearest live row once the grid shows the delete.
        await vi.waitFor(() => expect((grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell).toEqual([0, 2]));

        await open_row_menu(1);
        expect(menu_item('Delete row')?.getAttribute('aria-disabled')).toBe('true');
        await act(async () => menu_item('Restore row')!.click());
        expect(pending.snapshot().rowLayout).toBeUndefined();
        const restore = peek_history(history.snapshot(), 'undo');
        if (restore.kind !== 'available') throw new Error('nothing recorded');
        expect(restore.entry.action.label).toBe('Restore row');
    });

    it('focuses the next live row when the deleted selection starts with a removed row', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        await render_grid(structure_props({
            sheet_meta: { ...props().sheet_meta, rowCount: 5, sourceRowCount: 5 },
            row_count: 5,
            structural_support: { ...supported, basis: { ...basis, sourceRowCount: 5 } },
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
        }));
        const caret = () => (grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell;
        await open_row_menu(1);
        await act(async () => menu_item('Delete row')!.click());
        // The first delete moves the caret a frame or more later; let it land,
        // or it lands after the second delete and reads as that delete's move.
        await vi.waitFor(() => expect(caret()).toEqual([0, 2]));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as
            (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([1, 2]),
        }));
        await open_row_menu(2);
        await act(async () => menu_item('Delete 2 rows')!.click());
        expect(pending.snapshot().rowLayout?.removedSourceRows).toEqual([{ start: 1, count: 2 }]);
        // Polling on the already-removed row 1 would land at once, against the
        // projection from before this delete, and put the caret on row 2.
        expect(caret()).not.toEqual([0, 2]);
        await vi.waitFor(() => expect((grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell).toEqual([0, 3]));
    });

    it('keeps a caret after deleting only appended rows', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['pending-a', 'pending-b'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        await render_grid(structure_props({
            structural_support: supported,
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
        }));
        await open_row_menu(4);
        await act(async () => menu_item('Delete row')!.click());
        expect(pending.snapshot().appendedRows.map((row) => row.id)).toEqual(['pending-b']);
        expect(pending.snapshot().rowLayout).toBeUndefined();
        await vi.waitFor(() => expect((grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell).toEqual([0, 4]));
    });

    it('undoes and redoes deleting an appended row above another', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        pending.append_rows('session', ['pending-a', 'pending-b'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        const before = pending.snapshot();
        await render_grid(structure_props({
            structural_support: supported,
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
        }));
        await open_row_menu(4);
        await act(async () => menu_item('Delete row')!.click());
        const deleted = pending.snapshot();
        expect(deleted.appendedRows.map((row) => row.id)).toEqual(['pending-b']);
        const undo = peek_history(history.snapshot(), 'undo');
        if (undo.kind !== 'available') throw new Error('nothing recorded');
        // pending-b only shifts up; no arm re-indexes it.
        expect(undo.entry.action.changes).toHaveLength(1);
        const undone = plan_pending_row_history_replay(undo.entry.action, 'undo', () => deleted);
        if (undone.kind !== 'plan') throw new Error(undone.kind);
        expect(undone.plans.at(-1)!.next).toEqual(before);
        const redone = plan_pending_row_history_replay(undo.entry.action, 'redo', () => before);
        if (redone.kind !== 'plan') throw new Error(redone.kind);
        expect(redone.plans.at(-1)!.next).toEqual(deleted);
    });

    it('deletes an appended row with its Pending Column cells, and Undo brings both back', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        pending.append_rows('session', ['pending-a', 'pending-b'], {
            id: 'plain', format: { kind: 'none' },
        }, 1);
        const before = pending.snapshot();
        pending.stage_replace('session', before, {
            ...before,
            columnLayout: {
                columns: [
                    { kind: 'source', sourceColumn: 0 },
                    { kind: 'pending', pendingColumnId: 'c1' },
                    { kind: 'source', sourceColumn: 1 },
                    { kind: 'source', sourceColumn: 2 },
                ],
                removedSourceColumns: [],
                discardedPendingColumns: [],
            },
            pendingColumns: [{
                id: 'c1',
                header: 'New column',
                cells: { 'p:pending-a': { value: 'composed' }, 'p:pending-b': { value: 'kept' } },
                highlights: { 'p:pending-a': 'yellow' },
                format: { kind: 'none' },
                createdOrder: 1,
            }],
            structuralBasis: basis,
        })!.commit();
        const with_cells = pending.snapshot();
        await render_grid(structure_props({
            structural_support: supported,
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
        }));
        await open_row_menu(4);
        await act(async () => menu_item('Delete row')!.click());
        expect(pending.snapshot().appendedRows.map((row) => row.id)).toEqual(['pending-b']);
        expect(pending.snapshot().pendingColumns?.[0]?.cells).toEqual({ 'p:pending-b': { value: 'kept' } });
        expect(pending.snapshot().pendingColumns?.[0]?.highlights).toBeUndefined();
        const undo = peek_history(history.snapshot(), 'undo');
        if (undo.kind !== 'available') throw new Error('nothing recorded');
        expect(undo.entry.action.label).toBe('Delete row');
        const replay = plan_pending_row_history_replay(undo.entry.action, 'undo', () => pending.snapshot());
        if (replay.kind !== 'plan') throw new Error(replay.kind);
        const undone = replay.plans.at(-1)!.next;
        expect(undone.appendedRows.map((row) => row.id)).toEqual(['pending-a', 'pending-b']);
        expect(undone.pendingColumns).toEqual(with_cells.pendingColumns);
        const deleted = pending.snapshot();
        const redo = plan_pending_row_history_replay(undo.entry.action, 'redo', () => undone);
        if (redo.kind !== 'plan') throw new Error(redo.kind);
        expect(redo.plans.at(-1)!.next).toEqual(deleted);
    });

    it('refuses a paste into a removed row', async () => {
        const cells = create_edit_session_store({ session_id: 'session' });
        const pending = create_pending_row_store({ session_id: 'session' });
        await render_grid(structure_props({
            structural_support: supported,
            edit_session: cells,
            pending_row_store: pending,
        }));
        await open_row_menu(1);
        await act(async () => menu_item('Delete row')!.click());
        const on_cells_edited = grid_mock.props!.onCellsEdited as (
            items: readonly unknown[], source: string,
        ) => unknown;
        await act(async () => on_cells_edited([
            { location: [0, 1], value: { kind: 'text', data: 'pasted' } },
            { location: [0, 2], value: { kind: 'text', data: 'pasted' } },
        ], 'paste'));
        expect([...cells.snapshot().keys()]).toEqual(['2:0']);
    });
});

describe('row Insert in the row-gutter menu', () => {
    const basis = {
        kind: 'delimited' as const,
        byteLength: 10,
        digest: 'digest',
        sourceRowCount: 4,
        sourceColumnCount: 3,
    };
    const supported = {
        rows: { supported: true as const },
        columns: { supported: true as const },
        basis,
    };
    const template = { id: 'plain', format: { kind: 'none' as const } };
    const append_basis = { sourceRowCount: 4, columnCount: 3, schemaFingerprint: 'sha256:x' };
    const structure_props = (overrides: Partial<GridShellProps> = {}) => props({
        sheet_meta: { ...props().sheet_meta, rowCount: 4, sourceRowCount: 4 },
        row_count: 4,
        editing_session_held: true,
        csv_editable: true,
        edit_session_id: 'session',
        transform_sections: true,
        structural_support: supported,
        ...overrides,
    });
    const open_row_menu = async (row: number) => {
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, row], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 24 * (row + 1), width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
    };
    const menu_item = find_menu_item;
    const caret = () => (grid_mock.props!.gridSelection as {
        current?: { cell: [number, number] };
    }).current?.cell;
    /** An admission the test resolves when it chooses, recording how it settles. */
    const admission = (row_ids: readonly string[]) => {
        const settled: boolean[] = [];
        let resolve!: (value: StructuralInsertAdmission | undefined) => void;
        const promise = new Promise<StructuralInsertAdmission | undefined>((done) => { resolve = done; });
        return {
            settled,
            on_insert_rows: vi.fn((_request: StructuralInsertRequest) => promise),
            grant: () => resolve({
                rowIds: row_ids,
                formatTemplate: template,
                structuralBasis: basis,
                appendBasis: append_basis,
                settle: (accepted) => { settled.push(accepted); },
            }),
        };
    };

    it('inserts a row below as one action, labelled, numbered, and focused', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        const host = admission(['ins-a']);
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
            on_insert_rows: host.on_insert_rows,
        }));
        await open_row_menu(1);
        expect(menu_button_labels()).toEqual(expect.arrayContaining(['Insert›', 'Delete row', 'Move›']));
        await act(async () => menu_item('Insert row below')!.click());
        expect(host.on_insert_rows).toHaveBeenCalledWith({
            anchor: { kind: 'source', sourceRow: 1 },
            side: 'after',
            count: 1,
        });
        await act(async () => host.grant());
        await vi.waitFor(() => expect(host.settled).toEqual([true]));
        expect(pending.snapshot().rowLayout?.runs).toEqual([
            { kind: 'source', start: 0, count: 2 },
            { kind: 'pending', ids: ['ins-a'] },
            { kind: 'source', start: 2, count: 2 },
        ]);
        expect(pending.snapshot().structuralBasis).toEqual(basis);
        const undo = peek_history(history.snapshot(), 'undo');
        if (undo.kind !== 'available') throw new Error('nothing recorded');
        expect(undo.entry.action.label).toBe('Insert row');
        expect(undo.entry.action.changes.map((change) => change.kind)).toEqual(['rowLayout']);
        const label = grid_mock.props!.getRowAccessibilityLabel as (row: number) => string | undefined;
        expect(label(2)).toBe('Row 3, inserted');
        const get_row_number = (grid_mock.props!.rowMarkers as {
            getRowNumber(row: number): number | undefined;
        }).getRowNumber;
        expect([0, 1, 2, 3, 4].map(get_row_number)).toEqual([1, 2, 3, 4, 5]);
        // Focus lands on the new row in the focused column, by polling.
        await vi.waitFor(() => expect(caret()).toEqual([0, 2]));
    });

    /** Run `body` with errors thrown in microtasks collected instead of raised. */
    const collect_microtask_errors = async (body: () => Promise<void>, until: () => boolean) => {
        const reported: unknown[] = [];
        const real_queue = globalThis.queueMicrotask;
        const queue = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) => {
            real_queue(() => {
                try {
                    callback();
                } catch (error) {
                    reported.push(error);
                }
            });
        });
        try {
            await body();
            await vi.waitUntil(until);
        } finally {
            queue.mockRestore();
        }
        return reported;
    };
    it('keeps an inserted row as one undoable step when App settling it throws, and reports the error', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        const failure = new Error('settle failed');
        const settled: boolean[] = [];
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
            on_insert_rows: vi.fn(async () => ({
                rowIds: ['ins-a'],
                formatTemplate: template,
                structuralBasis: basis,
                appendBasis: append_basis,
                settle: (accepted: boolean) => {
                    settled.push(accepted);
                    if (accepted) throw failure;
                },
            })),
        }));
        const before = pending.snapshot();
        await open_row_menu(1);
        const reported = await collect_microtask_errors(
            async () => { await act(async () => menu_item('Insert row below')!.click()); },
            () => settled.length > 0,
        );
        await vi.waitFor(() => expect(reported).toEqual([failure]));
        expect(settled).toEqual([true]);
        // Kept, with its one Undo entry.
        expect(inserted_rows(pending.snapshot()).map((row) => row.id)).toEqual(['ins-a']);
        expect(history.snapshot().undoStack).toHaveLength(1);
        expect(history.snapshot().undoStack[0]!.action.label).toBe('Insert row');
        // That one Undo takes the row back out, to the layout before it.
        const undo = plan_pending_row_history_replay(history.snapshot().undoStack[0]!.action, 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(`no undo: ${undo.kind}`);
        expect(inserted_rows(undo.plans[0]!.next)).toEqual([]);
        expect(undo.plans[0]!.next.rowLayout).toEqual(before.rowLayout);
    });

    it('records and undoes a cell edit in an inserted row', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        const host = admission(['ins-a']);
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
            on_insert_rows: host.on_insert_rows,
        }));
        await open_row_menu(0);
        await act(async () => menu_item('Insert row below')!.click());
        await act(async () => host.grant());
        await vi.waitFor(() => expect(host.settled).toEqual([true]));
        const inserted = pending.snapshot();
        const on_cells_edited = grid_mock.props!.onCellsEdited as (
            items: readonly unknown[], source?: string,
        ) => unknown;
        await act(async () => on_cells_edited([
            { location: [0, 1], value: { kind: 'text', data: 'typed' } },
        ]));
        expect(pending.snapshot().appendedRows).toEqual([expect.objectContaining({
            id: 'ins-a',
            origin: 'insert',
            cells: { 0: expect.objectContaining({ value: 'typed' }) },
        })]);
        expect(pending.snapshot().rowLayout).toEqual(inserted.rowLayout);
        const peek = peek_history(history.snapshot(), 'undo');
        if (peek.kind !== 'available') throw new Error('nothing recorded');
        expect(peek.entry.action.changes.map((change) => change.kind)).toEqual(['rowAppend']);
        const undo = plan_pending_row_history_replay(peek.entry.action, 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(undo.kind);
        expect(undo.plans[0]!.next).toEqual(inserted);
    });

    it('does not request an insert once a sort has started since the menu opened', async () => {
        const host = admission(['ins-a']);
        const base = structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: create_pending_row_store({ session_id: 'session' }),
            on_insert_rows: host.on_insert_rows,
        });
        const GridShell = await render_grid(base);
        await open_row_menu(1);
        const item = menu_item('Insert row above')!;
        expect(item.getAttribute('aria-disabled')).toBeNull();
        // A sort request goes out while the menu is still open.
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...base, transform_pending: true }));
        });
        // The open menu follows: Insert is disabled with the reason.
        const current = menu_item('Insert row above')!;
        expect(current.getAttribute('aria-disabled')).toBe('true');
        expect(current.getAttribute('aria-description'))
            .toBe('Clear sorts, filters, and hidden rows to insert or move rows.');
        await act(async () => current.click());
        await act(async () => item.click());
        expect(host.on_insert_rows).not.toHaveBeenCalled();
    });

    // A sort, a filter, a hide, or a column change of this window that the
    // host has not answered: no cell edits meanwhile, but a menu keeps the
    // items it will have once the request lands, so nothing moves under the
    // pointer when it does.
    it('keeps a held session\'s editing items listed, disabled, while a view request is in flight', async () => {
        const host = admission(['ins-a']);
        const base = structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: create_pending_row_store({ session_id: 'session' }),
            on_insert_rows: host.on_insert_rows,
        });
        const GridShell = await render_grid(base);
        await open_row_menu(1);
        expect(menu_item('Insert row above')!.getAttribute('aria-disabled')).toBeNull();
        const settled = menu_button_labels();
        expect(settled).toEqual(expect.arrayContaining(['Insert row above', 'Delete row']));

        await act(async () => {
            root!.render(React.createElement(GridShell, { ...base, view_request_in_flight: true }));
        });

        expect(menu_button_labels()).toEqual(settled);
        const held = menu_item('Insert row above')!;
        expect(held.getAttribute('aria-disabled')).toBe('true');
        await act(async () => held.click());
        expect(host.on_insert_rows).not.toHaveBeenCalled();
    });

    it('lists the same items with no session yet, and asks for none, while a view request is in flight', async () => {
        const request = vi.fn(async () => false);
        const armed = structure_props({
            editing_session_held: false,
            edit_session_id: undefined,
            on_request_edit_session: request,
        });
        await render_grid(armed);
        await open_row_menu(1);
        menu_item('Insert row above'); // open the Insert submenu, as below
        const settled = menu_button_labels();
        expect(settled).toEqual(expect.arrayContaining(['Insert row above', 'Delete row']));
        // Opening the menu asks for the session its items need.
        expect(request).toHaveBeenCalledTimes(1);
        act(() => root?.unmount());
        root = null;
        container?.remove();
        container = null;
        document.body.innerHTML = '';
        request.mockClear();

        const GridShell = await render_grid({ ...armed, view_request_in_flight: true });
        await open_row_menu(1);

        expect(menu_item('Insert row above')!.getAttribute('aria-disabled')).toBe('true');
        expect(menu_button_labels()).toEqual(settled);
        expect(request).not.toHaveBeenCalled();

        // The request lands with the menu still open: now the menu asks for
        // the session, and the grant enables its items where they are.
        await act(async () => {
            root!.render(React.createElement(GridShell, { ...armed, view_request_in_flight: false }));
        });
        expect(request).toHaveBeenCalledTimes(1);
        expect(menu_button_labels()).toEqual(settled);
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...armed,
                editing_session_held: true,
                edit_session_id: 'session',
                on_request_edit_session: undefined,
            }));
        });
        expect(menu_button_labels()).toEqual(settled);
        expect(menu_item('Insert row above')!.getAttribute('aria-disabled')).toBeNull();
    });

    /** Install one inserted row after source row 0 through the grid's own gesture. */
    const insert_after_first = async (
        overrides: Partial<GridShellProps> = {},
        row_ids: readonly string[] = ['ins-a'],
    ) => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        const host = admission(row_ids);
        const GridShell = await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
            on_insert_rows: host.on_insert_rows,
            ...overrides,
        }));
        await open_row_menu(0);
        await act(async () => menu_item('Insert row below')!.click());
        await act(async () => host.grant());
        await vi.waitFor(() => expect(host.settled).toEqual([true]));
        // The insert then moves the caret to the new row. Let that land, so a
        // test's own selection is not replaced by it on a slow runner.
        await vi.waitFor(() => expect((grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell).toEqual([0, 1]));
        return { pending, history, GridShell };
    };
    const topology_key = () => grid_mock.props!.pasteTopologyKey as string;

    it('changes the paste topology key when layout placement changes without changing the row set', async () => {
        const { pending } = await insert_after_first();
        const inserted = topology_key();
        // Delete in layout mode: the source row stays in place, as a removal.
        await open_row_menu(2);
        await act(async () => menu_item('Delete row')!.click());
        const deleted = topology_key();
        expect(deleted).not.toBe(inserted);
        // Restore puts it back: the key follows.
        await open_row_menu(2);
        await act(async () => menu_item('Restore row')!.click());
        const restored = topology_key();
        expect(restored).not.toBe(deleted);
        // "Keep new rows at the end" moves the inserted row into the band.
        const kept = keep_inserted_rows_at_end(pending.snapshot(), {
            worksheet: { sheetIndex: 0 },
            bodyStart: 0,
            sourceRowCount: 4,
            sourceColumnCount: 3,
            bodyViewTransformed: false,
        });
        if (!kept.ok) throw new Error(kept.refusal.message);
        await act(async () => { pending.apply_structure('session', kept.outcome); });
        expect(pending.snapshot().appendedRows.map((row) => row.id)).toEqual(['ins-a']);
        expect(topology_key()).not.toBe(restored);
    });

    it('stops a paste whose new rows wait while App discards the layout, leaving the discard one clean Undo step', async () => {
        const append_basis_for_band = { sourceRowCount: 4, columnCount: 3, schemaFingerprint: 'sha256:x' };
        let answer!: (admission: AppendRowsAdmission) => void;
        const on_append_rows = vi.fn(() => new Promise<AppendRowsAdmission>((resolve) => { answer = resolve; }));
        const { pending, history, GridShell } = await insert_after_first({ on_append_rows });
        const initial = structure_props({
            edit_session: grid_mock.props!.edit_session as never,
            pending_row_store: pending,
            history_store: history,
            on_append_rows,
        });
        const rerender = (next: Partial<GridShellProps>) => act(async () => {
            root!.render(React.createElement(GridShell, { ...initial, ...next }));
        });
        expect(inserted_rows(pending.snapshot()).map((row) => row.id)).toEqual(['ins-a']);

        // A paste's new row is in, and it waits for App's answer to its request.
        const admit_for_paste = grid_mock.props!.onPasteRowsNeeded as (
            count: number,
            topology_key: unknown,
        ) => Promise<false | { readonly topologyKey: unknown; readonly rollback: () => void }>;
        const expected = topology_key();
        let admission: false | { readonly topologyKey: unknown; readonly rollback: () => void } | undefined;
        void admit_for_paste(1, expected).then((result) => { admission = result; });
        await vi.waitUntil(() => on_append_rows.mock.calls.length === 1);
        await rerender({ append_in_flight: true });
        await act(async () => {
            answer({ rowIds: ['paste-row'], formatTemplate: template, appendBasis: append_basis_for_band, settle: () => {} });
        });
        await vi.waitUntil(() => pending.snapshot().appendedRows.some((row) => row.id === 'paste-row'));
        await act(async () => {});

        // App's "Discard row and column changes", as App makes it, meanwhile.
        const before = pending.snapshot();
        const discarded = discard_layout_changes(before, {
            worksheet: { sheetIndex: 0 },
            bodyStart: 0,
            sourceRowCount: 4,
            sourceColumnCount: 3,
            bodyViewTransformed: false,
        });
        if (!discarded.ok) throw new Error(discarded.refusal.message);
        await act(async () => {
            commit_staged_transaction([
                history.stage_record({
                    label: 'Discard row and column changes on Sheet1',
                    changes: [discarded.outcome.change, ...(discarded.outcome.additionalChanges ?? [])],
                }),
                pending.stage_replace('session', before, discarded.outcome.next)!,
            ]);
        });
        expect(inserted_rows(pending.snapshot())).toEqual([]);

        // App answers; the admission is handed back, but the layout it was
        // for is gone: Glide stops the paste there and rolls its row back.
        await rerender({ append_in_flight: false });
        await vi.waitFor(async () => {
            await act(async () => {});
            expect(admission).toBeDefined();
        });
        if (admission === false || admission === undefined) throw new Error('no admission');
        expect(topology_key()).not.toBe(expected);
        expect(topology_key()).not.toBe(admission.topologyKey);
        await act(async () => { (admission as { readonly rollback: () => void }).rollback(); });
        expect(pending.snapshot().appendedRows.map((row) => row.id)).not.toContain('paste-row');

        // The discard is one Undo step that still replays: it brings the
        // inserted row back and no row of the stopped paste.
        const undo = plan_pending_row_history_replay(
            history.snapshot().undoStack.at(-1)!.action, 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(`no undo: ${undo.kind}`);
        expect(inserted_rows(undo.plans[0]!.next).map((row) => row.id)).toEqual(['ins-a']);
        // (Inserted rows are kept among the Pending Rows too.)
        expect(undo.plans[0]!.next.appendedRows.map((row) => row.id)).toEqual(['ins-a']);
    });

    it('appends after rows "Keep new rows at the end" placed above the edit clock', async () => {
        const append_basis_for_band = { sourceRowCount: 4, columnCount: 3, schemaFingerprint: 'sha256:x' };
        const on_append_rows = vi.fn(async () => ({
            rowIds: ['app-new'],
            formatTemplate: template,
            appendBasis: append_basis_for_band,
            settle: () => {},
        }));
        const { pending } = await insert_after_first({ on_append_rows });
        const far = Date.now() * 1_000 + 1_000_000_000;
        const kept = keep_inserted_rows_at_end(pending.snapshot(), {
            worksheet: { sheetIndex: 0 },
            bodyStart: 0,
            sourceRowCount: 4,
            sourceColumnCount: 3,
            bodyViewTransformed: false,
        }, far);
        if (!kept.ok) throw new Error(kept.refusal.message);
        await act(async () => { pending.apply_structure('session', kept.outcome); });
        // "Insert row below" on the band's last row appends.
        await open_row_menu(4);
        await act(async () => menu_item('Insert row below')!.click());
        await vi.waitFor(() => expect(pending.snapshot().appendedRows.map((row) => row.id))
            .toEqual(['ins-a', 'app-new']));
        const [converted, added] = pending.snapshot().appendedRows;
        expect(added!.createdOrder).toBeGreaterThan(converted!.createdOrder);
    });

    it('resizes an inserted row together with the source rows selected around it', async () => {
        const on_row_resize = vi.fn((
            _intervals: unknown,
            _height: number | null,
            options: { gesture: boolean; on_result?: (applied: boolean) => void },
        ) => options.on_result?.(true));
        const { pending } = await insert_after_first({ on_row_resize });
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        // Display rows 0 (source 0), 1 (inserted), 2 (source 1).
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([0, 1, 2]) }));
        const on_resize_start = grid_mock.row_resize_props!.on_resize_start as
            (row: number, height: number) => void;
        const on_resize = grid_mock.row_resize_props!.on_resize as (row: number, height: number) => void;
        const on_resize_end = grid_mock.row_resize_props!.on_resize_end as (row: number, height: number) => void;
        act(() => on_resize_start(1, 24));
        act(() => on_resize(1, 48));
        act(() => on_resize_end(1, 48));
        expect(on_row_resize).toHaveBeenCalledOnce();
        expect(on_row_resize.mock.calls[0]![0]).toEqual([{ start: 0, end: 1 }]);
        expect(pending.snapshot().appendedRows).toEqual([
            expect.objectContaining({ id: 'ins-a', viewerRowHeight: 48 }),
        ]);
    });

    const drag_rows_around_inserted = async () => {
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        // Display rows 0 (source 0), 1 (inserted), 2 (source 1).
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([0, 1, 2]) }));
        const on_resize_start = grid_mock.row_resize_props!.on_resize_start as
            (row: number, height: number) => void;
        const on_resize = grid_mock.row_resize_props!.on_resize as (row: number, height: number) => void;
        const on_resize_end = grid_mock.row_resize_props!.on_resize_end as (row: number, height: number) => void;
        act(() => on_resize_start(1, 24));
        act(() => on_resize(1, 48));
        act(() => on_resize_end(1, 48));
    };

    it('asks whether a row drag may start before it stages the inserted row', async () => {
        // Admission can commit an open editor, and a cell of the inserted row
        // committed after the stage would invalidate it: the answer comes
        // first, with nothing staged and nothing posted.
        const on_row_resize = vi.fn((
            _intervals: unknown,
            _height: number | null,
            options: { gesture: boolean; on_result?: (applied: boolean) => void },
        ) => options.on_result?.(true));
        const seen: unknown[] = [];
        let pending_store: ReturnType<typeof create_pending_row_store> | undefined;
        const size_gesture_may_start = vi.fn(() => {
            seen.push({
                posted: on_row_resize.mock.calls.length,
                height: pending_store?.snapshot().appendedRows[0]?.viewerRowHeight,
            });
            return true;
        });
        const { pending } = await insert_after_first({ on_row_resize, size_gesture_may_start });
        pending_store = pending;

        await drag_rows_around_inserted();

        expect(seen).toEqual([{ posted: 0, height: undefined }]);
        expect(on_row_resize).toHaveBeenCalledOnce();
        expect(pending.snapshot().appendedRows[0]).toMatchObject({ id: 'ins-a', viewerRowHeight: 48 });
    });

    it('stages and posts nothing for a row drag that is not admitted', async () => {
        const on_row_resize = vi.fn();
        const size_gesture_may_start = vi.fn(() => false);
        const { pending } = await insert_after_first({ on_row_resize, size_gesture_may_start });

        await drag_rows_around_inserted();

        expect(size_gesture_may_start).toHaveBeenCalledOnce();
        expect(on_row_resize).not.toHaveBeenCalled();
        expect(pending.snapshot().appendedRows[0]?.viewerRowHeight).toBeUndefined();
    });

    /** A 7px-per-glyph canvas, and every saved row holding 30 glyphs: three lines in column 0. */
    const long_rows = () => {
        const canvas_context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue({
                font: '',
                measureText: (text: string) => ({ width: [...text].length * 7 }),
            } as unknown as CanvasRenderingContext2D);
        onTestFinished(() => canvas_context.mockRestore());
        const text = 'x'.repeat(30);
        grid_mock.get_row.mockImplementation(() => [
            { raw: text, formatted: text, bold: false, italic: false },
            { raw: 'b', formatted: 'b', bold: false, italic: false },
            { raw: 'c', formatted: 'c', bold: false, italic: false },
        ] as any);
    };

    it('fits the row menu\'s rows from Auto-fit, an inserted Pending Row among them', async () => {
        long_rows();
        const on_row_fit = vi.fn((_runs: unknown, on_result?: (applied: boolean) => void) => on_result?.(true));
        const size_gesture_may_start = vi.fn(() => true);
        const { pending } = await insert_after_first({ on_row_fit, size_gesture_may_start });
        // Rows: source 0, the inserted row, source 1, ...
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([0, 1, 2]) }));
        await open_row_menu(1);
        await act(async () => menu_item('Auto-fit 3 row heights')!.click());
        expect(size_gesture_may_start).toHaveBeenCalledOnce();
        expect(on_row_fit).toHaveBeenCalledExactlyOnceWith([{ start: 0, end: 1, height: 62 }], expect.any(Function));
        // The blank inserted row fits one line: its own height, staged with the write.
        expect(pending.snapshot().appendedRows[0]).toMatchObject({ id: 'ins-a', viewerRowHeight: 24 });
    });

    it('offers no Auto-fit for rows being deleted, and fits nothing once the rows have moved', async () => {
        long_rows();
        const on_row_fit = vi.fn();
        // The gate folds an open editor, which can change the rows; a test
        // stands in for that here.
        let while_admitting: (() => void) | undefined;
        const { pending } = await insert_after_first({
            on_row_fit,
            size_gesture_may_start: () => {
                while_admitting?.();
                return true;
            },
        });
        // Deleted in layout mode: the row stays in place, as a removal.
        await open_row_menu(2);
        await act(async () => menu_item('Delete row')!.click());
        await open_row_menu(2);
        expect(menu_item('Restore row')).toBeDefined();
        expect(menu_item('Auto-fit row height')).toBeUndefined();
        // Read with the menu; by the time it measures, another row stands
        // where it read them.
        await open_row_menu(0);
        while_admitting = () => {
            const kept = keep_inserted_rows_at_end(pending.snapshot(), {
                worksheet: { sheetIndex: 0 },
                bodyStart: 0,
                sourceRowCount: 4,
                sourceColumnCount: 3,
                bodyViewTransformed: false,
            });
            if (!kept.ok) throw new Error(kept.refusal.message);
            pending.apply_structure('session', kept.outcome);
        };
        await act(async () => menu_item('Auto-fit row height')!.click());
        expect(on_row_fit).not.toHaveBeenCalled();
    });

    it('fits nothing from the row menu when the gesture may not start', async () => {
        long_rows();
        const on_row_fit = vi.fn();
        const { pending } = await insert_after_first({ on_row_fit, size_gesture_may_start: () => false });
        await open_row_menu(1);
        await act(async () => menu_item('Auto-fit row height')!.click());
        expect(on_row_fit).not.toHaveBeenCalled();
        expect(pending.snapshot().appendedRows[0]?.viewerRowHeight).toBeUndefined();
    });

    it('offers Reset row height for saved rows that show a custom height, and posts a reset', async () => {
        const on_row_resize = vi.fn();
        const size_gesture_may_start = vi.fn(() => true);
        await render_grid(structure_props({
            pending_row_store: create_pending_row_store({ session_id: 'session' }),
            row_heights: { 2: 60 },
            on_row_resize,
            size_gesture_may_start,
        }));
        // A row at the default height: no item.
        await open_row_menu(0);
        expect(menu_item('Reset row height')).toBeUndefined();

        // The row that has one.
        await open_row_menu(2);
        await act(async () => menu_item('Reset row height')!.click());
        expect(size_gesture_may_start).toHaveBeenCalledOnce();
        expect(on_row_resize).toHaveBeenCalledExactlyOnceWith([{ start: 2, end: 2 }], null, { gesture: true });

        // A selection that includes it: the reset names every selected row,
        // and the label counts the one that has a height to lose, as the
        // step in undo history will ("Undo Reset row height").
        on_row_resize.mockClear();
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([1, 2, 3]) }));
        await open_row_menu(2);
        expect(menu_item('Reset 3 row heights')).toBeUndefined();
        await act(async () => menu_item('Reset row height')!.click());
        expect(on_row_resize).toHaveBeenCalledExactlyOnceWith([{ start: 1, end: 3 }], null, { gesture: true });
    });

    it('counts the selected rows that show a custom height in the Reset row height label', async () => {
        await render_grid(structure_props({
            pending_row_store: create_pending_row_store({ session_id: 'session' }),
            // Rows 1 and 3 stored; row 2 painted by a resize not yet answered.
            row_heights: { 1: 50, 3: 60 },
            row_height_overlay: [{ rows: [{ start: 2, end: 3 }], height: 70, requestId: 'drag' }],
            on_row_resize: vi.fn(),
            size_gesture_may_start: () => true,
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([0, 1, 2]) }));
        await open_row_menu(1);
        // Row 0 has none; row 3 is not selected.
        expect(menu_button_labels().filter((label) => label.startsWith('Reset')))
            .toEqual(['Reset 2 row heights']);
    });

    it('resets the rows the menu was opened on when an inserted row sits above them', async () => {
        // Display rows 0 (source 0), 1 (inserted), 2 (source 1), 3 (source 2).
        // The host knows nothing of the inserted row: to it source row 1 is
        // display row 1, and that is the row whose height it holds.
        const on_row_resize = vi.fn();
        await insert_after_first({ on_row_resize, row_heights: { 1: 60 } });

        // The row under the inserted one is the one with the custom height.
        const get_row_height = grid_mock.props!.rowHeight as (row: number) => number;
        expect([0, 2, 3].map(get_row_height)).toEqual([24, 60, 24]);
        await open_row_menu(3);
        expect(menu_item('Reset row height')).toBeUndefined();
        await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });

        await open_row_menu(2);
        await act(async () => menu_item('Reset row height')!.click());

        expect(on_row_resize).toHaveBeenCalledExactlyOnceWith([{ start: 1, end: 1 }], null, { gesture: true });
    });

    it('draws an inserted row that has no height of its own at the default height', async () => {
        // Display rows 0 (source 0), 1 (inserted), 2 (source 1), 3 (source 2).
        // The host holds source row 1's height under its own display row 1,
        // which is the number of the inserted row's place in the grid.
        await insert_after_first({ row_heights: { 1: 60 } });

        const get_row_height = grid_mock.props!.rowHeight as (row: number) => number;
        expect([0, 1, 2, 3].map(get_row_height)).toEqual([24, 24, 60, 24]);
    });

    it('resets every saved row of a selection that spans an inserted row, and leaves the inserted row alone', async () => {
        const on_row_resize = vi.fn();
        const { pending } = await insert_after_first({ on_row_resize, row_heights: { 0: 50, 1: 60 } });
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([0, 1, 2]) }));

        await open_row_menu(2);
        await act(async () => menu_item('Reset 2 row heights')!.click());

        // Source rows 0 and 1 are the host's display rows 0 and 1.
        expect(on_row_resize).toHaveBeenCalledExactlyOnceWith([{ start: 0, end: 1 }], null, { gesture: true });
        expect(pending.snapshot().appendedRows[0]?.viewerRowHeight).toBeUndefined();
    });

    it('does not post a reset that is not admitted', async () => {
        const on_row_resize = vi.fn();
        await render_grid(structure_props({
            pending_row_store: create_pending_row_store({ session_id: 'session' }),
            row_heights: { 2: 60 },
            on_row_resize,
            size_gesture_may_start: () => false,
        }));
        await open_row_menu(2);
        await act(async () => menu_item('Reset row height')!.click());
        expect(on_row_resize).not.toHaveBeenCalled();
    });

    const keep_at_end = async (pending: ReturnType<typeof create_pending_row_store>) => {
        const kept = keep_inserted_rows_at_end(pending.snapshot(), {
            worksheet: { sheetIndex: 0 },
            bodyStart: 0,
            sourceRowCount: 4,
            sourceColumnCount: 3,
            bodyViewTransformed: false,
        });
        if (!kept.ok) throw new Error(kept.refusal.message);
        await act(async () => { pending.apply_structure('session', kept.outcome); });
    };
    const selected_rows = () => {
        const rows = (grid_mock.props!.gridSelection as { rows: { toArray(): number[] } }).rows;
        return rows.toArray();
    };

    it('keeps an inline inserted row selected through "Keep new rows at the end"', async () => {
        const { pending } = await insert_after_first();
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        // Display rows 0 (source 0), 1 (inserted), 2 (source 1).
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([0, 1, 2]) }));
        expect(selected_rows()).toEqual([0, 1, 2]);
        await keep_at_end(pending);
        // Source rows 0 and 1 are now display rows 0 and 1; the row moved to
        // the band's end, display row 4, and stays selected. As for a row that
        // moves into a band today, the remapped selection spans its rows.
        await vi.waitFor(() => expect(selected_rows()).toEqual([0, 1, 2, 3, 4]));
    });

    it('highlights an inserted row selected with the source row above it', async () => {
        const highlight_ref: { current: HighlightSelectionHandle | null } = { current: null };
        const on_highlight_selection = vi.fn();
        const { pending } = await insert_after_first({ highlight_ref, on_highlight_selection });
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: { cell: [0, 0], range: { x: 0, y: 0, width: 1, height: 2 }, rangeStack: [] },
        }));
        expect(highlight_ref.current?.apply('yellow')).toBe(true);
        const call = on_highlight_selection.mock.calls[0]!;
        expect(call[0]).toEqual({ displayRows: [{ start: 0, end: 0 }], sourceColumns: [0] });
        const pending_gesture = call[2];
        expect(pending_gesture).toBeDefined();
        expect(pending_gesture.commit([], 'Highlight cells')).toBe(true);
        expect(pending.snapshot().appendedRows[0]?.highlights).toEqual({ 0: 'yellow' });
    });

    it('offers Clear highlight for a highlighted inserted row', async () => {
        const { pending } = await insert_after_first();
        const inserted = pending.snapshot();
        await act(async () => {
            pending.stage_replace('session', inserted, {
                ...inserted,
                appendedRows: inserted.appendedRows.map((row) => ({ ...row, highlights: { 0: 'pink' } })),
            })?.commit();
        });
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: { cell: [0, 1], range: { x: 0, y: 1, width: 1, height: 1 }, rangeStack: [] },
        }));
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([0, 1], {
            preventDefault: vi.fn(),
            bounds: { x: 40, y: 60, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_button_labels()).toContain('Clear highlight');
    });

    it('repaints an inline inserted row whose physical row a changed key names', async () => {
        await insert_after_first({ edit_session: create_edit_session_store({ session_id: 'session' }) });
        grid_mock.update_cells.mockClear();
        const on_cells_edited = grid_mock.props!.onCellsEdited as (items: readonly unknown[]) => unknown;
        // Source row 1 (display row 2) is edited; the inserted row now sits at
        // physical row 1 (display row 1), whose formula results key the same way.
        await act(async () => on_cells_edited([{ location: [0, 2], value: { kind: 'text', data: 'x' } }]));
        const damaged = grid_mock.update_cells.mock.calls.flatMap(([cells]) =>
            (cells as { cell: [number, number] }[]).map(({ cell }) => cell.join(',')));
        expect(damaged).toContain('0,1');
    });

    it('shows an inline inserted row’s new height and highlight after a rows-only change', async () => {
        const { pending } = await insert_after_first();
        const row_height = () => (grid_mock.props!.rowHeight as (row: number) => number)(1);
        const default_height = row_height();
        const inserted_id = pending.snapshot().appendedRows[0].id;
        // A height and a highlight publish rows-kind changes: the row's payload
        // moves, the topology does not, so the projection is not rebuilt.
        await act(async () => {
            pending.set_row_heights('session', new Set([inserted_id]), default_height + 40);
            pending.set_highlights('session', new Set([inserted_id]), [0], 'pink');
        });
        expect(row_height()).toBe(default_height + 40);
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => {
            themeOverride?: { bgCell?: string };
        };
        expect(get_cell_content([0, 1]).themeOverride?.bgCell).toBe(highlight_rgba('pink', false));
    });

    it('keeps a deleted inserted row’s tombstone through a later insert while a Formula Anchor names it', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const queued = [['ins-a'], ['ins-b']];
        const settled: boolean[] = [];
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: create_history_store(),
            on_insert_rows: async () => ({
                rowIds: queued.shift()!,
                formatTemplate: template,
                structuralBasis: basis,
                appendBasis: append_basis,
                settle: (accepted: boolean) => { settled.push(accepted); },
            }),
            // A stored anchor elsewhere in the workbook names ins-a.
            formula_anchor_references: () => ({ rows: new Set(['ins-a']), columns: new Set() }),
        }));
        await open_row_menu(0);
        await act(async () => menu_item('Insert row below')!.click());
        await vi.waitFor(() => expect(settled).toEqual([true]));
        await open_row_menu(1);
        await act(async () => menu_item('Delete row')!.click());
        expect(pending.snapshot().rowLayout?.discardedPendingRows.map((row) => row.id)).toEqual(['ins-a']);
        // The insert is a structural action on the rows axis too: it must ask
        // the same references, or it drops the tombstone the anchor names.
        await open_row_menu(0);
        await act(async () => menu_item('Insert row below')!.click());
        await vi.waitFor(() => expect(settled).toEqual([true, true]));
        expect(inserted_rows(pending.snapshot()).map((row) => row.id)).toEqual(['ins-b']);
        expect(pending.snapshot().rowLayout?.discardedPendingRows.map((row) => row.id)).toEqual(['ins-a']);
    });

    it('cancels an insert whose anchor was removed while the request was out', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const host = admission(['ins-a']);
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            on_insert_rows: host.on_insert_rows,
        }));
        await open_row_menu(1);
        await act(async () => menu_item('Insert row above')!.click());
        // Row 1 is deleted before the reply arrives.
        await open_row_menu(1);
        await act(async () => menu_item('Delete row')!.click());
        expect(pending.snapshot().rowLayout?.removedSourceRows).toEqual([{ start: 1, count: 1 }]);
        await act(async () => host.grant());
        await vi.waitFor(() => expect(host.settled).toEqual([false]));
        expect(pending.snapshot().appendedRows).toEqual([]);
        expect(document.querySelector('[data-testid="structure-announcement"]')?.textContent)
            .toContain('Insert canceled because its row was removed.');
    });

    it('releases a reply that arrives after the session changed', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const host = admission(['ins-a']);
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            on_insert_rows: host.on_insert_rows,
        }));
        await open_row_menu(0);
        await act(async () => menu_item('Insert row below')!.click());
        // A discard or a new grant re-stamps the App-owned store.
        await act(async () => pending.adopt_session('other'));
        await act(async () => host.grant());
        await vi.waitFor(() => expect(host.settled).toEqual([false]));
        expect(pending.snapshot().appendedRows).toEqual([]);
    });

    it('disables Insert in a transformed view and for a split selection, with the reasons', async () => {
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: create_pending_row_store({ session_id: 'session' }),
            on_insert_rows: vi.fn(),
            transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] },
        }));
        await open_row_menu(1);
        expect(menu_item('Insert row above')?.getAttribute('aria-description'))
            .toBe('Clear sorts, filters, and hidden rows to insert or move rows.');

        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: create_pending_row_store({ session_id: 'session' }),
            on_insert_rows: vi.fn(),
        }));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([0, 2]) }));
        await open_row_menu(2);
        expect(menu_item('Insert 2 rows below')?.getAttribute('aria-description'))
            .toBe('Select adjacent rows to insert or move them.');
    });

    it('appends for "Insert row below" on the band’s last row', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['band-a'], template, 1, append_basis);
        const on_append_rows = vi.fn(async () => undefined);
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            on_insert_rows: vi.fn(),
            on_append_rows,
        }));
        await open_row_menu(4);
        expect(menu_item('Insert row above')?.getAttribute('aria-description'))
            .toBe('Appended rows stay at the end until you save.');
        await act(async () => menu_item('Insert row below')!.click());
        await vi.waitFor(() => expect(on_append_rows).toHaveBeenCalledWith(1));
    });

    it('disables sorting, filtering, and hiding rows while inserted rows exist', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const host = admission(['ins-a']);
        const on_transform_change = vi.fn();
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            on_insert_rows: host.on_insert_rows,
            on_transform_change,
        }));
        await open_row_menu(0);
        await act(async () => menu_item('Insert row below')!.click());
        await act(async () => host.grant());
        await vi.waitFor(() => expect(host.settled).toEqual([true]));
        const reason = 'Save or discard inserted and moved rows to sort, filter, or hide rows.';
        await open_row_menu(3);
        expect(menu_item('Hide row')?.getAttribute('aria-description')).toBe(reason);
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(0, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
        const sort = Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent?.includes('Sort ascending'))!;
        expect(sort.getAttribute('aria-disabled')).toBe('true');
        expect(sort.getAttribute('aria-description')).toBe(reason);
        await act(async () => sort.click());
        expect(on_transform_change).not.toHaveBeenCalled();
    });
});

describe('row Move by menu, shortcut, and drag', () => {
    const basis = {
        kind: 'delimited' as const,
        byteLength: 10,
        digest: 'digest',
        sourceRowCount: 4,
        sourceColumnCount: 3,
    };
    const supported = {
        rows: { supported: true as const },
        columns: { supported: true as const },
        basis,
    };
    const structure_props = (overrides: Partial<GridShellProps> = {}) => props({
        sheet_meta: { ...props().sheet_meta, rowCount: 4, sourceRowCount: 4 },
        row_count: 4,
        editing_session_held: true,
        csv_editable: true,
        edit_session_id: 'session',
        transform_sections: true,
        structural_support: supported,
        ...overrides,
    });
    const open_row_menu = async (row: number) => {
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, row], {
            preventDefault: vi.fn(),
            bounds: { x: 0, y: 24 * (row + 1), width: 40, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
    };
    const menu_item = find_menu_item;
    const announcement = () =>
        document.querySelector('[data-testid="structure-announcement"]')?.textContent?.trim();
    const selected_rows = () => [...(grid_mock.props!.gridSelection as { rows: Iterable<number> }).rows];
    const select_rows = async (rows: number[]) => {
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact([]), rows: compact(rows) }));
    };
    const key = (key: string, overrides: Record<string, unknown> = {}) => ({
        key,
        altKey: true,
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        rawEvent: { code: key, target: document.createElement('canvas') },
        cancel: vi.fn(),
        preventDefault: vi.fn(),
        ...overrides,
    });
    const render_moves = async (overrides: Partial<GridShellProps> = {}) => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
            ...overrides,
        }));
        return { pending, history };
    };

    it('moves a row down from the menu: one action, tinted, labelled, announced, and followed', async () => {
        const { pending, history } = await render_moves();
        await open_row_menu(1);
        expect(menu_button_labels()).toEqual(expect.arrayContaining(['Insert›', 'Delete row', 'Move›']));
        await act(async () => menu_item('Move rows down')!.click());
        expect(pending.snapshot().rowLayout?.runs).toEqual([
            { kind: 'source', start: 0, count: 1 },
            { kind: 'source', start: 2, count: 1 },
            { kind: 'source', start: 1, count: 1 },
            { kind: 'source', start: 3, count: 1 },
        ]);
        expect(pending.snapshot().structuralBasis).toEqual(basis);
        const undo = peek_history(history.snapshot(), 'undo');
        if (undo.kind !== 'available') throw new Error('nothing recorded');
        expect(undo.entry.action.label).toBe('Move row');
        expect(undo.entry.action.changes.map((change) => change.kind)).toEqual(['rowLayout']);
        expect(announcement()).toBe('Moved 1 row down');
        // The moved row carries the moved tint and names where it came from.
        const label = grid_mock.props!.getRowAccessibilityLabel as (row: number) => string | undefined;
        expect(label(2)).toBe('Row 3, moved from row 2');
        expect(label(1)).toBeUndefined();
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => {
            allowOverlay?: boolean;
            themeOverride?: { bgCell?: string };
        };
        expect(get_cell_content([0, 2]).themeOverride?.bgCell).toBeDefined();
        expect(get_cell_content([0, 2]).allowOverlay).toBe(true);
        expect(get_cell_content([0, 1]).themeOverride?.bgCell).toBeUndefined();
        const get_row_number = (grid_mock.props!.rowMarkers as {
            getRowNumber(row: number): number | undefined;
        }).getRowNumber;
        expect([0, 1, 2, 3].map(get_row_number)).toEqual([1, 2, 3, 4]);
        // The selection follows the moved row, by polling.
        await vi.waitFor(() => expect(grid_mock.scroll_to).toHaveBeenLastCalledWith(0, 2, 'vertical'));
        expect(selected_rows()).toEqual([2]);
    });

    it('shows Move disabled with the reason at the ends of the body', async () => {
        await render_moves();
        await open_row_menu(0);
        const up = menu_item('Move rows up')!;
        expect(up.getAttribute('aria-disabled')).toBe('true');
        expect(up.getAttribute('aria-description')).toBe('The selected rows are already at the top.');
        expect(menu_item('Move rows down')?.getAttribute('aria-disabled')).toBeNull();
    });

    it('disables sort, filter, and hide while moved rows exist', async () => {
        await render_moves();
        await open_row_menu(1);
        await act(async () => menu_item('Move rows down')!.click());
        await open_row_menu(0);
        const hide = menu_item('Hide row')!;
        expect(hide.getAttribute('aria-disabled')).toBe('true');
        expect(hide.getAttribute('aria-description'))
            .toBe('Save or discard inserted and moved rows to sort, filter, or hide rows.');
    });

    it('moves whole selected rows with Alt+Shift+Up and Down, and announces why it cannot', async () => {
        const { pending, history } = await render_moves();
        const on_key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        await select_rows([1, 2]);
        const down = key('ArrowDown');
        await act(async () => on_key_down(down));
        expect(down.cancel).toHaveBeenCalled();
        expect(down.preventDefault).toHaveBeenCalled();
        expect(pending.snapshot().rowLayout?.runs).toEqual([
            { kind: 'source', start: 0, count: 1 },
            { kind: 'source', start: 3, count: 1 },
            { kind: 'source', start: 1, count: 2 },
        ]);
        expect(announcement()).toBe('Moved 2 rows down');
        const undo = peek_history(history.snapshot(), 'undo');
        if (undo.kind !== 'available') throw new Error('nothing recorded');
        expect(undo.entry.action.label).toBe('Move 2 rows');
        await vi.waitFor(() => expect(selected_rows()).toEqual([2, 3]));
        // At the bottom: nothing moves, and the live region says why.
        const again = key('ArrowDown');
        await act(async () => on_key_down(again));
        expect(again.cancel).toHaveBeenCalled();
        expect(announcement()).toBe('The selected rows are already at the bottom.');
        const up = key('ArrowUp');
        await act(async () => on_key_down(up));
        expect(pending.snapshot().rowLayout).toBeUndefined();
        expect(announcement()).toBe('Moved 2 rows up');
    });

    it('tells App a keyboard move made before a session recorded nothing when the move is refused after the grant', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        const on_gesture_unrecorded = vi.fn();
        let grant!: (granted: boolean) => void;
        const shared = {
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
            on_gesture_unrecorded,
            gesture_ticket: () => 3,
        } satisfies Partial<GridShellProps>;
        const GridShell = await render_grid(structure_props({
            ...shared,
            editing_session_held: false,
            edit_session_id: undefined,
            on_request_edit_session: () => new Promise<boolean>((resolve) => { grant = resolve; }),
        }));
        const on_key_down = () => grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        const rows = grid_mock.props!.rows as number;
        // The last row, moved down: refused ("already at the bottom").
        await select_rows([rows - 1]);
        await act(async () => on_key_down()(key('ArrowDown')));
        grant(true);
        await act(async () => {
            root!.render(React.createElement(GridShell, structure_props(shared)));
        });

        await vi.waitFor(() => expect(on_gesture_unrecorded).toHaveBeenCalledWith(3));
        expect(peek_history(history.snapshot(), 'undo').kind).not.toBe('available');

    });

    it('does not report a keyboard move made before a session that went through after the grant', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        const on_gesture_unrecorded = vi.fn();
        let grant!: (granted: boolean) => void;
        const shared = {
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
            on_gesture_unrecorded,
            gesture_ticket: () => 3,
        } satisfies Partial<GridShellProps>;
        const GridShell = await render_grid(structure_props({
            ...shared,
            editing_session_held: false,
            edit_session_id: undefined,
            on_request_edit_session: () => new Promise<boolean>((resolve) => { grant = resolve; }),
        }));
        const on_key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        await select_rows([1]);
        await act(async () => on_key_down(key('ArrowDown')));
        grant(true);
        await act(async () => {
            root!.render(React.createElement(GridShell, structure_props(shared)));
        });

        await vi.waitFor(() => expect(peek_history(history.snapshot(), 'undo').kind).toBe('available'));
        await act(async () => { await Promise.resolve(); });
        expect(on_gesture_unrecorded).not.toHaveBeenCalled();
    });

    it('leaves Alt+Shift+arrows alone without a whole-row selection, or in an editor', async () => {
        const { pending } = await render_moves();
        const on_key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: { cell: [0, 1], range: { x: 0, y: 1, width: 1, height: 1 }, rangeStack: [] },
        }));
        const cell = key('ArrowDown');
        await act(async () => on_key_down(cell));
        expect(cell.cancel).not.toHaveBeenCalled();
        await select_rows([1]);
        const typing = key('ArrowDown', { rawEvent: { code: 'ArrowDown', target: document.createElement('input') } });
        await act(async () => on_key_down(typing));
        expect(typing.cancel).not.toHaveBeenCalled();
        const shift_only = key('ArrowDown', { altKey: false });
        await act(async () => on_key_down(shift_only));
        expect(pending.snapshot().rowLayout).toBeUndefined();
    });

    it('wires row drags only where structure items are offered', async () => {
        await render_grid(structure_props({ structural_support: undefined }));
        expect(grid_mock.props!.onRowMoved).toBeUndefined();
        await render_grid(structure_props({ editing_session_held: false }));
        expect(grid_mock.props!.onRowMoved).toBeUndefined();
    });

    it('drags a selected block: arms, proposes each drop, and moves on release', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['band-a'], { id: 'plain', format: { kind: 'none' } }, 1);
        await render_grid(structure_props({
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: create_history_store(),
        }));
        type Block = { start: number; end: number };
        const can_move = grid_mock.props!.canMoveRows as (rows: Block) => boolean;
        const propose = grid_mock.props!.onRowProposeMove as (rows: Block, before: number) => boolean;
        expect(can_move({ start: 1, end: 2 })).toBe(true);
        // Appended rows stay where Append put them.
        expect(can_move({ start: 3, end: 4 })).toBe(false);
        expect(can_move({ start: 4, end: 4 })).toBe(false);
        // Over the column header, which is above every body row.
        expect(propose({ start: 1, end: 2 }, -1)).toBe(false);
        expect(propose({ start: 1, end: 2 }, 0)).toBe(true);
        // Inside or after the band resolves to just before it.
        expect(propose({ start: 1, end: 2 }, 5)).toBe(true);
        const on_row_moved = grid_mock.props!.onRowMoved as (rows: Block, before: number) => void;
        await act(async () => on_row_moved({ start: 1, end: 2 }, 5));
        expect(pending.snapshot().rowLayout?.runs).toEqual([
            { kind: 'source', start: 0, count: 1 },
            { kind: 'source', start: 3, count: 1 },
            { kind: 'source', start: 1, count: 2 },
        ]);
        expect(pending.snapshot().appendedRows.map((row) => row.id)).toEqual(['band-a']);
        expect(announcement()).toBe('Moved 2 rows down');
        await vi.waitFor(() => expect(selected_rows()).toEqual([2, 3]));
        // Back to the top.
        await act(async () => on_row_moved({ start: 2, end: 3 }, 0));
        expect(pending.snapshot().rowLayout?.runs).toEqual([
            { kind: 'source', start: 1, count: 2 },
            { kind: 'source', start: 0, count: 1 },
            { kind: 'source', start: 3, count: 1 },
        ]);
        expect(announcement()).toBe('Moved 2 rows up');
        await vi.waitFor(() => expect(selected_rows()).toEqual([0, 1]));
    });

    it('proposes drops by the block’s runs, and lists its rows only to move them', async () => {
        const { pending } = await render_moves();
        type Block = { start: number; end: number };
        const propose = grid_mock.props!.onRowProposeMove as (rows: Block, before: number) => boolean;
        const on_row_moved = grid_mock.props!.onRowMoved as (rows: Block, before: number) => void;
        move_work.identity_reads = 0;
        move_work.row_probes = 0;
        expect(propose({ start: 1, end: 2 }, 0)).toBe(true);
        expect(propose({ start: 1, end: 2 }, 4)).toBe(true);
        // A drop where the block already is changes nothing, and may still land.
        expect(propose({ start: 1, end: 2 }, 1)).toBe(true);
        expect(propose({ start: 1, end: 2 }, 3)).toBe(true);
        expect(move_work.row_probes).toBe(4);
        expect(move_work.identity_reads).toBe(0);
        await act(async () => on_row_moved({ start: 1, end: 2 }, 0));
        expect(move_work.identity_reads).toBe(1);
        expect(pending.snapshot().rowLayout?.runs).toEqual([
            { kind: 'source', start: 1, count: 2 },
            { kind: 'source', start: 0, count: 1 },
            { kind: 'source', start: 3, count: 1 },
        ]);
    });

    it('decides the row menu’s Move items without listing the rows, and lists them for the move', async () => {
        const { pending } = await render_moves();
        await select_rows([1, 2]);
        move_work.identity_reads = 0;
        move_work.row_probes = 0;
        await open_row_menu(2);
        expect(menu_item('Move rows up')?.getAttribute('aria-disabled')).toBeNull();
        expect(move_work.row_probes).toBeGreaterThan(0);
        expect(move_work.identity_reads).toBe(0);
        await act(async () => menu_item('Move rows up')!.click());
        expect(move_work.identity_reads).toBe(1);
        expect(pending.snapshot().rowLayout?.runs?.[0]).toEqual({ kind: 'source', start: 1, count: 2 });
    });

    it('opens the cell menu without planning a Move on either axis', async () => {
        await render_moves();
        await select_rows([]);
        move_work.row_probes = 0;
        move_work.column_moves = 0;
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([1, 1], {
            preventDefault: vi.fn(),
            bounds: { x: 140, y: 48, width: 100, height: 24 },
            localEventX: 10,
            localEventY: 10,
        }));
        expect(menu_item('Insert row above')).toBeDefined();
        expect(menu_item('Move rows up')).toBeUndefined();
        expect(move_work.row_probes).toBe(0);
        expect(move_work.column_moves).toBe(0);
    });

    describe('loading rows a move brought on screen', () => {
        // Ten source rows; source row 9 is moved to the top, so display rows
        // 0-2 show source-display rows 9, 0, and 1.
        const render_moved = async (overrides: Partial<GridShellProps> = {}) => {
            const pending = create_pending_row_store({ session_id: 'session' });
            await render_grid(structure_props({
                row_count: 10,
                sheet_meta: { ...props().sheet_meta, rowCount: 10, sourceRowCount: 10 },
                structural_support: { ...supported, basis: { ...basis, sourceRowCount: 10 } },
                edit_session: create_edit_session_store({ session_id: 'session' }),
                pending_row_store: pending,
                ...overrides,
            }));
            const on_row_moved = grid_mock.props!.onRowMoved as (rows: { start: number; end: number }, before: number) => void;
            await act(async () => on_row_moved({ start: 9, end: 9 }, 0));
            expect(pending.snapshot().rowLayout?.runs).toEqual([
                { kind: 'source', start: 9, count: 1 },
                { kind: 'source', start: 0, count: 9 },
            ]);
        };

        it('loads the source rows behind the visible rows, not the span between them', async () => {
            await render_moved();
            grid_mock.ensure_rows.mockClear();
            grid_mock.ensure_row_intervals.mockClear();
            const on_visible = grid_mock.props!.onVisibleRegionChanged as (range: Record<string, number>) => void;
            await act(async () => on_visible({ x: 0, y: 0, width: 2, height: 3 }));
            expect(grid_mock.ensure_row_intervals).toHaveBeenLastCalledWith([
                { start: 0, end: 1 },
                { start: 9, end: 9 },
            ]);
            expect(grid_mock.ensure_rows).not.toHaveBeenCalled();
        });

        it('loads and pins the source rows behind a capped whole-sheet copy', async () => {
            const write_text = vi.fn(async (_text: string) => {});
            Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: { writeText: write_text },
            });
            const grid_actions_ref = React.createRef<
                import('../webview/grid-shell').GridActionsHandle | null
            >() as React.MutableRefObject<import('../webview/grid-shell').GridActionsHandle | null>;
            // A 3-row copy cap: 32 MiB of source bytes at 10 MiB a row.
            await render_moved({
                sheet_meta: {
                    ...props().sheet_meta,
                    rowCount: 10,
                    sourceRowCount: 10,
                    estimatedRowBytes: 10 * 1024 * 1024,
                },
                grid_actions_ref,
            });
            grid_mock.ensure_rows_loaded.mockClear();
            grid_mock.pin_rows.mockClear();
            await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
            const loaded = grid_mock.ensure_rows_loaded.mock.calls.map(([start, end]) => [start, end]);
            expect(loaded).toEqual([[0, 1], [9, 9]]);
            expect(grid_mock.pin_rows.mock.calls.map(([start, end]) => [start, end])).toEqual([[0, 1], [9, 9]]);
            expect(grid_mock.unpin_rows).toHaveBeenCalledTimes(2);
            expect(write_text).toHaveBeenCalledTimes(1);
        });
    });

    it('refuses a drop at or above the Header Row', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        // Source row 0 is the promoted Header Row: display rows 0-2 are source rows 1-3.
        grid_mock.source_row_for_display = (display_row: number) => display_row + 1;
        await render_grid(structure_props({
            row_count: 3,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3,
                sourceRowCount: 4,
                excelFirstRowHeader: { active: true, sourceRow: 0 },
            } as GridShellProps['sheet_meta'],
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
        }));
        type Block = { start: number; end: number };
        const propose = grid_mock.props!.onRowProposeMove as (rows: Block, before: number) => boolean;
        const can_move = grid_mock.props!.canMoveRows as (rows: Block) => boolean;
        expect(can_move({ start: 1, end: 1 })).toBe(true);
        expect(propose({ start: 1, end: 1 }, -1)).toBe(false);
        expect(propose({ start: 1, end: 1 }, 0)).toBe(true);
    });
});

describe('columns: Insert, Delete, Restore, Move, rename, Pending Column cells, and drag', () => {
    const basis = {
        kind: 'delimited' as const,
        byteLength: 10,
        digest: 'digest',
        sourceRowCount: 2,
        sourceColumnCount: 3,
    };
    const supported = {
        rows: { supported: true as const },
        columns: { supported: true as const },
        basis,
    };
    const all_columns = {
        visible_to_source: [0, 1, 2],
        source_to_visible: [0, 1, 2],
        hidden_count: 0,
    };
    const menu_item = find_menu_item;
    const announcement = () =>
        document.querySelector('[data-testid="structure-announcement"]')?.textContent?.trim();
    const column_ids = () => (grid_mock.props!.columns as { id: string; title: string }[])
        .map((column) => `${column.id}=${column.title}`);
    const open_header_menu = async (display_column: number) => {
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(display_column, {
            preventDefault: vi.fn(),
            bounds: { x: 40 + 100 * display_column, y: 0, width: 100, height: 36 },
            localEventX: 10,
            localEventY: 10,
        }));
    };
    const select_columns = async (columns: number[]) => {
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact(columns), rows: compact([]) }));
    };
    const last_action = (history: HistoryStore) => {
        const undo = peek_history(history.snapshot(), 'undo');
        if (undo.kind !== 'available') throw new Error('nothing recorded');
        return undo.entry.action;
    };
    const render_columns = async (overrides: Partial<GridShellProps> = {}) => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const history = create_history_store();
        const settle = vi.fn();
        const on_insert_columns = vi.fn(async (request: { count: number }) => ({
            columnIds: Array.from({ length: request.count }, (_, index) => `c${index + 1}`),
            structuralBasis: basis,
            settle,
        }));
        const initial = props({
            sheet_meta: { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 },
            row_count: 2,
            column_projection: all_columns,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            transform_sections: true,
            structural_support: supported,
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: history,
            on_insert_columns,
            ...overrides,
        });
        const GridShell = await render_grid(initial);
        const rerender = async (next: Partial<GridShellProps>) => {
            await act(async () => {
                root!.render(React.createElement(GridShell, { ...initial, ...next }));
            });
        };
        return { pending, history, settle, on_insert_columns, rerender };
    };
    const insert_right_of_first = async () => {
        await open_header_menu(0);
        expect(menu_button_labels()).toEqual(expect.arrayContaining(['Insert›', 'Delete column', 'Move›']));
        await act(async () => menu_item('Insert column right')!.click());
    };

    it('enables the items of a menu opened before the session it acquired arrived', async () => {
        const { rerender } = await render_columns({
            editing_session_held: false,
            edit_session_id: undefined,
            on_request_edit_session: vi.fn(async () => true),
        });
        await open_header_menu(0);
        expect(menu_item('Insert column right')!.getAttribute('aria-disabled')).toBe('true');

        // The one render the grant causes; nothing renders the menu again after it.
        await rerender({ editing_session_held: true, edit_session_id: 'session', on_request_edit_session: undefined });

        expect(menu_item('Insert column right')!.getAttribute('aria-disabled')).not.toBe('true');
    });

    it('keeps a column menu\'s editing items listed, disabled, while a view request is in flight', async () => {
        const { on_insert_columns, rerender } = await render_columns();
        await open_header_menu(0);
        expect(menu_item('Insert column right')!.getAttribute('aria-disabled')).not.toBe('true');
        const settled = menu_button_labels();
        expect(settled).toEqual(expect.arrayContaining(['Insert column right', 'Delete column']));

        // This window's own sort, hide, or column change goes out with the menu open.
        await rerender({ view_request_in_flight: true });

        expect(menu_button_labels()).toEqual(settled);
        const held = menu_item('Insert column right')!;
        expect(held.getAttribute('aria-disabled')).toBe('true');
        await act(async () => held.click());
        expect(on_insert_columns).not.toHaveBeenCalled();
    });

    it('inserts a named Pending Column through host admission, keyed by its identity', async () => {
        const { pending, history, settle, on_insert_columns } = await render_columns();
        await insert_right_of_first();
        expect(on_insert_columns).toHaveBeenCalledWith({
            anchor: { kind: 'source', sourceColumn: 0 }, side: 'after', count: 1,
        });
        expect(settle).toHaveBeenCalledWith(true);
        expect(pending.snapshot().pendingColumns).toMatchObject([{ id: 'c1', header: 'New column', format: { kind: 'none' } }]);
        expect(pending.snapshot().structuralBasis).toEqual(basis);
        expect(column_ids()).toEqual(['s:0=A name', 'p:c1=New column', 's:1=B name', 's:2=C name']);
        expect(last_action(history).label).toBe('Insert column');
        const label = grid_mock.props!.getColumnAccessibilityLabel as (column: number) => string | undefined;
        expect(label(1)).toBe('Column B, inserted');
        expect(label(0)).toBeUndefined();
        // Focus lands on the first new cell, by polling.
        await vi.waitFor(() => expect(
            (grid_mock.props!.gridSelection as { current?: { cell: [number, number] } }).current?.cell,
        ).toEqual([1, 0]));
    });

    it('keeps an inserted column as one undoable step when App settling it throws, and reports the error', async () => {
        const failure = new Error('settle failed');
        const settled: boolean[] = [];
        const { pending, history } = await render_columns({
            on_insert_columns: vi.fn(async () => ({
                columnIds: ['c1'],
                structuralBasis: basis,
                settle: (accepted: boolean) => {
                    settled.push(accepted);
                    if (accepted) throw failure;
                },
            })) as never,
        });
        const before = pending.snapshot();
        const reported = await (async () => {
            const collected: unknown[] = [];
            const real_queue = globalThis.queueMicrotask;
            const queue = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) => {
                real_queue(() => {
                    try {
                        callback();
                    } catch (error) {
                        collected.push(error);
                    }
                });
            });
            try {
                await insert_right_of_first();
                await vi.waitUntil(() => settled.length > 0 && collected.length > 0);
            } finally {
                queue.mockRestore();
            }
            return collected;
        })();

        await vi.waitFor(() => expect(reported).toEqual([failure]));
        expect(settled).toEqual([true]);
        expect(pending.snapshot().pendingColumns?.map((column) => column.id)).toEqual(['c1']);
        expect(history.snapshot().undoStack).toHaveLength(1);
        expect(last_action(history).label).toBe('Insert column');
        // That one Undo takes the column back out.
        const undo = plan_pending_row_history_replay(last_action(history), 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(`no undo: ${undo.kind}`);
        expect(undo.plans[0]!.next.pendingColumns ?? []).toEqual(before.pendingColumns ?? []);
        expect(undo.plans[0]!.next.columnLayout).toEqual(before.columnLayout);
    });

    it('undoes a Pending Column delete made while a paste waits with new rows, once the paste rolls them back', async () => {
        const on_append_rows = vi.fn(async (count: number): Promise<AppendRowsAdmission> => ({
            rowIds: Array.from({ length: count }, (_, index) => `paste-row-${index}`),
            formatTemplate: { id: 'plain', format: { kind: 'none' } },
            appendBasis: {
                sourceRowCount: 2,
                provisionalStartRow: 2,
                columnCount: 3,
                schemaFingerprint: 'schema',
            },
            settle: vi.fn(),
        }));
        const { pending, history } = await render_columns({ on_append_rows });
        await insert_right_of_first();
        expect(pending.snapshot().pendingColumns?.map((column) => column.id)).toEqual(['c1']);
        const before_paste = pending.snapshot();

        // A paste's two new rows are in, and it waits to write.
        const admit_for_paste = grid_mock.props!.onPasteRowsNeeded as (
            count: number,
            topology_key: unknown,
        ) => Promise<false | { readonly rollback: () => void }>;
        let admission: false | { readonly rollback: () => void } | undefined;
        // Outside act: the admission waits for the grid to render its rows.
        void admit_for_paste(2, grid_mock.props!.pasteTopologyKey).then((result) => { admission = result; });
        await vi.waitFor(async () => {
            await act(async () => {});
            expect(admission).toBeDefined();
        });
        expect(admission).not.toBe(false);
        expect(pending.snapshot().appendedRows.map((row) => row.id)).toEqual(['paste-row-0', 'paste-row-1']);

        // The column is deleted meanwhile: taken, as it names none of the
        // paste's rows (they are blank until the paste writes).
        await open_header_menu(1);
        await act(async () => menu_item('Delete column')!.click());
        expect(pending.snapshot().pendingColumns ?? []).toEqual([]);
        expect(last_action(history).label).toBe('Delete column');

        // The paste stops on the change and rolls its rows back, as Glide does.
        await act(async () => { (admission as { readonly rollback: () => void }).rollback(); });
        expect(pending.snapshot().appendedRows).toEqual([]);

        // The delete's Undo restores the column, and only the column.
        const undo = plan_pending_row_history_replay(last_action(history), 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(`no undo: ${undo.kind}`);
        expect(undo.plans[0]!.next.pendingColumns?.map((column) => column.id)).toEqual(['c1']);
        expect(undo.plans[0]!.next.appendedRows).toEqual([]);
        expect(undo.plans[0]!.next.columnLayout).toEqual(before_paste.columnLayout);
    });

    it('cancels an insert whose anchor was deleted while the host answered', async () => {
        let release!: () => void;
        const { pending, settle } = await render_columns({
            on_insert_columns: vi.fn(() => new Promise((resolve) => {
                release = () => resolve({ columnIds: ['c1'], structuralBasis: basis, settle });
            })) as never,
        });
        await insert_right_of_first();
        await open_header_menu(0);
        await act(async () => menu_item('Delete column')!.click());
        await act(async () => release());
        await vi.waitFor(() => expect(settle).toHaveBeenCalledWith(false));
        expect(pending.snapshot().pendingColumns ?? []).toEqual([]);
        expect(announcement()).toBe('Insert canceled because its column was removed.');
    });

    it('edits a Pending Column cell as its own undoable action, keyed by row identity', async () => {
        const { pending, history } = await render_columns();
        await insert_right_of_first();
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => {
            allowOverlay?: boolean;
            data?: unknown;
            themeOverride?: { bgCell?: string };
        };
        expect(get_cell_content([1, 0]).allowOverlay).toBe(true);
        expect(get_cell_content([1, 0]).themeOverride?.bgCell).toBe('#81b88b@0.12');
        await act(async () => edit_one(grid_mock.props!.onCellsEdited)([1, 1], { kind: 'text', data: 'Spain' }));
        expect(pending.snapshot().pendingColumns?.[0]?.cells).toEqual({
            's:1': { value: 'Spain', valueEditOrder: expect.any(Number) },
        });
        const action = last_action(history);
        expect(action.label).toBe('Edit cell');
        expect(action.changes.map((change) => change.kind)).toEqual(['columnLayout']);
        const get_after = grid_mock.props!.getCellContent as (cell: [number, number]) => { data?: unknown };
        expect(JSON.stringify(get_after([1, 1]))).toContain('Spain');
    });

    it('records a paste across source and Pending Columns as one action', async () => {
        const { pending, history } = await render_columns();
        await insert_right_of_first();
        const paste = grid_mock.props!.onCellsEdited as (
            items: readonly { location: [number, number]; value: { kind: string; data: string } }[],
            source: string,
        ) => unknown;
        await act(async () => paste([
            { location: [0, 0], value: { kind: 'text', data: 'left' } },
            { location: [1, 0], value: { kind: 'text', data: 'new' } },
            { location: [2, 0], value: { kind: 'text', data: 'right' } },
        ], 'paste'));
        expect(pending.snapshot().pendingColumns?.[0]?.cells['s:0']?.value).toBe('new');
        const action = last_action(history);
        expect(action.label).toBe('Paste');
        expect(action.changes.map((change) => change.kind).sort()).toEqual(['cell', 'cell', 'columnLayout']);
        const undo = plan_pending_row_history_replay(action, 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(undo.kind);
        expect(undo.plans[0]!.next.pendingColumns?.[0]?.cells).toEqual({});
    });

    it('records rows a Pending Column paste admitted below the sheet in the same action', async () => {
        const on_append_rows = vi.fn(async () => ({
            rowIds: ['host-row-1'],
            formatTemplate: { id: 'plain', format: { kind: 'none' as const } },
            appendBasis: { sourceRowCount: 2, provisionalStartRow: 2, columnCount: 3, schemaFingerprint: 'schema' },
            settle: vi.fn(),
        }));
        const { pending, history } = await render_columns({ on_append_rows });
        await insert_right_of_first();
        const admit_for_paste = grid_mock.props!.onPasteRowsNeeded as (
            count: number,
            topology_key: unknown,
        ) => Promise<unknown>;
        let admitted: unknown;
        void admit_for_paste(1, grid_mock.props!.pasteTopologyKey).then((result) => { admitted = result; });
        // The admission polls for the grid to project its rows; let React render.
        await vi.waitFor(async () => {
            await act(async () => {});
            expect(admitted).toBeDefined();
        });
        expect(admitted).not.toBe(false);
        const paste = grid_mock.props!.onCellsEdited as (
            items: readonly { location: [number, number]; value: { kind: string; data: string } }[],
            source: string,
        ) => unknown;
        await act(async () => paste([
            { location: [1, 1], value: { kind: 'text', data: 'second' } },
            { location: [1, 2], value: { kind: 'text', data: 'below' } },
        ], 'paste'));
        expect(pending.snapshot().pendingColumns?.[0]?.cells).toMatchObject({
            's:1': { value: 'second' },
            'p:host-row-1': { value: 'below' },
        });
        const action = last_action(history);
        expect(action.label).toBe('Paste');
        // The admitted row, its column cell, then the append basis it advanced.
        expect(action.changes.map((change) => change.kind)).toEqual(['rowAppend', 'columnLayout', 'pendingRows']);
        const undo = plan_pending_row_history_replay(action, 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(undo.kind);
        expect(undo.plans[0]!.next.appendedRows).toEqual([]);
        expect(undo.plans[0]!.next.pendingColumns?.[0]?.cells).toEqual({});
        const redo = plan_pending_row_history_replay(action, 'redo', () => undo.plans[0]!.next);
        if (redo.kind !== 'plan') throw new Error(redo.kind);
        expect(redo.plans[0]!.next).toEqual(pending.snapshot());
        // The paste consumed its admission: the next edit records only itself.
        await act(async () => edit_one(grid_mock.props!.onCellsEdited)([1, 0], { kind: 'text', data: 'later' }));
        expect(last_action(history).changes.map((change) => change.kind)).toEqual(['columnLayout']);
    });

    it('undoes and redoes a paste that clears a source formula conflict and fills a Pending Column', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        expect(pending.install({ session_id: 'session' }, {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [{
                reason: 'ambiguousPendingFormula',
                pendingRowIds: [],
                tailRemovalIds: [],
                formulaCells: [{ rowIdentity: { kind: 'source', sourceRow: 0 }, sourceColumn: 0 }],
            }],
        })).toBe(true);
        const { history } = await render_columns({ pending_row_store: pending });
        await insert_right_of_first();
        const paste = grid_mock.props!.onCellsEdited as (
            items: readonly { location: [number, number]; value: { kind: string; data: string } }[],
            source: string,
        ) => unknown;
        await act(async () => paste([
            { location: [0, 0], value: { kind: 'text', data: 'resolved' } },
            { location: [1, 0], value: { kind: 'text', data: 'new' } },
        ], 'paste'));
        expect(pending.snapshot().conflicts).toEqual([]);
        const action = last_action(history);
        expect(action.changes.map((change) => change.kind).sort()).toEqual(['cell', 'columnLayout', 'pendingRows']);
        const undo = plan_pending_row_history_replay(action, 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(undo.kind);
        expect(undo.plans[0]!.next.conflicts).toHaveLength(1);
        expect(undo.plans[0]!.next.pendingColumns?.[0]?.cells).toEqual({});
        const redo = plan_pending_row_history_replay(action, 'redo', () => undo.plans[0]!.next);
        if (redo.kind !== 'plan') throw new Error(redo.kind);
        expect(redo.plans[0]!.next).toEqual(pending.snapshot());
    });

    const copy_pending_column = async (write_text: ReturnType<typeof vi.fn>) => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        await open_header_menu(1);
        await act(async () => menu_item('Copy column')!.click());
    };
    const xlsx_basis = {
        kind: 'xlsx' as const,
        worksheetPartDigest: 'w',
        sharedStringsDigest: null,
        stylesDigest: null,
        workbookDigest: 'b',
        sourceRowCount: 2,
        sourceColumnCount: 3,
    };
    const with_pending_column = (
        cells: Record<string, PendingRowCell>,
        structural_basis: StructuralBasis = basis,
        format: PendingColumn['format'] = { kind: 'default' },
    ) => {
        const pending = create_pending_row_store({ session_id: 'session' });
        expect(pending.install({ session_id: 'session' }, {
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
            columnLayout: {
                columns: [{ kind: 'source', sourceColumn: 0 }, { kind: 'pending', pendingColumnId: 'c1' }, { kind: 'source', sourceColumn: 1 }, { kind: 'source', sourceColumn: 2 }],
                removedSourceColumns: [],
                discardedPendingColumns: [],
            },
            pendingColumns: [{ id: 'c1', header: 'New', cells, format, createdOrder: 1 }],
            structuralBasis: structural_basis,
        })).toBe(true);
        return pending;
    };

    it('copies a Pending Column formula as its anchors render, as the grid shows it', async () => {
        // `=A1` committed against source column 1 (then B); the new column
        // has since put it at C.
        const pending = with_pending_column({ 's:1': {
            value: '=A1',
            formulaAnchors: { references: [{
                start: 1,
                end: 3,
                corners: [{
                    row: { kind: 'identity', row: { kind: 'source', sourceRow: 0 } },
                    column: { kind: 'identity', column: { kind: 'source', sourceColumn: 1 } },
                }],
            }] },
        } }, xlsx_basis);
        await render_columns({
            pending_row_store: pending,
            edit_syntax: 'markdown',
            structural_support: { ...supported, basis: xlsx_basis },
            formula_anchor_workbook: webview_formula_workbook(true, [props().sheet_meta], () => pending.snapshot()),
        });
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => { data?: unknown };
        expect(JSON.stringify(get_cell_content([1, 1]))).toContain('=C1');
        const write_text = vi.fn(async (_text: string) => {});
        await copy_pending_column(write_text);
        expect(write_text).toHaveBeenCalledWith('New\n\n=C1');
    });

    it('reopens a styled Pending Column cell with its markup, so an untouched commit keeps the runs', async () => {
        const pending = with_pending_column({ 's:1': {
            value: 'bold',
            valueRuns: { runs: [{ text: 'bold', style: { bold: true } }] },
        } }, xlsx_basis);
        await render_columns({
            pending_row_store: pending,
            edit_syntax: 'markdown',
            structural_support: { ...supported, basis: xlsx_basis },
        });
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => {
            data?: string | { edit_value?: string };
            displayData?: string;
        };
        // The editor opens with the markup; the cell shows the plain text.
        const opened = get_cell_content([1, 1]);
        expect(typeof opened.data === 'string' ? opened.data : opened.data?.edit_value).toBe('**bold**');
        const close_overlay = await open_tracking_overlay([1, 1], '**bold**');
        try {
            await act(async () => edit_one(grid_mock.props!.onCellsEdited)([1, 1], { kind: 'text', data: '**bold**' }));
        } finally {
            await close_overlay();
        }
        expect(pending.snapshot().pendingColumns?.[0]?.cells['s:1']).toMatchObject({
            value: 'bold',
            valueRuns: { runs: [{ text: 'bold', style: { bold: true } }] },
        });
    });

    it('shows a Pending Column formula\'s calculated result, and the formula in its editor', async () => {
        const pending = with_pending_column({ 's:1': { value: '=1+1' } }, xlsx_basis);
        const sheet_meta = { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 };
        const formula_anchor_workbook = webview_formula_workbook(true, [sheet_meta], () => pending.snapshot());
        await render_columns({
            pending_row_store: pending,
            edit_syntax: 'markdown',
            structural_support: { ...supported, basis: xlsx_basis },
            formula_anchor_workbook,
            formula_results: new Map([['1:1', '2']]),
        });
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => {
            displayData?: string;
            data?: { edit_value?: string; display_data?: string };
        };
        const cell = get_cell_content([1, 1]);
        expect(JSON.stringify(cell)).toContain('"2"');
        expect(cell.data?.edit_value ?? (cell as { copyData?: string }).copyData).toBe('=1+1');
    });

    it('shows a Pending Column number through the number format Save gives its cell', async () => {
        // Save styles each cell like the same row's cell in the column it
        // inherits from: source row 1's A has 0.00, source row 0's has none.
        grid_mock.get_row.mockImplementation((row?: number) => [
            {
                raw: '1', formatted: row === 1 ? '1.00' : '1', bold: false, italic: false, rawType: 'number',
                ...(row === 1 ? { numberFormat: { code: '0.00' } } : {}),
            },
            { raw: 'b', formatted: 'b', bold: false, italic: false },
            { raw: 'c', formatted: 'c', bold: false, italic: false },
        ] as any);
        const formulas = { 's:0': { value: '=19/9' }, 's:1': { value: '=19/9' } };
        const pending = with_pending_column(formulas, xlsx_basis, { kind: 'source', sourceColumn: 0 });
        const sheet_meta = { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 };
        const shown = {
            pending_row_store: pending,
            edit_syntax: 'markdown' as const,
            show_formatting: true,
            structural_support: { ...supported, basis: xlsx_basis },
            formula_anchor_workbook: webview_formula_workbook(true, [sheet_meta], () => pending.snapshot()),
            formula_results: new Map([['0:1', '2.11111111111111'], ['1:1', '2.11111111111111']]),
        };
        const { rerender } = await render_columns(shown);
        const painted = (row: number) => {
            const content = (grid_mock.props!.getCellContent as (cell: [number, number]) => {
                displayData?: string;
                data?: string | { lines: Array<Array<{ text: string }>> };
            })([1, row]);
            return typeof content.data === 'object'
                ? content.data.lines.flat().map((part) => part.text).join('')
                : content.displayData;
        };
        expect(painted(0)).toBe('2.111111111');
        expect(painted(1)).toBe('2.11');

        // A typed number takes the format too; with none it shows as typed,
        // as a source cell's edit does.
        await act(async () => {
            const before = pending.snapshot();
            const staged = pending.stage_replace('session', before, {
                ...before,
                pendingColumns: [{
                    ...before.pendingColumns![0]!,
                    cells: { 's:0': { value: '0.125' }, 's:1': { value: '0.125' } },
                }],
            });
            staged!.commit();
            staged!.notify();
        });
        await rerender({ ...shown, formula_results: new Map() });
        expect(painted(0)).toBe('0.125');
        expect(painted(1)).toBe('0.13');

        // Formatting off shows values.
        await rerender({ ...shown, formula_results: new Map(), show_formatting: false });
        expect(painted(1)).toBe('0.125');
    });

    it('auto-fits a Pending Column formula by its calculated result', async () => {
        const canvas_context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue({
                font: '',
                measureText: (text: string) => ({ width: text.length * 7 }),
            } as unknown as CanvasRenderingContext2D);
        onTestFinished(() => canvas_context.mockRestore());
        const pending = with_pending_column({ 's:1': { value: '=REPT("x",60)' } }, xlsx_basis);
        const sheet_meta = { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 };
        const formula_anchor_workbook = webview_formula_workbook(true, [sheet_meta], () => pending.snapshot());
        const pending_auto_fit_ref: { current: (() => Record<string, number>) | null } = { current: null };
        const { rerender } = await render_columns({
            pending_row_store: pending,
            edit_syntax: 'markdown',
            structural_support: { ...supported, basis: xlsx_basis },
            formula_anchor_workbook,
            formula_results: new Map(),
            pending_auto_fit_ref,
        });
        // No result yet: the formula text is what there is to measure.
        const before_result = pending_auto_fit_ref.current!()['c1']!;
        await rerender({ formula_results: new Map([['1:1', 'x'.repeat(60)]]) });
        const with_result = pending_auto_fit_ref.current!()['c1']!;
        expect(with_result).toBeGreaterThan(before_result);
        expect(with_result).toBeGreaterThanOrEqual(60 * 7);
    });

    it('auto-fits a Pending Column by the text its cells paint, not the raw result', async () => {
        const canvas_context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
            .mockReturnValue({
                font: '',
                measureText: (text: string) => ({ width: text.length * 7 }),
            } as unknown as CanvasRenderingContext2D);
        onTestFinished(() => canvas_context.mockRestore());
        // Row 1's A has 0%, which the Pending Column copies; row 0's has none.
        grid_mock.get_row.mockImplementation((row?: number) => [
            {
                raw: '1', formatted: row === 1 ? '100%' : '1', bold: false, italic: false, rawType: 'number',
                ...(row === 1 ? { numberFormat: { code: '0%' } } : {}),
            },
            { raw: 'b', formatted: 'b', bold: false, italic: false },
            { raw: 'c', formatted: 'c', bold: false, italic: false },
        ] as any);
        const pending = with_pending_column(
            { 's:0': { value: '=19/9' }, 's:1': { value: '=19/9' } },
            xlsx_basis,
            { kind: 'source', sourceColumn: 0 },
        );
        const sheet_meta = { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 };
        const pending_auto_fit_ref: { current: (() => Record<string, number>) | null } = { current: null };
        const shown = {
            pending_row_store: pending,
            edit_syntax: 'markdown' as const,
            show_formatting: true,
            structural_support: { ...supported, basis: xlsx_basis },
            formula_anchor_workbook: webview_formula_workbook(true, [sheet_meta], () => pending.snapshot()),
            formula_results: new Map([['0:1', '2.11111111111111'], ['1:1', '2.11111111111111']]),
            pending_auto_fit_ref,
        };
        const { rerender } = await render_columns(shown);
        // Painted 2.111111111 and 211%; the raw result is 2.11111111111111.
        expect(pending_auto_fit_ref.current!()['c1']).toBe('2.111111111'.length * 7 + 16);

        // A typed number fits as it paints too: 1E+15, not 1000000000000000.
        await act(async () => {
            const before = pending.snapshot();
            const staged = pending.stage_replace('session', before, {
                ...before,
                pendingColumns: [{ ...before.pendingColumns![0]!, cells: { 's:0': { value: '1000000000000000' } } }],
            });
            staged!.commit();
            staged!.notify();
        });
        await rerender({ ...shown, formula_results: new Map() });
        expect(pending_auto_fit_ref.current!()['c1']).toBe('1E+15'.length * 7 + 16);
    });

    it('goes to a Pending Column cell on a source row that has not loaded, loading it first', async () => {
        // Source row 1's page is not resident until the load.
        grid_mock.source_row_for_display = (display_row: number) => (display_row === 1 ? undefined : display_row);
        grid_mock.ensure_rows_loaded.mockImplementation(async () => {
            grid_mock.source_row_for_display = null;
            return true;
        });
        const on_cell_focus_applied = vi.fn();
        await render_columns({
            pending_row_store: with_pending_column({}),
            on_cell_focus_applied,
            cell_focus: {
                sequence: 1,
                sheetIndex: 0,
                row: { kind: 'source', sourceRow: 1 },
                column: { kind: 'pending', pendingColumnId: 'c1' },
            },
        });
        await vi.waitFor(() => expect(on_cell_focus_applied).toHaveBeenCalledWith(1, true));
        expect(grid_mock.ensure_rows_loaded).toHaveBeenCalled();
        expect((grid_mock.props!.gridSelection as { current?: { cell: [number, number] } }).current?.cell)
            .toEqual([1, 1]);
    });

    it('goes to a Pending Column by identity when it moves, or nowhere when it goes, while its row loads', async () => {
        for (const outcome of ['moved', 'removed'] as const) {
            grid_mock.source_row_for_display = (display_row: number) => (display_row === 1 ? undefined : display_row);
            let finish_load: (loaded: boolean) => void = () => {};
            grid_mock.ensure_rows_loaded.mockImplementation(() => new Promise<boolean>((resolve) => {
                finish_load = resolve;
            }));
            const pending = with_pending_column({});
            const on_cell_focus_applied = vi.fn();
            await render_columns({
                pending_row_store: pending,
                on_cell_focus_applied,
                cell_focus: {
                    sequence: 1,
                    sheetIndex: 0,
                    row: { kind: 'source', sourceRow: 1 },
                    column: { kind: 'pending', pendingColumnId: 'c1' },
                },
            });
            expect(grid_mock.ensure_rows_loaded).toHaveBeenCalled();
            const caret = () => (grid_mock.props!.gridSelection as { current?: { cell: [number, number] } }).current?.cell;
            const caret_before = caret();
            // While the row loads, the Pending Column moves to the end, or goes.
            await act(async () => {
                const before = pending.snapshot();
                const columns = outcome === 'moved'
                    ? [{ kind: 'source' as const, sourceColumn: 0 }, { kind: 'source' as const, sourceColumn: 1 },
                        { kind: 'source' as const, sourceColumn: 2 }, { kind: 'pending' as const, pendingColumnId: 'c1' }]
                    : [{ kind: 'source' as const, sourceColumn: 0 }, { kind: 'source' as const, sourceColumn: 1 },
                        { kind: 'source' as const, sourceColumn: 2 }];
                const staged = pending.stage_replace('session', before, {
                    ...before,
                    columnLayout: { ...before.columnLayout!, columns },
                    ...(outcome === 'removed' ? { pendingColumns: [] } : {}),
                });
                staged!.commit();
                staged!.notify();
            });
            grid_mock.source_row_for_display = null;
            await act(async () => { finish_load(true); });
            if (outcome === 'moved') {
                await vi.waitFor(() => expect(on_cell_focus_applied).toHaveBeenCalledWith(1, true));
                expect(caret()).toEqual([3, 1]);
            } else {
                await vi.waitFor(() => expect(on_cell_focus_applied).toHaveBeenCalledWith(1, false));
                expect(caret()).toEqual(caret_before);
            }
            act(() => root?.unmount());
            root = null;
        }
    });

    it('repaints a Pending Column formula when its result arrives', async () => {
        const pending = with_pending_column({ 's:1': { value: '=1+1' } }, xlsx_basis);
        const sheet_meta = { ...props().sheet_meta, rowCount: 2, sourceRowCount: 2 };
        const { rerender } = await render_columns({
            pending_row_store: pending,
            edit_syntax: 'markdown',
            structural_support: { ...supported, basis: xlsx_basis },
            formula_anchor_workbook: webview_formula_workbook(true, [sheet_meta], () => pending.snapshot()),
            formula_results: new Map(),
        });
        const on_visible_region_changed = grid_mock.props!.onVisibleRegionChanged as
            (region: { x: number; y: number; width: number; height: number }) => void;
        act(() => on_visible_region_changed({ x: 0, y: 0, width: 4, height: 2 }));
        grid_mock.update_cells.mockClear();
        await rerender({ formula_results: new Map([['1:1', '2']]) });
        const damaged = grid_mock.update_cells.mock.calls.flatMap(([cells]) =>
            (cells as { cell: [number, number] }[]).map(({ cell }) => cell.join(',')));
        expect(damaged).toContain('1,1');
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => unknown;
        expect(JSON.stringify(get_cell_content([1, 1]))).toContain('"2"');
    });

    it('copies the sheet with an open Pending Column editor\'s uncommitted text', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        const pending = with_pending_column({ 's:1': { value: 'stored' } });
        type GridActionsHandle = import('../webview/grid-shell').GridActionsHandle;
        const grid_actions_ref = React.createRef<GridActionsHandle | null>() as
            React.MutableRefObject<GridActionsHandle | null>;
        await render_columns({ pending_row_store: pending, grid_actions_ref });
        const close_overlay = await open_tracking_overlay([1, 1], 'typed, not committed');
        try {
            await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
        } finally {
            await close_overlay();
        }
        const copied = String(write_text.mock.calls.at(-1)?.[0]);
        expect(copied).toContain('typed, not committed');
        expect(copied).not.toContain('stored');
    });

    it('finds text in a Pending Column cell', async () => {
        const pending = with_pending_column({ 's:1': { value: 'Spain' } });
        type GridActionsHandle = import('../webview/grid-shell').GridActionsHandle;
        const grid_actions_ref = React.createRef<GridActionsHandle | null>() as
            React.MutableRefObject<GridActionsHandle | null>;
        await render_columns({ pending_row_store: pending, grid_actions_ref });
        answer_find_requests(2);
        let result: Awaited<ReturnType<GridActionsHandle['find']>> | undefined;
        await act(async () => {
            result = await grid_actions_ref.current!.find('spain', 1, true);
        });
        expect(result).toMatchObject({ kind: 'match', position: { column: 1, row: 1 } });
    });

    it('copies a Pending Column cell on a row above a promoted Header Row by its fixed-row key', async () => {
        // Header Row is source row 1: display row 0 is source row 0, above it.
        grid_mock.source_row_for_display = (row) => (row === 0 ? 0 : row + 1);
        try {
            const pending = with_pending_column({ 'f:0': { value: 'above' }, 's:2': { value: 'body' } });
            await render_columns({
                pending_row_store: pending,
                sheet_meta: {
                    ...props().sheet_meta,
                    rowCount: 2,
                    sourceRowCount: 3,
                    excelFirstRowHeader: { mode: 'on', detected: false, active: true, available: true, sourceRow: 1 },
                },
            });
            const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => { data?: unknown };
            expect(JSON.stringify(get_cell_content([1, 0]))).toContain('above');
            const write_text = vi.fn(async (_text: string) => {});
            await copy_pending_column(write_text);
            expect(write_text).toHaveBeenCalledWith('New\nabove\nbody');
        } finally {
            grid_mock.source_row_for_display = null;
        }
    });

    it('changes the paste topology key when Pending Columns trade places', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        const layout = (ids: readonly string[]) => ({
            columns: [
                { kind: 'source' as const, sourceColumn: 0 },
                ...ids.map((pendingColumnId) => ({ kind: 'pending' as const, pendingColumnId })),
                { kind: 'source' as const, sourceColumn: 1 },
                { kind: 'source' as const, sourceColumn: 2 },
            ],
            removedSourceColumns: [],
            discardedPendingColumns: [],
        });
        const state = (ids: readonly string[]) => ({
            formatTemplates: [],
            appendedRows: [],
            tailRemovals: [],
            conflicts: [],
            columnLayout: layout(ids),
            pendingColumns: ['c1', 'c2'].map((id, index) => ({
                id, header: id, cells: {}, format: { kind: 'none' as const }, createdOrder: index + 1,
            })),
            structuralBasis: basis,
        });
        expect(pending.install({ session_id: 'session' }, state(['c1', 'c2']))).toBe(true);
        await render_columns({ pending_row_store: pending });
        const before = grid_mock.props!.pasteTopologyKey;
        await act(async () => {
            const staged = pending.stage_replace('session', pending.snapshot(), own_pending_structural_changes(state(['c2', 'c1'])));
            staged!.commit();
            staged!.notify();
        });
        expect(grid_mock.props!.pasteTopologyKey).not.toBe(before);
    });

    it('commits a Pending Column editor to the row it opened on, even after that row\'s page leaves', async () => {
        const { pending } = await render_columns();
        await insert_right_of_first();
        grid_mock.pin_rows.mockClear();
        const close_overlay = await open_tracking_overlay([1, 1], '');
        // The editor pins the row's page for its lifetime.
        expect(grid_mock.pin_rows).toHaveBeenCalledWith(1, 1);
        // The page is evicted anyway: the current projection can no longer
        // name the row.
        grid_mock.source_row_for_display = (row) => (row === 1 ? undefined : row);
        try {
            await act(async () => edit_one(grid_mock.props!.onCellsEdited)([1, 1], { kind: 'text', data: 'kept' }));
            expect(pending.snapshot().pendingColumns?.[0]?.cells).toEqual({
                's:1': { value: 'kept', valueEditOrder: expect.any(Number) },
            });
        } finally {
            grid_mock.source_row_for_display = null;
            await close_overlay();
        }
        expect(grid_mock.unpin_rows).toHaveBeenCalled();
    });

    it('refuses the whole paste when a source cell it covers is unavailable', async () => {
        const { pending, history } = await render_columns();
        await insert_right_of_first();
        grid_mock.unloaded_source_rows.add(0);
        try {
            const paste = grid_mock.props!.onCellsEdited as (
                items: readonly { location: [number, number]; value: { kind: string; data: string } }[],
                source: string,
            ) => unknown;
            let result: unknown;
            await act(async () => {
                result = paste([
                    { location: [0, 0], value: { kind: 'text', data: 'left' } },
                    { location: [1, 0], value: { kind: 'text', data: 'new' } },
                ], 'paste');
            });
            // Said why itself, so Glide adds nothing.
            expect(result).toBe('stopped');
        } finally {
            grid_mock.unloaded_source_rows.clear();
        }
        expect(pending.snapshot().pendingColumns?.[0]?.cells).toEqual({});
        expect(last_action(history).label).toBe('Insert column');
    });

    it('refuses renaming a Pending Column to a hidden column\'s name', async () => {
        await render_columns({
            column_projection: { visible_to_source: [0, 1], source_to_visible: [0, 1, undefined], hidden_count: 1 },
        });
        await insert_right_of_first();
        await open_header_menu(1);
        await act(async () => menu_item('Rename column…')!.click());
        const input = document.querySelector<HTMLInputElement>('#rename-column-name')!;
        await act(async () => set_input_value(input, 'C name'));
        expect(document.body.textContent).toContain('Another column already has that name.');
    });

    it('renames a Pending Column, refusing a deleted column\'s name', async () => {
        const { pending, history } = await render_columns();
        await insert_right_of_first();
        await open_header_menu(2);
        await act(async () => menu_item('Delete column')!.click());
        await open_header_menu(1);
        const sort = Array.from(document.querySelectorAll('button'))
            .find((candidate) => candidate.textContent?.startsWith('Sort ascending'))!;
        expect(sort.getAttribute('aria-disabled')).toBe('true');
        expect(sort.getAttribute('aria-description')).toBe('Save the new column to sort or filter by it.');
        await act(async () => menu_item('Rename column…')!.click());
        const input = document.querySelector<HTMLInputElement>('#rename-column-name')!;
        await act(async () => set_input_value(input, 'B name'));
        expect(document.body.textContent).toContain(
            'A deleted column on this sheet is named B name. Restore it or choose another name.');
        await act(async () => set_input_value(input, 'origin'));
        await act(async () => find_button((text) => text === 'Rename')!.click());
        expect(pending.snapshot().pendingColumns?.[0]?.header).toBe('origin');
        expect(last_action(history).label).toBe('Rename column');
        expect(column_ids()[1]).toBe('p:c1=origin');
    });

    it('says why a Pending Column rename opened before App paused edits is refused', async () => {
        const { pending, history, rerender } = await render_columns();
        await insert_right_of_first();
        await open_header_menu(1);
        await act(async () => menu_item('Rename column…')!.click());
        const on_edit_paused_gesture = vi.fn();
        await rerender({ edits_paused: true, on_edit_paused_gesture });
        const input = document.querySelector<HTMLInputElement>('#rename-column-name')!;
        await act(async () => set_input_value(input, 'origin'));
        await act(async () => find_button((text) => text === 'Rename')!.click());
        expect(on_edit_paused_gesture).toHaveBeenCalledTimes(1);
        expect(pending.snapshot().pendingColumns?.[0]?.header).not.toBe('origin');
        expect(last_action(history).label).toBe('Insert column');
    });

    it('deletes a column in place, read-only and labelled, and restores it', async () => {
        const { pending, history } = await render_columns();
        await open_header_menu(1);
        await act(async () => menu_item('Delete column')!.click());
        expect(pending.snapshot().columnLayout?.removedSourceColumns).toEqual([1]);
        expect(last_action(history).label).toBe('Delete column');
        expect(column_ids()).toEqual(['s:0=A name', 's:1=B name', 's:2=C name']);
        const label = grid_mock.props!.getColumnAccessibilityLabel as (column: number) => string | undefined;
        expect(label(1)).toBe('Column removed, was B name');
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => {
            allowOverlay?: boolean;
            themeOverride?: { bgCell?: string };
        };
        expect(get_cell_content([1, 0]).allowOverlay).toBe(false);
        expect(get_cell_content([1, 0]).themeOverride?.bgCell).toBe('#c74e39@0.12');
        // Titles are prospective: C becomes B, and the removal keeps its source name.
        await open_header_menu(1);
        expect(menu_item('Delete column')?.getAttribute('aria-disabled')).toBe('true');
        await act(async () => menu_item('Restore column')!.click());
        expect(pending.snapshot().columnLayout).toBeUndefined();
        expect(last_action(history).label).toBe('Restore column');
    });

    it('moves selected columns with Alt+Shift+Right and announces it', async () => {
        const { pending, history } = await render_columns();
        await select_columns([0]);
        const on_key_down = grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void;
        const right = {
            key: 'ArrowRight',
            altKey: true,
            shiftKey: true,
            ctrlKey: false,
            metaKey: false,
            rawEvent: { code: 'ArrowRight', target: document.createElement('canvas') },
            cancel: vi.fn(),
            preventDefault: vi.fn(),
        };
        await act(async () => on_key_down(right));
        expect(right.cancel).toHaveBeenCalled();
        expect(pending.snapshot().columnLayout?.columns).toEqual([
            { kind: 'source', sourceColumn: 1 },
            { kind: 'source', sourceColumn: 0 },
            { kind: 'source', sourceColumn: 2 },
        ]);
        expect(last_action(history).label).toBe('Move column');
        expect(announcement()).toBe('Moved 1 column right');
        expect(column_ids()).toEqual(['s:1=B name', 's:0=A name', 's:2=C name']);
        // The selection follows the moved column, by polling.
        await vi.waitFor(() => expect(
            [...(grid_mock.props!.gridSelection as { columns: Iterable<number> }).columns],
        ).toEqual([1]));
        const label = grid_mock.props!.getColumnAccessibilityLabel as (column: number) => string | undefined;
        // The tint marks the fewest columns that explain the new order.
        expect(label(0)).toBeUndefined();
        expect(label(1)).toBe('Column B, moved from column A');
    });

    it('wires column drag: refuses an unselectable block, and drops the selected block', async () => {
        const { pending } = await render_columns();
        const can_move = grid_mock.props!.canMoveColumns as (block: { start: number; end: number }) => boolean;
        const propose = grid_mock.props!.onColumnProposeMove as (block: { start: number; end: number }, before: number) => boolean;
        const moved = grid_mock.props!.onColumnMoved as (block: { start: number; end: number }, before: number) => void;
        expect(can_move({ start: 0, end: 1 })).toBe(true);
        expect(propose({ start: 0, end: 0 }, 3)).toBe(true);
        await act(async () => moved({ start: 0, end: 0 }, 3));
        expect(pending.snapshot().columnLayout?.columns).toEqual([
            { kind: 'source', sourceColumn: 1 },
            { kind: 'source', sourceColumn: 2 },
            { kind: 'source', sourceColumn: 0 },
        ]);
    });

    it('refuses a Pending Column highlight over a source row that has not loaded', async () => {
        const highlight_ref: { current: HighlightSelectionHandle | null } = { current: null };
        const { pending } = await render_columns({ highlight_ref });
        await insert_right_of_first();
        // The insert focuses its first new cell by polling; let it land, or it
        // would overwrite the selection below.
        await vi.waitFor(() => expect(
            (grid_mock.props!.gridSelection as { current?: { cell: [number, number] } }).current?.cell,
        ).toEqual([1, 0]));
        // Source row 1's page is not resident: its identity is unknown.
        grid_mock.source_row_for_display = (display_row: number) => (display_row === 1 ? undefined : display_row);
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: { cell: [1, 0], range: { x: 1, y: 0, width: 1, height: 2 }, rangeStack: [] },
        }));
        await act(async () => { expect(highlight_ref.current?.apply('yellow')).toBe(false); });
        expect(pending.snapshot().pendingColumns?.[0]?.highlights).toBeUndefined();
        expect(grid_mock.post_message).toHaveBeenCalledWith({
            type: 'showWarning',
            message: ROWS_NOT_LOADED_MESSAGE,
        });
    });

    it('highlights Pending Column cells by row identity, beside source cells, as one action', async () => {
        const highlight_ref: { current: HighlightSelectionHandle | null } = { current: null };
        const on_highlight_selection = vi.fn();
        const { pending, history } = await render_columns({ highlight_ref, on_highlight_selection });
        await insert_right_of_first();
        // The insert focuses its first new cell by polling; let it land, or it
        // would overwrite the selection below.
        await vi.waitFor(() => expect(
            (grid_mock.props!.gridSelection as { current?: { cell: [number, number] } }).current?.cell,
        ).toEqual([1, 0]));
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        // The Pending Column alone: nothing goes to the host.
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: { cell: [1, 0], range: { x: 1, y: 0, width: 1, height: 2 }, rangeStack: [] },
        }));
        await act(async () => { expect(highlight_ref.current?.apply('yellow')).toBe(true); });
        expect(on_highlight_selection).not.toHaveBeenCalled();
        expect(pending.snapshot().pendingColumns?.[0]?.highlights).toEqual({ 's:0': 'yellow', 's:1': 'yellow' });
        const action = last_action(history);
        expect(action.label).toBe('Highlight cells');
        expect(action.changes.map((change) => change.kind)).toEqual(['columnLayout']);
        const get_cell_content = grid_mock.props!.getCellContent as (cell: [number, number]) => {
            themeOverride?: { bgCell?: string };
        };
        expect(get_cell_content([1, 0]).themeOverride?.bgCell).not.toBe('#81b88b@0.12');
        // A source column and the Pending Column together: the host gets the
        // source cells, and its commit records the Pending Column in the same action.
        await act(async () => on_selection_change({
            columns: compact([]),
            rows: compact([]),
            current: { cell: [0, 0], range: { x: 0, y: 0, width: 2, height: 1 }, rangeStack: [] },
        }));
        await act(async () => { expect(highlight_ref.current?.clear()).toBe(true); });
        const call = on_highlight_selection.mock.calls[0]!;
        expect(call[0]).toEqual({ displayRows: [{ start: 0, end: 0 }], sourceColumns: [0] });
        await act(async () => { expect(call[2].commit([], 'Clear highlights')).toBe(true); });
        expect(pending.snapshot().pendingColumns?.[0]?.highlights).toEqual({ 's:1': 'yellow' });
        expect(last_action(history).changes.map((change) => change.kind)).toEqual(['columnLayout']);
        const undo = plan_pending_row_history_replay(last_action(history), 'undo', () => pending.snapshot());
        if (undo.kind !== 'plan') throw new Error(undo.kind);
        expect(undo.plans[0]!.next.pendingColumns?.[0]?.highlights).toEqual({ 's:0': 'yellow', 's:1': 'yellow' });
    });

    it('offers no column structure items or drag without structural support', async () => {
        await render_columns({ structural_support: undefined });
        expect(grid_mock.props!.onColumnMoved).toBeUndefined();
        await open_header_menu(0);
        const labels = menu_button_labels();
        for (const label of ['Insert›', 'Delete column', 'Move›']) expect(labels).not.toContain(label);
    });
});

/**
 * Every item of the cell, row, and column menus, with its enabled state and
 * disabled reason, across the states structure editing can be in. The file
 * snapshots are the menus as the grid builds them, so a change to what one
 * menu offers, or why it refuses, shows up beside the others.
 */
describe('structure items across the cell, row, and column menus', () => {
    const basis = {
        kind: 'delimited' as const,
        byteLength: 10,
        digest: 'digest',
        sourceRowCount: 4,
        sourceColumnCount: 3,
    };
    const supported = {
        rows: { supported: true as const },
        columns: { supported: true as const },
        basis,
    };
    const template = { id: 'plain', format: { kind: 'none' as const } };
    const append_basis = { sourceRowCount: 4, columnCount: 3, schemaFingerprint: 'sha256:x' };
    const all_columns = {
        visible_to_source: [0, 1, 2],
        source_to_visible: [0, 1, 2],
        hidden_count: 0,
    };
    const render_structure = async (overrides: Partial<GridShellProps> = {}) => {
        const pending = overrides.pending_row_store ?? create_pending_row_store({ session_id: 'session' });
        let next_row = 0;
        let next_column = 0;
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 4, sourceRowCount: 4 },
            row_count: 4,
            column_projection: all_columns,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'session',
            transform_sections: true,
            structural_support: supported,
            edit_session: create_edit_session_store({ session_id: 'session' }),
            pending_row_store: pending,
            history_store: create_history_store(),
            on_append_rows: vi.fn(async () => undefined),
            on_insert_rows: vi.fn(async (request: StructuralInsertRequest) => ({
                rowIds: Array.from({ length: request.count }, () => `inserted-${++next_row}`),
                formatTemplate: template,
                structuralBasis: basis,
                appendBasis: append_basis,
                settle: () => {},
            })),
            on_insert_columns: vi.fn(async (request: { count: number }) => ({
                columnIds: Array.from({ length: request.count }, () => `c${++next_column}`),
                structuralBasis: basis,
                settle: () => {},
            })),
            ...overrides,
        }));
        return pending;
    };
    const context_event = (x: number, y: number) => ({
        preventDefault: vi.fn(),
        bounds: { x, y, width: 100, height: 24 },
        localEventX: 10,
        localEventY: 10,
    });
    const select = async (selection: Record<string, unknown>) => {
        const on_selection_change = grid_mock.props!.onGridSelectionChange as (selection: unknown) => void;
        await act(async () => on_selection_change({ columns: compact([]), rows: compact([]), ...selection }));
    };
    const open_row_menu = async (row: number) => {
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([-1, row], context_event(0, 24 * (row + 1))));
    };
    const open_cell_menu = async (column: number, row: number) => {
        const on_cell_context_menu = grid_mock.props!.onCellContextMenu as
            (cell: [number, number], event: Record<string, unknown>) => void;
        await act(async () => on_cell_context_menu([column, row], context_event(40 + 100 * column, 24 * (row + 1))));
    };
    const open_header_menu = async (column: number) => {
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(column, context_event(40 + 100 * column, 0)));
    };
    const click = async (label: string) => {
        const item = find_menu_item(label) ?? Array.from(document.querySelectorAll('button'))
            .find((candidate) => candidate.querySelector('.context-menu-label')?.textContent === label);
        if (item === undefined) throw new Error(`no item ${label}`);
        await act(async () => item.click());
    };
    /** The open menu, one line per item, submenus opened and indented. */
    const capture = async (title: string): Promise<string> => {
        const menu = document.querySelector('.context-menu-root .context-menu');
        if (menu === null) throw new Error(`no menu for ${title}`);
        const lines = [`## ${title} (${menu.getAttribute('aria-label') ?? 'cell'})`];
        const walk = async (level: Element, indent: string) => {
            for (const child of Array.from(level.children)) {
                if (child.getAttribute('role') === 'separator') {
                    lines.push(`${indent}---`);
                    continue;
                }
                if (!(child instanceof HTMLButtonElement)) continue;
                const label = child.querySelector('.context-menu-label')?.textContent ?? '';
                if (child.getAttribute('aria-haspopup') === 'menu') {
                    lines.push(`${indent}${label} >`);
                    await act(async () => child.click());
                    const sub = level.querySelector(
                        `[data-parent-menu-index="${child.dataset.menuIndex}"] > .context-menu`,
                    );
                    if (sub !== null) await walk(sub, `${indent}    `);
                    continue;
                }
                const reason = child.getAttribute('aria-description');
                lines.push(child.getAttribute('aria-disabled') === 'true'
                    ? `${indent}${label}  [disabled${reason === null ? '' : `: ${reason}`}]`
                    : `${indent}${label}`);
            }
        };
        await walk(menu, '');
        return lines.join('\n');
    };
    /** Open each menu in turn and capture it. */
    const capture_all = async (
        menus: readonly (readonly [string, () => Promise<void>])[],
    ): Promise<string> => {
        const sections: string[] = [];
        for (const [title, open] of menus) {
            await open();
            sections.push(await capture(title));
        }
        return `${sections.join('\n\n')}\n`;
    };
    /** The menus a source row and column offer, by every route. */
    const source_menus = [
        ['row menu, source row 2', async () => { await select({}); await open_row_menu(1); }],
        ['row menu, first row', async () => { await select({}); await open_row_menu(0); }],
        ['row menu, rows 1-2 selected', async () => {
            await select({ rows: compact([0, 1]) });
            await open_row_menu(1);
        }],
        ['row menu, rows 1 and 3 selected', async () => {
            await select({ rows: compact([0, 2]) });
            await open_row_menu(2);
        }],
        ['cell menu, cell B2', async () => { await select({}); await open_cell_menu(1, 1); }],
        ['cell menu, range A1:B2', async () => {
            await select({ current: { cell: [1, 1], range: { x: 0, y: 0, width: 2, height: 2 }, rangeStack: [] } });
            await open_cell_menu(1, 1);
        }],
        ['cell menu, columns A-B selected', async () => {
            await select({ columns: compact([0, 1]) });
            await open_cell_menu(1, 1);
        }],
        ['cell menu, rows 1-2 selected', async () => {
            await select({ rows: compact([0, 1]) });
            await open_cell_menu(1, 1);
        }],
        ['header menu, column B', async () => { await select({}); await open_header_menu(1); }],
        ['header menu, first column', async () => { await select({}); await open_header_menu(0); }],
        ['header menu, columns A-B selected', async () => {
            await select({ columns: compact([0, 1]) });
            await open_header_menu(1);
        }],
        ['header menu, columns A and C selected', async () => {
            await select({ columns: compact([0, 2]) });
            await open_header_menu(2);
        }],
    ] as const;

    it.each(['cell', 'header'] as const)(
        'focuses the live column after the first deleted one, from the %s menu',
        async (route) => {
            const four = { ...basis, sourceColumnCount: 4 };
            await render_structure({
                sheet_meta: {
                    ...props().sheet_meta,
                    rowCount: 4,
                    sourceRowCount: 4,
                    columnCount: 4,
                    columnNames: ['A name', 'B name', 'C name', 'D name'],
                },
                column_projection: { visible_to_source: [0, 1, 2, 3], source_to_visible: [0, 1, 2, 3], hidden_count: 0 },
                structural_support: { ...supported, basis: four },
            });
            // A and C selected, the menu opened on C: focus lands on B, which
            // followed the first deleted column, as a row Delete's does.
            await select({ columns: compact([0, 2]) });
            if (route === 'cell') {
                await open_cell_menu(2, 1);
                await click('Delete');
            } else {
                await open_header_menu(2);
            }
            await click('Delete 2 columns');
            await vi.waitFor(() => expect((grid_mock.props!.gridSelection as {
                current?: { cell: [number, number] };
            }).current?.cell[0]).toBe(1));
        },
    );

    it('CSV with nothing pending', async () => {
        await render_structure();
        await expect(await capture_all(source_menus))
            .toMatchFileSnapshot('./__snapshots__/structure-menus/csv-source.txt');
    });

    it('while another change is still being applied', async () => {
        await render_structure({ gestures_admitted: () => false });
        await expect(await capture_all(source_menus))
            .toMatchFileSnapshot('./__snapshots__/structure-menus/change-in-flight.txt');
    });

    it('before the editing session arrives', async () => {
        await render_structure({
            editing_session_held: false,
            edit_session_id: undefined,
            on_request_edit_session: vi.fn(() => new Promise<boolean>(() => {})),
        });
        await expect(await capture_all(source_menus))
            .toMatchFileSnapshot('./__snapshots__/structure-menus/before-session.txt');
    });

    it('on an .xlsx sheet that cannot be restructured', async () => {
        const axis = (noun: string) => ({
            supported: false as const,
            reason: `Can't insert or delete ${noun} on this sheet: it contains an Excel table.`,
            moveReason: `Can't move ${noun} on this sheet: it contains an Excel table.`,
        });
        await render_structure({
            structural_support: { rows: axis('rows'), columns: axis('columns'), basis },
        });
        await expect(await capture_all(source_menus))
            .toMatchFileSnapshot('./__snapshots__/structure-menus/xlsx-unsupported.txt');
    });

    it('in a sorted view', async () => {
        await render_structure({ transform_state: { sort: [{ colIndex: 0, direction: 'asc' }], filters: [] } });
        await expect(await capture_all(source_menus))
            .toMatchFileSnapshot('./__snapshots__/structure-menus/sorted.txt');
    });

    it('with a Pending Inserted Row, an appended row, a Pending Column, and deletions', async () => {
        const pending = create_pending_row_store({ session_id: 'session' });
        pending.append_rows('session', ['band-a', 'band-b'], template, 1, append_basis);
        await render_structure({ pending_row_store: pending });
        // Insert a row below row 1, a column right of A, then delete row 4 and
        // column C. Each gesture moves the caret when the grid shows its
        // result; wait for that, so it can't land on a selection made later.
        const caret = () => (grid_mock.props!.gridSelection as {
            current?: { cell: [number, number] };
        }).current?.cell;
        const gesture = async (open: () => Promise<void>, label: string, focused: [number, number]) => {
            await select({});
            await open();
            await click(label);
            await vi.waitFor(() => expect(caret()).toEqual(focused));
        };
        await gesture(() => open_row_menu(0), 'Insert row below', [0, 1]);
        await gesture(() => open_header_menu(0), 'Insert column right', [1, 0]);
        await gesture(() => open_row_menu(4), 'Delete row', [0, 5]);
        await gesture(() => open_header_menu(3), 'Delete column', [2, 0]);
        expect(inserted_rows(pending.snapshot())).toHaveLength(1);
        expect(pending.snapshot().pendingColumns).toHaveLength(1);
        expect(pending.snapshot().rowLayout?.removedSourceRows).toHaveLength(1);
        expect(pending.snapshot().columnLayout?.removedSourceColumns).toHaveLength(1);
        // Display rows: 0 source, 1 inserted, 2-3 source, 4 removed, 5-6 appended.
        // Display columns: 0 A, 1 Pending Column, 2 B, 3 C (removed).
        await expect(await capture_all([
            ['row menu, Pending Inserted Row', async () => { await select({}); await open_row_menu(1); }],
            ['row menu, source row below it', async () => { await select({}); await open_row_menu(2); }],
            ['row menu, deleted row', async () => { await select({}); await open_row_menu(4); }],
            ['row menu, deleted and live rows', async () => {
                await select({ rows: compact([3, 4]) });
                await open_row_menu(4);
            }],
            ['row menu, first appended row', async () => { await select({}); await open_row_menu(5); }],
            ['row menu, last appended row', async () => { await select({}); await open_row_menu(6); }],
            ['row menu, both appended rows', async () => {
                await select({ rows: compact([5, 6]) });
                await open_row_menu(6);
            }],
            ['row menu, source and appended rows', async () => {
                await select({ rows: compact([3, 4, 5]) });
                await open_row_menu(5);
            }],
            ['cell menu, Pending Inserted Row', async () => { await select({}); await open_cell_menu(0, 1); }],
            ['cell menu, Pending Column cell', async () => { await select({}); await open_cell_menu(1, 2); }],
            ['cell menu, deleted row', async () => { await select({}); await open_cell_menu(0, 4); }],
            ['cell menu, deleted column', async () => { await select({}); await open_cell_menu(3, 2); }],
            ['cell menu, last appended row', async () => { await select({}); await open_cell_menu(0, 6); }],
            ['header menu, Pending Column', async () => { await select({}); await open_header_menu(1); }],
            ['header menu, deleted column', async () => { await select({}); await open_header_menu(3); }],
            ['header menu, source column beside them', async () => { await select({}); await open_header_menu(2); }],
            ['header menu, Pending Column and A selected', async () => {
                await select({ columns: compact([0, 1]) });
                await open_header_menu(1);
            }],
            ['header menu, B and deleted C selected', async () => {
                await select({ columns: compact([2, 3]) });
                await open_header_menu(3);
            }],
        ])).toMatchFileSnapshot('./__snapshots__/structure-menus/pending-changes.txt');
    });
});

describe('GridShell header names the snapshot shortened', () => {
    const shortened_meta = () => ({
        ...props().sheet_meta,
        rowCount: 2,
        sourceRowCount: 3,
        columnNames: ['a'.repeat(1_024), 'b'.repeat(1_024), 'c'.repeat(1_024)],
        columnHeaderEditTexts: ['a'.repeat(1_024), 'b'.repeat(1_024), 'c'.repeat(1_024)],
        columnHeaderEditable: [true, true, true],
        columnNamesShortened: true as const,
        columnHeaderEditTextsShortened: true as const,
        excelFirstRowHeader: {
            mode: 'on' as const, detected: false, active: true, available: true, sourceRow: 0,
        },
    });
    const open_header_menu = async (column: number) => {
        const on_header_context_menu = grid_mock.props!.onHeaderContextMenu as
            (column: number, event: Record<string, unknown>) => void;
        await act(async () => on_header_context_menu(column, {
            preventDefault: vi.fn(),
            bounds: { x: 100, y: 0, width: 100, height: 36 },
            localEventX: 20,
            localEventY: 10,
        }));
    };

    it('copies the cells without the header row, and says why', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        grid_mock.source_row_for_display = (row) => row + 1;
        const grid_actions_ref = React.createRef<
            import('../webview/grid-shell').GridActionsHandle | null
        >() as React.MutableRefObject<import('../webview/grid-shell').GridActionsHandle | null>;
        await render_grid(props({ row_count: 2, sheet_meta: shortened_meta(), grid_actions_ref }));
        const { SHORTENED_HEADER_COPY_MESSAGE } = await import('../webview/column-structure-model');

        await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
        expect(write_text).toHaveBeenLastCalledWith('source-a\tsource-c\nsource-a\tsource-c');
        expect(grid_mock.post_message).toHaveBeenLastCalledWith({ type: 'showWarning', message: SHORTENED_HEADER_COPY_MESSAGE });

        await open_header_menu(1);
        await act(async () => button('Copy column').click());
        expect(write_text).toHaveBeenLastCalledWith('source-c\nsource-c');
        expect(grid_mock.post_message).toHaveBeenLastCalledWith({ type: 'showWarning', message: SHORTENED_HEADER_COPY_MESSAGE });
        expect(write_text.mock.calls.every(([text]) => !text.includes('a'.repeat(100)))).toBe(true);
    });

    it('copies long names under the limit whole, each distinct', async () => {
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        grid_mock.source_row_for_display = (row) => row + 1;
        const names = ['a', 'b', 'c'].map((suffix) => `${'q'.repeat(1_099)}${suffix}`);
        const grid_actions_ref = React.createRef<
            import('../webview/grid-shell').GridActionsHandle | null
        >() as React.MutableRefObject<import('../webview/grid-shell').GridActionsHandle | null>;
        const { columnNamesShortened: _n, columnHeaderEditTextsShortened: _e, ...whole } = shortened_meta();
        await render_grid(props({
            row_count: 2,
            sheet_meta: { ...whole, columnNames: names, columnHeaderEditTexts: names },
            grid_actions_ref,
        }));
        await act(async () => { await grid_actions_ref.current!.copy_sheet(); });
        expect(write_text).toHaveBeenLastCalledWith(`${names[0]}\t${names[2]}\nsource-a\tsource-c\nsource-a\tsource-c`);
        expect(grid_mock.post_message).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'showWarning' }));
    });

    it('titles a changed column in Compare without an original name too long to compare', async () => {
        await render_grid(props({
            git_compare: true,
            compare_changed_column_names: [{ col: 0, base: '' }],
            compare_changed_column_names_too_long: true,
        }));
        const titles = (grid_mock.props!.columns as { title: string }[]).map((column) => column.title);
        expect(titles[0]).toBe('A name (renamed; names too long to compare)');
        expect(titles[1]).toBe('C name');
    });

    it('offers no rename, and says why', async () => {
        grid_mock.source_row_for_display = (row) => row + 1;
        await render_grid(props({
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            sheet_meta: shortened_meta(),
        }));
        const { SHORTENED_HEADER_RENAME_MESSAGE } = await import('../webview/column-structure-model');
        await open_header_menu(1);
        const rename = Array.from(document.querySelectorAll('button'))
            .find((item) => item.textContent?.startsWith('Rename column…'))!;
        expect(rename.getAttribute('aria-disabled')).toBe('true');
        expect(rename.title).toBe(SHORTENED_HEADER_RENAME_MESSAGE);
        await act(async () => rename.click());
        expect(document.querySelector('#rename-column-name')).toBeNull();
    });
});

describe('GridShell merge anchors above the view', () => {
    const columns = 60;
    const anchored = async (
        estimated_row_bytes?: number,
        anchor_row = (column: number) => column * 10,
    ) => {
        const indices = Array.from({ length: columns }, (_, column) => column);
        await render_grid(props({
            row_count: 3_000,
            sheet_meta: {
                ...props().sheet_meta,
                rowCount: 3_000,
                sourceRowCount: 3_000,
                columnCount: columns,
                columnNames: indices.map((column) => `Column ${column}`),
                ...(estimated_row_bytes === undefined ? {} : { estimatedRowBytes: estimated_row_bytes }),
            },
            column_projection: { visible_to_source: indices, source_to_visible: indices, hidden_count: 0 },
            // One tall merge per column, each anchored in its own row above the view.
            merges: indices.map((column) => ({ startRow: anchor_row(column), startCol: column, endRow: 2_000, endCol: column })),
        }));
        const on_visible_region_changed = grid_mock.props!.onVisibleRegionChanged as
            (range: { x: number; y: number; width: number; height: number }) => void;
        grid_mock.ensure_row_intervals.mockClear();
        await act(async () => on_visible_region_changed({ x: 0, y: 1_000, width: columns, height: 40 }));
        return grid_mock.ensure_row_intervals.mock.calls.at(-1)![0] as { start: number; end: number }[];
    };

    it('paints the ninth heavy merge after eviction without exposing its formula to selection reads', async () => {
        const indices = Array.from({ length: 10 }, (_, i) => i);
        const requests: number[] = [];
        grid_mock.post_message.mockImplementation((msg) => {
            if (msg.type !== 'requestRows') return;
            requests.push(msg.startRow);
            const row = indices.map((column) => ({
                raw: `label ${msg.startRow},${column}`, formatted: 'formatted', formula: '=1',
                bold: false, italic: false,
            }));
            queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
                data: { ...msg, type: 'rowData', rows: pack_row_page([row]), sourceRows: [msg.startRow] },
            })));
        });
        await render_grid(props({
            row_count: 200,
            sheet_meta: {
                ...props().sheet_meta, rowCount: 200, sourceRowCount: 200, columnCount: 10,
                columnNames: indices.map(String), estimatedRowBytes: 10 * 1024 * 1024,
            },
            column_projection: { visible_to_source: indices, source_to_visible: indices, hidden_count: 0 },
            // The first merge is partly visible horizontally and paints the smallest area.
            merges: [
                { startRow: 50, endRow: 101, startCol: 0, endCol: 1 },
                ...indices.slice(2).map((col) => ({
                    startRow: 50 + col, endRow: 199, startCol: col, endCol: col,
                })),
            ],
        }), true);
        const show = grid_mock.props!.onVisibleRegionChanged as (range: object) => void;
        await act(async () => show({ x: 1, y: 100, width: 9, height: 5 }));
        const read = grid_mock.props!.getCellContent as (cell: [number, number], paint?: boolean) => unknown;
        expect(read([0, 50], true)).toMatchObject({ displayData: 'label 50,0', allowOverlay: false });
        expect(read([0, 50], true)).not.toHaveProperty('clipboardData');
        expect(read([0, 50])).toMatchObject({ displayData: '' });
        expect(read([1, 50], true)).toMatchObject({ displayData: '' });
        for (const col of indices.slice(2)) {
            expect(read([col, 50 + col], true)).toMatchObject({ displayData: `label ${50 + col},${col}` });
        }
        await act(async () => show({ x: 1, y: 100, width: 9, height: 5 }));
        expect(requests.filter((start) => start === 50)).toHaveLength(1);
    });

    // Glide's own copy (VS Code's Edit menu Copy, or Cut, which no key
    // handler sees) reads cells through getCellContent, which gives an evicted
    // anchor as a blank: the painted label is a paint-only sample. That copy
    // must say so, as the guarded copy does, and that cut is refused: pasted,
    // its blank would overwrite the destination. Glide reports only the rows
    // it reads; the covered cells of the merge's other rows copy blank anyway.
    it('says a native copy of a merge whose anchor page was evicted copied it blank, and refuses its cut', async () => {
        const indices = Array.from({ length: 10 }, (_, i) => i);
        const requests: number[] = [];
        grid_mock.post_message.mockImplementation((msg) => {
            if (msg.type !== 'requestRows') return;
            requests.push(msg.startRow);
            const row = indices.map((column) => ({
                raw: `label ${msg.startRow},${column}`, formatted: `label ${msg.startRow},${column}`,
                bold: false, italic: false,
            }));
            queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
                data: { ...msg, type: 'rowData', rows: pack_row_page([row]), sourceRows: [msg.startRow] },
            })));
        });
        const write_text = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write_text } });
        await render_grid(props({
            row_count: 200,
            sheet_meta: {
                ...props().sheet_meta, rowCount: 200, sourceRowCount: 200, columnCount: 10,
                columnNames: indices.map(String), estimatedRowBytes: 10 * 1024 * 1024,
            },
            column_projection: { visible_to_source: indices, source_to_visible: indices, hidden_count: 0 },
            merges: [
                { startRow: 50, endRow: 101, startCol: 0, endCol: 1 },
                ...indices.slice(2).map((col) => ({
                    startRow: 50 + col, endRow: 199, startCol: col, endCol: col,
                })),
            ],
        }), true);
        const show = grid_mock.props!.onVisibleRegionChanged as (range: object) => void;
        const read = grid_mock.props!.getCellContent as (cell: [number, number], paint?: boolean) => unknown;
        const copied_rows = grid_mock.props!.onCopyRows as (event: {
            action: 'copy' | 'cut'; rows: { start: number; end: number }[]; columns: number[];
            copied: number; selected: number;
        }) => boolean;
        const warnings = () => grid_mock.post_message.mock.calls
            .map(([msg]) => msg as { type: string; message?: string })
            .filter((msg) => msg.type === 'showWarning');
        const merge_copy = { rows: [{ start: 50, end: 101 }], columns: [0, 1], copied: 52, selected: 52 };

        await act(async () => show({ x: 1, y: 100, width: 9, height: 5 }));
        // The label paints, but the copy reads the anchor blank.
        expect(read([0, 50], true)).toMatchObject({ displayData: 'label 50,0' });
        expect(read([0, 50])).toMatchObject({ displayData: '' });
        expect(copied_rows({ action: 'copy', ...merge_copy })).toBe(true);
        expect(copied_rows({ action: 'cut', ...merge_copy })).toBe(false);
        expect(warnings()).toEqual([{
            type: 'showWarning',
            message: 'Copied data was clipped: rows beyond the loaded range were blank — '
                + 'scroll through the selection to load it, then copy again.',
        }, {
            type: 'showWarning',
            message: 'Nothing was cut: some of the selected rows are not loaded yet. '
                + 'Scroll through the selection to load it, then cut again.',
        }]);
        // Ctrl/Cmd+C, the guarded copy, already said so.
        grid_mock.post_message.mockClear();
        await act(async () => (grid_mock.props!.onGridSelectionChange as (selection: unknown) => void)({
            columns: compact([]), rows: compact([]),
            current: { cell: [0, 50], range: { x: 0, y: 50, width: 2, height: 52 }, rangeStack: [] },
        }));
        await act(async () => (grid_mock.props!.onKeyDown as (args: Record<string, unknown>) => void)({
            key: 'c', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
            rawEvent: { code: 'KeyC', target: document.createElement('canvas') },
            cancel: vi.fn(), preventDefault: vi.fn(),
        }));
        expect(write_text.mock.calls.at(-1)?.[0]).toMatch(/^\t\n/);
        expect(warnings()).toEqual([{
            type: 'showWarning',
            message: expect.stringContaining('rows beyond the loaded range were blank'),
        }]);

        // Control: with the anchor's page loaded and the merge's other rows
        // not, the copy reads the label with its paste identity and says
        // nothing (the unloaded rows' cells are covered). The cut is still
        // refused: any unloaded row refuses a cut.
        grid_mock.post_message.mockClear();
        await act(async () => show({ x: 0, y: 50, width: 9, height: 2 }));
        await vi.waitFor(() => expect(read([0, 50])).toMatchObject({ displayData: 'label 50,0' }));
        expect(read([0, 50])).toMatchObject({
            data: 'label 50,0',
            clipboardData: { location: [0, 50], rowIdentity: { kind: 'source', sourceRow: 50 } },
        });
        expect(requests).not.toContain(80);
        expect(copied_rows({ action: 'copy', ...merge_copy })).toBe(true);
        expect(warnings()).toEqual([]);
        expect(copied_rows({ action: 'cut', ...merge_copy })).toBe(false);
        expect(warnings()).toEqual([{ type: 'showWarning', message: expect.stringMatching(/^Nothing was cut/) }]);
    });

    it('keeps every anchor resident with the view on an ordinary sheet', async () => {
        const intervals = await anchored();
        expect(intervals[0]).toEqual({ start: 1_000, end: 1_039 });
        expect(intervals.slice(1)).toHaveLength(columns);
    });

    it('keeps the eight anchors of the largest merged areas on a sheet of heavy rows, after the view', async () => {
        const { MAX_HEAVY_VIEW_ANCHORS } = await import('../webview/grid-shell');
        grid_mock.page_size = 1;
        const intervals = await anchored(33_577_984);
        expect(intervals[0]).toEqual({ start: 1_000, end: 1_039 });
        const anchors = intervals.slice(1);
        expect(anchors).toHaveLength(MAX_HEAVY_VIEW_ANCHORS);
        // Equal areas: the anchors nearest the view.
        expect(anchors.map(({ start }) => start)).toEqual([520, 530, 540, 550, 560, 570, 580, 590]);
    });

    it('counts pages, not anchors: anchors sharing a page, or on the view\'s, all stay', async () => {
        // 80-row pages: anchors on rows 120 and 200-258 need pages 80 and 160-240;
        // the anchors on rows 960-979 share the view's page 960-1,039.
        grid_mock.page_size = 80;
        const intervals = await anchored(104_857, (column) => column >= 40 ? 960 + column - 40 : column % 2 === 0 ? 120 + column / 2 : 200 + column);
        expect(intervals.slice(1)).toHaveLength(columns);
    });
});

describe('GridShell rows that never loaded', () => {
    it('offers no editor or cut provenance on a source row a pending row layout places but the grid never got', async () => {
        const resident = (raw: string) => [
            { raw, formatted: raw, bold: false, italic: false },
            { raw: 'b', formatted: 'b', bold: false, italic: false },
            { raw: 'c', formatted: 'c', bold: false, italic: false },
        ];
        // Source row 1 is withheld: its one-row page came back empty.
        grid_mock.get_row.mockImplementation(((row: number) => row === 1 ? undefined : resident(`row ${row}`)) as never);
        grid_mock.withheld_rows.add(1);
        grid_mock.source_row_for_display = (row) => row === 1 ? undefined : row;
        const pending = create_pending_row_store({ session_id: 'withheld' });
        expect(pending.install({ session_id: 'withheld' }, {
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
            appendedRows: [{ id: 'new', origin: 'insert', cells: { 0: { value: 'inserted' } }, formatTemplateId: 'plain', createdOrder: 1 }],
            rowLayout: { runs: [{ kind: 'pending', ids: ['new'] }, { kind: 'source', start: 0, count: 3 }], removedSourceRows: [], discardedPendingRows: [] },
        })).toBe(true);
        const edits = create_edit_session_store({ session_id: 'withheld' });
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 4,
            editing_session_held: true,
            csv_editable: true,
            edit_syntax: 'markdown',
            edit_session_id: 'withheld',
            edit_session: edits,
            pending_row_store: pending,
            history_store: create_history_store(),
        }));
        const painted = (row: number) => (grid_mock.props!.getCellContent as (cell: [number, number]) => {
            allowOverlay: boolean; clipboardData?: unknown;
        })([0, row]);
        // Display row 3 is resident: editable, with its source for a cut.
        expect(painted(3)).toMatchObject({ allowOverlay: true, clipboardData: { rowIdentity: { kind: 'source' } } });
        // Display row 2 reads the row the grid never got.
        expect(painted(2).allowOverlay).toBe(false);
        expect(painted(2).clipboardData).toBeUndefined();
    });

    it('lands a paste that spans unloaded rows on a sheet with a pending row layout', async () => {
        // Only the first row is loaded; the layout still names the others.
        grid_mock.get_row.mockImplementation(((row: number) => row >= 1 ? undefined : [
            { raw: 'a', formatted: 'a', bold: false, italic: false },
        ]) as never);
        const pending = create_pending_row_store({ session_id: 'unloaded' });
        expect(pending.install({ session_id: 'unloaded' }, {
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            formatTemplates: [{ id: 'plain', format: { kind: 'none' } }],
            appendedRows: [{ id: 'new', origin: 'insert', cells: { 0: { value: 'inserted' } }, formatTemplateId: 'plain', createdOrder: 1 }],
            rowLayout: { runs: [{ kind: 'pending', ids: ['new'] }, { kind: 'source', start: 0, count: 3 }], removedSourceRows: [], discardedPendingRows: [] },
        })).toBe(true);
        const edits = create_edit_session_store({ session_id: 'unloaded' });
        await render_grid(props({
            sheet_meta: { ...props().sheet_meta, rowCount: 3, sourceRowCount: 3 },
            row_count: 4,
            editing_session_held: true,
            csv_editable: true,
            edit_session_id: 'unloaded',
            edit_session: edits,
            pending_row_store: pending,
            history_store: create_history_store(),
        }));
        // Not loaded yet is not withheld: the cell keeps its editor and its
        // provenance, so a batch over it is admitted or refused whole, as before.
        const painted = (grid_mock.props!.getCellContent as (cell: [number, number]) => {
            allowOverlay: boolean; clipboardData?: unknown;
        })([0, 2]);
        expect(painted).toMatchObject({ allowOverlay: true, clipboardData: { rowIdentity: { kind: 'source' } } });
        const on_cells_edited = grid_mock.props!.onCellsEdited as (
            items: readonly { location: [number, number]; value: { kind: string; data: string } }[],
            source: string,
        ) => unknown;
        await act(async () => {
            on_cells_edited([2, 3].map((row) => ({
                location: [0, row] as [number, number],
                value: { kind: 'text', data: `pasted ${row}` },
            })), 'paste');
        });
        expect([...edits.snapshot().values()].map((entry) => entry.value).sort())
            .toEqual(["pasted 2", "pasted 3"]);
    });
});
