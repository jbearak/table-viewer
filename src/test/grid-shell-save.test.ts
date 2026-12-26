// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { row_of_cells } from '../webview/loaded-row';
import { parse_xlsx } from '../parse-xlsx';
import { write_xlsx_cell_edits } from '../xlsx-package';
import React, { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
    CsvDirtyEntry,
    CsvObservedFileBase,
    CsvSaveLifecycle,
    CsvSaveOperation,
    PerFileState,
} from '../types';
import type { RichText } from '../cell-content';
import { decode_stored_per_file_state } from '../types';
import { CompactSelection, type GridCell, type PasteOrigin } from '../webview/glide-data-grid';
import { webview_formula_workbook } from '../webview/formula-anchor-model';
import { EMPTY_PENDING_STRUCTURAL_CHANGES } from '../pending-changes';
import type { EditingHandle, GridActionsHandle, GridFocusHandle } from '../webview/grid-shell';
import type { RowHeightLayer } from '../webview/row-heights';
import {
    create_edit_session_store,
    type EditSessionStore,
} from '../webview/edit-session-store';
import {
    create_pending_row_store,
    type PendingRowStore,
} from '../webview/pending-row-store';

const grid_mock = vi.hoisted(() => ({
    props: null as null | {
        onCellsEdited?: (
            items: readonly {
                location: [number, number];
                value: { kind: string; data: string };
                movedFrom?: [number, number];
                copiedFrom?: PasteOrigin;
            }[],
            source: string,
        ) => boolean | 'refused' | void;
        onGridSelectionChange?: (selection: unknown) => void;
        onKeyDown?: (args: Record<string, unknown>) => void;
        getCellContent?: (cell: [number, number]) => {
            data?: string;
            allowOverlay?: boolean;
            readonly?: boolean;
        };
        onPaste?: boolean | ((target: [number, number], values: readonly (readonly string[])[]) => boolean);
        fillHandle?: boolean;
        onVisibleRegionChanged?: (range: {
            x: number;
            y: number;
            width: number;
            height: number;
        }) => void;
        scrollOffsetX?: number;
        scrollOffsetY?: number;
        onOverlayOpenRequest?: (cell: [number, number], initial: string | undefined) => boolean;
        onPasteAdmission?: (pasted: Promise<void>) => Promise<unknown> | undefined;
        rowHeight?: number | ((row: number) => number);
        gridSelection?: { current?: { cell: [number, number] } };
    },
    // The imperative half of the DataEditor stub: what the shell asks the grid
    // to do, as opposed to what it hands it.
    open_overlay: vi.fn((_cell: [number, number], _initial?: string): boolean => true),
    dismiss_overlay: vi.fn(),
    focus: vi.fn(),
    // Display row → canonical source row, and source row → that row's raw text.
    //
    // Both default to the identity/one-row fixture below, which is what a CSV
    // with no transform installed actually reports. They are overridable because
    // under an identity mapping a display-keyed and a source-keyed implementation
    // are indistinguishable: any assertion about *which* row space a durable edit
    // key is in is vacuous unless the two spaces are made to diverge. Keying the
    // text fixture by source row (not display row) keeps the cell contents
    // attached to the right row however the mapping is permuted.
    source_row_for_display: null as null | ((display_row: number) => number | undefined),
    text_for_source_row: null as null | ((source_row: number) => readonly string[]),
    formula_for_source_cell: null as null | ((source_row: number, column: number) => string | undefined),
    bold_for_source_cell: null as null | ((source_row: number, column: number) => boolean),
    // A cell's display text when it differs from its raw value (a formatted date or number).
    numeric_column: undefined as number | undefined,
    formatted_for_source_cell: null as null | ((source_row: number, column: number) => string | undefined),
    number_format_for_source_cell: null as null | ((source_row: number, column: number) => { code: string } | undefined),
    // Cells a Save put on screen (RowLoader.present_saved_cells), applied by
    // every reader below as the real loader applies them to its pages.
    saved_cells: undefined as undefined | ReadonlyMap<number, ReadonlyMap<number, (cell: never) => unknown>>,
    restore_saved_cells: vi.fn(),
}));

// One source cell as the loader holds it, with any saved cell applied.
const loaded_cell = vi.hoisted(() => (source_row: number, column: number, raw: string) => {
    const formula = grid_mock.formula_for_source_cell?.(source_row, column);
    const number_format = grid_mock.number_format_for_source_cell?.(source_row, column);
    const cell = {
        raw,
        ...(column === grid_mock.numeric_column ? { rawType: 'number' as const } : {}),
        formatted: grid_mock.formatted_for_source_cell?.(source_row, column) ?? raw,
        bold: grid_mock.bold_for_source_cell?.(source_row, column) ?? false,
        italic: false,
        ...(formula === undefined ? {} : { formula }),
        ...(number_format === undefined ? {} : { numberFormat: number_format }),
    };
    const patch = grid_mock.saved_cells?.get(source_row)?.get(column);
    return patch ? patch(cell as never) as typeof cell : cell;
});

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
                dismissOverlay: grid_mock.dismiss_overlay,
                openOverlay: grid_mock.open_overlay,
                focus: grid_mock.focus,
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

// Text a source row carries, honouring the overridable fixture.
const source_row_text = vi.hoisted(() => (source_row: number): readonly string[] => (
    grid_mock.text_for_source_row
        ? grid_mock.text_for_source_row(source_row)
        : (source_row === 0 ? ['base', 'middle', 'source-two'] : ['', '', ''])
));

// Residency, modelled the way the real loader's source→page index defines it: a
// source row is readable exactly when some *display* row in the window claims it.
// Scanning a bounded display window stands in for the index; the harness only ever
// renders a handful of rows.
const SCANNED_DISPLAY_ROWS = vi.hoisted(() => 64);
const resident_display_row = vi.hoisted(() => (source_row: number): number | undefined => {
    for (let display_row = 0; display_row < SCANNED_DISPLAY_ROWS; display_row++) {
        const claimed = grid_mock.source_row_for_display
            ? grid_mock.source_row_for_display(display_row)
            : display_row;
        if (claimed === source_row) return display_row;
    }
    return undefined;
});

vi.mock('../webview/use-row-loader', () => ({
    use_row_loader: () => ({
        ensure_rows: vi.fn(),
        ensure_row_intervals: vi.fn(),
        // An editor mounted on a cell pins that cell's row while it is open.
        pin_rows: () => Symbol('pin'),
        unpin_rows: vi.fn(),
        trim_rows: vi.fn(),
        ensure_rows_loaded: async () => true,
        is_row_withheld: () => false,
        repage_count: () => 0,
        rows_unavailable: () => false,
        get_page_size: () => 100,
        row_bytes: 0,
        get_row_bytes: () => 0,
        // Rows are looked up by display row but their *contents* are addressed by
        // source row, exactly as the real loader does: the host ships each page's
        // sourceRows alongside its rows, and a permuted view reorders the rows
        // without renaming their canonical identities.
        get_row: (display_row: number) => {
            const source_row = grid_mock.source_row_for_display
                ? grid_mock.source_row_for_display(display_row)
                : display_row;
            // Page not resident: the real loader returns undefined, which
            // get_cell_raw must forward as "unknown", never as a blank cell.
            if (source_row === undefined) return undefined;
            return row_of_cells(source_row_text(source_row).map((raw, column) =>
                loaded_cell(source_row, column, raw)) as never);
        },
        get_source_row: (display_row: number) => (
            grid_mock.source_row_for_display
                ? grid_mock.source_row_for_display(display_row)
                : display_row
        ),
        get_cell_raw_for_source: (source_row: number, col: number) => {
            if (resident_display_row(source_row) === undefined) return undefined;
            const raw = source_row_text(source_row)[col];
            if (raw === undefined) return '';
            return String(loaded_cell(source_row, col, raw).raw ?? '');
        },
        get_cell_for_source: (source_row: number, col: number) => {
            if (resident_display_row(source_row) === undefined) return undefined;
            const raw = source_row_text(source_row)[col];
            if (raw === undefined) return null;
            return loaded_cell(source_row, col, raw);
        },
        has_source_row: (source_row: number) => resident_display_row(source_row) !== undefined,
        sample_loaded_rows: () => [],
        present_saved_cells: (patches: typeof grid_mock.saved_cells) => {
            grid_mock.saved_cells = patches;
        },
        restore_saved_cells: () => {
            const shown = grid_mock.saved_cells !== undefined;
            grid_mock.saved_cells = undefined;
            if (shown) grid_mock.restore_saved_cells();
            return shown;
        },
        saved_cells_active: () => grid_mock.saved_cells !== undefined,
        loaded_generation: () => 1,
        version: 0,
    }),
}));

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

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let active_post_message: ReturnType<typeof vi.fn> | null = null;
let save_request_sequence = 0;
let save_lifecycle_revision = 0;

function posted_save(
    post_message: ReturnType<typeof vi.fn>,
): CsvSaveOperation | undefined {
    return [...post_message.mock.calls]
        .reverse()
        .map(([message]) => message)
        .find((message) => message?.type === 'saveCsv')?.operation;
}

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function render_grid(
    column_projection = {
        visible_to_source: [0],
        source_to_visible: [0, undefined, undefined],
        hidden_count: 2,
    },
    save_props: {
        save_operation?: CsvSaveOperation;
        save_lifecycle?: CsvSaveLifecycle;
        initial_edits?: Record<string, string | CsvDirtyEntry>;
        edit_session?: EditSessionStore;
        pending_row_store?: PendingRowStore;
        grid_actions_ref?: React.MutableRefObject<GridActionsHandle | null>;
        use_fallback_store?: boolean;
        host_rejected_keys?: readonly string[];
        host_observed_bases?: Readonly<Record<string, CsvObservedFileBase>>;
        on_editing_change?: (status: {
            is_dirty: boolean;
            has_live_uncommitted: boolean;
            save_in_flight: boolean;
            edits: Record<string, { value: string; base: string }>;
            conflicted: readonly string[];
        }) => void;
        generation?: number;
        highlight_in_flight?: boolean;
        on_save_request?: () => CsvSaveOperation | undefined;
        initial_scroll_position?: { left: number; top: number };
        on_scroll_position_change?: (position: { left: number; top: number }) => void;
        edit_syntax?: 'plain' | 'markdown';
        show_formatting?: boolean;
        value_edit_order_floor?: number;
        formula_move_retargeter?: (
            formula: string,
            sheet_index: number,
            after_order?: number,
        ) => string;
        // Editing without a session held yet.
        csv_editable?: boolean;
        editing_session_held?: boolean;
        edit_session_id?: string;
        on_request_edit_session?: (quiet?: boolean) => Promise<boolean>;
        on_edit_session_idle?: () => void;
        row_heights?: Record<number, number>;
        row_height_overlay?: readonly RowHeightLayer[];
        grid_focus_ref?: React.MutableRefObject<GridFocusHandle | null>;
        formula_anchor_workbook?: ReturnType<typeof webview_formula_workbook>;
    } = {},
) {
    vi.resetModules();
    const post_message = vi.fn();
    active_post_message = post_message;
    const editing_ref = React.createRef<EditingHandle | null>();

    vi.stubGlobal('acquireVsCodeApi', () => ({
        postMessage: post_message,
        getState: vi.fn(),
        setState: vi.fn(),
    }));

    const { GridShell } = await import('../webview/grid-shell');

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const {
        use_fallback_store = false,
        ...grid_save_props
    } = save_props;
    const test_edit_session = Object.prototype.hasOwnProperty.call(save_props, 'edit_session')
        ? save_props.edit_session
        : use_fallback_store
            ? undefined
            : create_edit_session_store(
                { session_id: 'session-1' },
                save_props.initial_edits,
            );
    const props = {
        sheet_meta: {
            name: 'Sheet1',
            rowCount: 1,
            sourceRowCount: 1,
            columnCount: 3,
            merges: [],
            hasFormatting: false,
            copyRawNumbers: save_props.edit_syntax === 'markdown' ? true as const : undefined,
        },
        sheet_index: 0,
        generation: 1,
        source_generation: 1,
        show_formatting: false,
        edit_activation_id: 1,
        column_projection,
        column_widths: {},
        row_heights: {},
        on_columns_resized: vi.fn(),
        on_row_resize: vi.fn(),
        merges: [],
        editing_session_held: true,
        csv_editable: true,
        edit_session_id: 'session-1',
        ...(test_edit_session ? { edit_session: test_edit_session } : {}),
        on_save_request: () => {
            if (!test_edit_session) return undefined;
            const snapshot = test_edit_session.snapshot();
            const edits = Object.fromEntries([...snapshot].map(([key, entry]) => [
                key,
                entry.value,
            ]));
            const dirtyEdits = Object.fromEntries(snapshot);
            if (Object.keys(edits).length === 0) return undefined;
            const operation: CsvSaveOperation = {
                editSessionId: 'session-1',
                saveRequestId: `save-${++save_request_sequence}`,
                worksheets: [{
                    sheetIndex: 0,
                    sheetName: 'Sheet1',
                    edits,
                    dirtyEdits,
                }],
            };
            post_message({ type: 'saveCsv', operation });
            return operation;
        },
        editing_ref,
        ...grid_save_props,
    };
    const rerender_save_lifecycle = async (save_lifecycle: CsvSaveLifecycle) => {
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...props,
                save_lifecycle,
            }));
        });
    };
    const rerender_highlight_in_flight = async (highlight_in_flight: boolean) => {
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...props,
                highlight_in_flight,
            }));
        });
    };
    // Model what App does on a transform/refresh ack: the generation bump moves
    // GridShell's key, so the mount is destroyed and rebuilt. The key lives in
    // App, so the test has to supply one to force the unmount.
    const remount_at_generation = async (generation: number) => {
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...props,
                key: `gen-${generation}`,
                generation,
            }));
        });
    };

    await act(async () => {
        root!.render(React.createElement(GridShell, props));
    });

    // Render again with some props replaced, as App does when its state moves.
    const rerender = async (overrides: Record<string, unknown>) => {
        await act(async () => {
            root!.render(React.createElement(GridShell, {
                ...props,
                ...overrides,
            } as React.ComponentProps<typeof GridShell>));
        });
    };

    return {
        post_message,
        editing_ref,
        rerender,
        edit_session: test_edit_session,
        rerender_save_lifecycle,
        rerender_highlight_in_flight,
        remount_at_generation,
    };
}

async function edit_cell(value: string) {
    await act(async () => {
        grid_mock.props!.onCellsEdited!(
            [{ location: [0, 0], value: { kind: 'text', data: value } }],
            'edit',
        );
    });
}

async function request_save(editing_ref: React.RefObject<EditingHandle | null>) {
    let result = false;
    await act(async () => {
        result = editing_ref.current!.request_save();
    });
    return result;
}

async function save_result(success: boolean) {
    const save = [...(active_post_message?.mock.calls ?? [])]
        .reverse()
        .map(([message]) => message)
        .find((message) => message?.type === 'saveCsv');
    await save_result_for(save, success);
}

async function save_result_for(
    save: { operation?: {
        editSessionId: string;
        saveRequestId: string;
        edits: Record<string, string>;
        dirtyEdits: Record<string, { value: string; base: string }>;
    } } | undefined,
    success: boolean,
) {
    if (!save?.operation) throw new Error('No save operation was posted.');
    await act(async () => {
        window.dispatchEvent(new MessageEvent('message', { data: {
            type: 'saveResult',
            success,
            lifecycle: {
                revision: ++save_lifecycle_revision,
                state: success ? 'succeeded' : 'failed',
                operation: save.operation,
            },
        } }));
    });
}

function save_messages(post_message: ReturnType<typeof vi.fn>) {
    return post_message.mock.calls
        .map(([msg]) => msg)
        .filter((msg) => msg && typeof msg === 'object' && 'type' in msg && msg.type === 'saveCsv')
        .map((msg) => ({ type: msg.type, edits: msg.operation.worksheets[0].edits }));
}

function pending_edit_messages(post_message: ReturnType<typeof vi.fn>) {
    return post_message.mock.calls
        .map(([msg]) => msg)
        .filter((msg) => (
            msg && typeof msg === 'object' && 'type' in msg
            && msg.type === 'pendingEditsChanged'
        ))
        .map((msg) => ({ edits: msg.edits }));
}

afterEach(() => {
    act(() => {
        root?.unmount();
    });
    root = null;
    container?.remove();
    container = null;
    active_post_message = null;
    save_request_sequence = 0;
    save_lifecycle_revision = 0;
    document.body.innerHTML = '';
    grid_mock.props = null;
    grid_mock.open_overlay.mockReset();
    grid_mock.dismiss_overlay.mockReset();
    grid_mock.open_overlay.mockImplementation(() => true);
    grid_mock.focus.mockReset();
    // Back to the identity mapping: a leaked permutation would silently change
    // which source row every later test's edits land on.
    grid_mock.source_row_for_display = null;
    grid_mock.text_for_source_row = null;
    grid_mock.formula_for_source_cell = null;
    grid_mock.bold_for_source_cell = null;
    grid_mock.numeric_column = undefined;
    grid_mock.formatted_for_source_cell = null;
    grid_mock.number_format_for_source_cell = null;
    grid_mock.saved_cells = undefined;
    grid_mock.restore_saved_cells.mockReset();
    vi.unstubAllGlobals();
});

describe('GridShell CSV save', () => {
    it('restores and reports the worksheet pixel scroll position', async () => {
        const on_scroll_position_change = vi.fn();
        await render_grid(undefined, {
            initial_scroll_position: { left: 640, top: 1280 },
            on_scroll_position_change,
        });

        expect(grid_mock.props?.scrollOffsetX).toBe(640);
        expect(grid_mock.props?.scrollOffsetY).toBe(1280);

        const scroller = container!.querySelector<HTMLElement>('.dvn-scroller')!;
        scroller.scrollLeft = 720;
        scroller.scrollTop = 1440;
        act(() => {
            grid_mock.props?.onVisibleRegionChanged?.({
                x: 8,
                y: 48,
                width: 5,
                height: 20,
            });
        });

        expect(on_scroll_position_change).toHaveBeenLastCalledWith({
            left: 720,
            top: 1440,
        });
    });

    it('saves a projected display edit under its source-column key', async () => {
        const { post_message, editing_ref } = await render_grid({
            visible_to_source: [2],
            source_to_visible: [undefined, undefined, 0],
            hidden_count: 2,
        });

        await edit_cell('projected');
        post_message.mockClear();

        expect(await request_save(editing_ref)).toBe(true);
        expect(save_messages(post_message)).toEqual([{
            type: 'saveCsv',
            edits: { '0:2': 'projected' },
        }]);
    });

    it('leaves document-lifetime flush ownership outside GridShell', async () => {
        const { post_message } = await render_grid();
        await edit_cell('draft');
        const produced = post_message.mock.calls
            .map(([message]) => message)
            .filter((message) => message?.type === 'pendingEditsChanged')
            .at(-1);
        expect(produced).toMatchObject({
            editSessionId: 'session-1',
            edits: { '0:0': { value: 'draft', base: 'base' } },
        });

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'pendingEditsAcknowledged',
                editSessionId: 'session-1',
                sequence: produced.sequence,
            } }));
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'requestPendingEditsFlush',
                requestId: 'close-1',
            } }));
            await Promise.resolve();
        });

        const flush = post_message.mock.calls
            .map(([message]) => message)
            .find((message) => (
                message?.type === 'pendingEditsFlush'
                && message.requestId === 'close-1'
            ));
        expect(flush).toEqual({
            type: 'pendingEditsFlush',
            requestId: 'close-1',
            editSessionId: undefined,
            highestProducedSequence: 0,
        });
    });

    it('blocks edits and overlapping saves while a save is in flight', async () => {
        const { post_message, editing_ref } = await render_grid();

        await edit_cell('first');
        post_message.mockClear();

        expect(await request_save(editing_ref)).toBe(true);
        expect(save_messages(post_message)).toEqual([{ type: 'saveCsv', edits: { '0:0': 'first' } }]);

        await edit_cell('second');
        expect(await request_save(editing_ref)).toBe(false);
        expect(save_messages(post_message)).toEqual([{ type: 'saveCsv', edits: { '0:0': 'first' } }]);

        await save_result(true);
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(false);

        post_message.mockClear();
        expect(await request_save(editing_ref)).toBe(false);
        expect(save_messages(post_message)).toEqual([]);
    });

    it('blocks pending-row edits while a save is in flight', async () => {
        const pending_rows = create_pending_row_store({ session_id: 'session-1' });
        expect(pending_rows.append_rows(
            'session-1',
            ['pending-row-1'],
            { id: 'plain', format: { kind: 'none' } },
            1,
            {
                sourceRowCount: 1,
                provisionalStartRow: 1,
                provisionalRowCount: 1,
                columnCount: 3,
                schemaFingerprint: 'schema',
            },
        )).toBe(true);
        const { editing_ref } = await render_grid(undefined, {
            initial_edits: { '0:0': { value: 'first', base: 'base' } },
            pending_row_store: pending_rows,
        });

        expect(await request_save(editing_ref)).toBe(true);
        let result: boolean | 'refused' | void;
        await act(async () => {
            result = grid_mock.props!.onCellsEdited!(
                [{ location: [0, 1], value: { kind: 'text', data: 'newer' } }],
                'edit',
            );
        });

        expect(result!).toBe('refused');
        expect(pending_rows.snapshot().appendedRows[0].cells).toEqual({});
    });

    it('stops offering an editor while a highlight gesture awaits the host', async () => {
        const store = create_edit_session_store({ session_id: 'session-1' });
        const { rerender_highlight_in_flight } = await render_grid(undefined, {
            edit_session: store,
        });

        // The affordance, not the barrier: a cell must not OPEN across the
        // highlight round trip, so nothing the user types is silently swallowed.
        // Keeping such an edit out of the history is App's `gestures_admitted`
        // (see use-editing.test.ts) — which also covers the hyperlink dialog,
        // reaching the store with no editability flag here to consult.
        await rerender_highlight_in_flight(true);
        expect(grid_mock.props!.getCellContent!([0, 0]).allowOverlay).toBe(false);
        expect(grid_mock.props!.onPaste).toBe(false);
        expect(grid_mock.props!.fillHandle).toBe(false);

        // The window is one host round trip. The ack reopens editing.
        await rerender_highlight_in_flight(false);
        expect(grid_mock.props!.getCellContent!([0, 0]).allowOverlay).toBe(true);
        expect(grid_mock.props!.onPaste).toBeTypeOf('function');
        await edit_cell('after ack');
        expect(Object.fromEntries(store.snapshot())).toHaveProperty('0:0');
    });

    it('blocks edit and clear mutations until a failed save re-enables editing', async () => {
        const { post_message, editing_ref } = await render_grid();
        await edit_cell('first');
        post_message.mockClear();
        expect(await request_save(editing_ref)).toBe(true);

        await edit_cell('too late');
        editing_ref.current!.clear_dirty();
        await save_result(false);
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(true);

        post_message.mockClear();
        expect(await request_save(editing_ref)).toBe(true);
        expect(save_messages(post_message)).toEqual([{
            type: 'saveCsv', edits: { '0:0': 'first' },
        }]);
    });

    // The host reads any pendingEditsChanged as "the user moved on from the failed
    // save" and retires the failed lifecycle, so an echo of the failed operation's
    // own map would strand the durable edits it wrote before the disk write.
    //
    // The echo needs App's half of the flow to appear: on a failed saveResult App
    // re-installs the session store with resolve_csv_save_hydration's restore, and
    // install force-notifies across that hydration boundary (edit-session-store.ts
    // set_entries(..., true)), so the persistence effect re-runs with a fresh map
    // identity carrying the failed operation's own edits. There is no App here, so
    // the install is driven directly on a store passed in as `edit_session` —
    // exactly what app.tsx's failed branch does, same arguments.
    it('posts pendingEditsChanged at most once across a failed save', async () => {
        const edit_session = create_edit_session_store({ session_id: 'session-1' });
        const { post_message, editing_ref } = await render_grid(undefined, { edit_session });
        await edit_cell('first');

        post_message.mockClear();
        expect(await request_save(editing_ref)).toBe(true);
        // Capture the saveCsv before clearing: save_result searches the mock calls
        // for it, so a clear here would destroy what settles the save.
        const save = post_message.mock.calls.map(([msg]) => msg)
            .find((msg) => msg?.type === 'saveCsv');
        post_message.mockClear();
        await save_result_for(save, false);

        // App's install at the hydration boundary, with the restore the real failed
        // branch computes: the failed operation's own dirtyEdits.
        await act(async () => {
            edit_session.install(
                { session_id: 'session-1' },
                save!.operation!.worksheets[0].dirtyEdits,
            );
        });

        expect(pending_edit_messages(post_message)).toEqual([]);
    });

    it('still posts a genuinely new edit after a failed save', async () => {
        const edit_session = create_edit_session_store({ session_id: 'session-1' });
        const { post_message, editing_ref } = await render_grid(undefined, { edit_session });
        await edit_cell('first');
        expect(await request_save(editing_ref)).toBe(true);
        await save_result(false);
        // Same hydration-boundary install as above, so the dedupe ref is primed with
        // the failed map before the new keystroke.
        await act(async () => {
            edit_session.install(
                { session_id: 'session-1' },
                { '0:0': { value: 'first', base: 'base' } },
            );
        });

        // A real keystroke after the failure must still reach the host: the dedupe
        // suppresses the echo, never a genuine change.
        post_message.mockClear();
        await edit_cell('second');
        expect(pending_edit_messages(post_message)).toEqual([
            {
                edits: {
                    '0:0': { value: 'second', base: 'base', formattingKnown: true },
                },
            },
        ]);
    });

    it('does not clear dirty edits on a duplicate success after a failed save', async () => {
        const { post_message, editing_ref } = await render_grid();

        await edit_cell('first');
        post_message.mockClear();

        expect(await request_save(editing_ref)).toBe(true);
        expect(save_messages(post_message)).toEqual([{ type: 'saveCsv', edits: { '0:0': 'first' } }]);

        await save_result(false);
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(true);
        await edit_cell('second');
        post_message.mockClear();
        expect(await request_save(editing_ref)).toBe(true);
        expect(save_messages(post_message)).toEqual([{
            type: 'saveCsv', edits: { '0:0': 'second' },
        }]);

        await save_result(false);
        await save_result(true);

        expect(editing_ref.current!.has_uncommitted_changes()).toBe(true);
    });

    it('does not let an old save result settle a newer in-flight request', async () => {
        const { post_message, editing_ref } = await render_grid();
        await edit_cell('first');
        post_message.mockClear();
        expect(await request_save(editing_ref)).toBe(true);
        const save_a = post_message.mock.calls[0][0];
        await save_result_for(save_a, false);

        await edit_cell('second');
        expect(await request_save(editing_ref)).toBe(true);
        const saves = post_message.mock.calls
            .map(([message]) => message)
            .filter((message) => message?.type === 'saveCsv');
        const save_b = saves.at(-1);

        await save_result_for(save_a, true);
        expect(await request_save(editing_ref)).toBe(false);
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(true);

        await save_result_for(save_b, false);
        expect(await request_save(editing_ref)).toBe(true);
        expect(save_messages(post_message).at(-1)).toEqual({
            type: 'saveCsv',
            edits: { '0:0': 'second' },
        });
    });

    it('includes an open editor value before closing the save boundary', async () => {
        const { post_message, editing_ref } = await render_grid();
        await act(async () => {
            grid_mock.props!.onGridSelectionChange!({
                current: {
                    cell: [0, 0],
                    range: { x: 0, y: 0, width: 1, height: 1 },
                    rangeStack: [],
                },
                columns: {},
                rows: {},
            });
        });
        const clip = document.createElement('div');
        clip.className = 'gdg-clip-region';
        const input = document.createElement('input');
        input.value = 'open editor value';
        clip.appendChild(input);
        document.body.appendChild(clip);
        post_message.mockClear();

        expect(await request_save(editing_ref)).toBe(true);
        expect(save_messages(post_message)).toEqual([{
            type: 'saveCsv', edits: { '0:0': 'open editor value' },
        }]);
        expect(post_message.mock.calls.at(-1)?.[0].operation.worksheets[0].dirtyEdits).toEqual({
            '0:0': {
                value: 'open editor value', base: 'base', formattingKnown: true,
            },
        });
        await edit_cell('too late');
        expect(save_messages(post_message)).toHaveLength(1);
    });

    it('hydrates an active operation across remount and restores its exact map on failure', async () => {
        const operation: CsvSaveOperation = {
            editSessionId: 'session-1',
            saveRequestId: 'accepted-overlay',
            worksheets: [{
                sheetIndex: 0,
                edits: { '0:0': 'overlay' },
                dirtyEdits: {
                    '0:0': { value: 'overlay', base: 'exact-conflict-base' },
                },
            }],
        };
        const edit_session = create_edit_session_store(
            { session_id: 'session-1' },
            operation.worksheets[0].dirtyEdits,
        );
        const { post_message, editing_ref } = await render_grid(undefined, {
            save_lifecycle: { revision: 4, state: 'active', operation },
            edit_session,
        });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('overlay');
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(true);
        expect(await request_save(editing_ref)).toBe(false);

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'saveResult',
                success: false,
                lifecycle: { revision: 5, state: 'failed', operation },
            } }));
        });
        expect(await request_save(editing_ref)).toBe(true);
        expect(post_message.mock.calls.at(-1)?.[0].operation.worksheets[0].dirtyEdits).toEqual({
            '0:0': {
                value: 'overlay',
                base: 'exact-conflict-base',
                observedBase: { value: 'base' },
            },
        });
    });

    it.each([
        ['a plain number in a cell with a bold font', '5', undefined],
        ['formatted text', 'bold x', { runs: [{ text: 'bold', style: { bold: true } }, { text: ' x' }] }],
        // A reload restores the plain runs marking a formula-looking string as text.
        ['a literal formula-looking string', '=1+1', { runs: [{ text: '=1+1' }] }],
    ] as [string, string, RichText | undefined][])('clears a saved cell holding %s observed before its success terminal', async (_kind, value, runs) => {
        // The old font must not be combined with the proposed value and
        // observed as if another writer had changed that cell on disk.
        if (runs === undefined) grid_mock.bold_for_source_cell = () => true;
        const operation: CsvSaveOperation = {
            editSessionId: 'session-1',
            saveRequestId: 'formatted',
            worksheets: [{
                sheetIndex: 0,
                edits: { '0:0': value },
                dirtyEdits: {
                    '0:0': { value, base: 'base', valueRuns: runs, formattingKnown: true },
                },
            }],
        };
        const edit_session = create_edit_session_store(
            { session_id: 'session-1' },
            operation.worksheets[0].dirtyEdits,
        );
        const { editing_ref } = await render_grid(undefined, {
            save_lifecycle: { revision: 4, state: 'active', operation },
            edit_session,
            edit_syntax: 'markdown',
        });

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'saveResult',
                success: true,
                lifecycle: { revision: 5, state: 'succeeded', operation },
            } }));
        });
        expect(Object.fromEntries(edit_session.snapshot())).toEqual({});
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(false);
    });

    it('clears a saved formula in a bold cell observed before its success terminal', async () => {
        // The cell's own font is bold, but a formula is persisted as its
        // source, not as bold text.
        grid_mock.text_for_source_row = () => ['2', '', ''];
        grid_mock.formula_for_source_cell = (row, column) => (row === 0 && column === 0 ? '=1+1' : undefined);
        grid_mock.bold_for_source_cell = (row, column) => row === 0 && column === 0;
        const operation: CsvSaveOperation = {
            editSessionId: 'session-1',
            saveRequestId: 'bold-formula',
            worksheets: [{
                sheetIndex: 0,
                edits: { '0:0': '=2+2' },
                dirtyEdits: { '0:0': { value: '=2+2', base: '=1+1', formattingKnown: true } },
            }],
        };
        const edit_session = create_edit_session_store(
            { session_id: 'session-1' },
            operation.worksheets[0].dirtyEdits,
        );
        const { editing_ref } = await render_grid(undefined, {
            save_lifecycle: { revision: 4, state: 'active', operation },
            edit_session,
            edit_syntax: 'markdown',
        });

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'saveResult',
                success: true,
                lifecycle: { revision: 5, state: 'succeeded', operation },
            } }));
        });
        expect(Object.fromEntries(edit_session.snapshot())).toEqual({});
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(false);
    });

    it('adopts a host-observed base and includes it in the retry payload', async () => {
        // Keep the rejected source nonresident so only the host observation
        // path can supply its newer file side. This is the seam the host payload
        // exists to cover: the grid cannot independently read an unloaded row.
        grid_mock.source_row_for_display = () => 1;
        const dirty: Record<string, CsvDirtyEntry> = {
            '0:0': { value: 'pending', base: 'original' },
        };
        const store = create_edit_session_store({ session_id: 'session-1' }, dirty);
        const { post_message, editing_ref } = await render_grid(undefined, {
            initial_edits: dirty,
            edit_session: store,
            host_rejected_keys: ['0:0'],
            host_observed_bases: { '0:0': { value: 'host current' } },
        });

        expect(store.get('0:0')).toEqual({
            value: 'pending',
            base: 'original',
            observedBase: { value: 'host current' },
        });
        expect(await request_save(editing_ref)).toBe(true);
        expect(posted_save(post_message)?.worksheets[0].dirtyEdits).toEqual({
            '0:0': {
                value: 'pending',
                base: 'original',
                observedBase: { value: 'host current' },
            },
        });
    });

    it('records the conflict\'s file side for a kind it could not trust, and Save after acknowledging carries that kind (r26)', async () => {
        grid_mock.source_row_for_display = () => 1;
        const dirty: Record<string, CsvDirtyEntry> = {
            '0:0': { value: '81', base: '42', baseKind: 'n', fileKindUnknown: true },
        };
        const store = create_edit_session_store({ session_id: 'session-1' }, dirty);
        const { post_message, editing_ref } = await render_grid(undefined, {
            initial_edits: dirty,
            edit_session: store,
            host_rejected_keys: ['0:0'],
            // The Save conflict's side: the host read the file stores text.
            host_observed_bases: { '0:0': { value: '42', kind: 't' } },
        });

        // Recorded as the host read it; not yet confirmed by the person.
        expect(store.get('0:0')).toEqual({
            value: '81',
            base: '42',
            baseKind: 'n',
            observedBase: { value: '42', kind: 't' },
            fileKindUnknown: true,
        });
        // App's Save acknowledges first (`acknowledge_reported_kinds`).
        store.acknowledge_reported_kinds('session-1');
        expect(await request_save(editing_ref)).toBe(true);
        expect(posted_save(post_message)?.worksheets[0].dirtyEdits).toEqual({
            '0:0': { value: '81', base: '42', baseKind: 'n', observedBase: { value: '42', kind: 't' } },
        });
    });

    it('saves restored equal-value write intent instead of treating it as a no-op', async () => {
        grid_mock.text_for_source_row = () => ['C'];
        const restored: Record<string, CsvDirtyEntry> = {
            '0:0': {
                value: 'A',
                base: 'A',
                observedBase: { value: 'C' },
                writeValue: true,
            },
        };
        const store = create_edit_session_store({ session_id: 'session-1' }, restored);
        const { post_message, editing_ref } = await render_grid(undefined, {
            initial_edits: restored,
            edit_session: store,
        });

        expect(await request_save(editing_ref)).toBe(true);
        expect(posted_save(post_message)?.worksheets[0]).toMatchObject({
            edits: { '0:0': 'A' },
            dirtyEdits: restored,
        });
    });

    it('unlocks and restores its proposal after a correlated malformed-request failure', async () => {
        const { post_message, editing_ref } = await render_grid();
        await edit_cell('first');
        post_message.mockClear();
        expect(await request_save(editing_ref)).toBe(true);
        const first = posted_save(post_message)!;

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'saveResult',
                success: false,
                lifecycle: {
                    revision: 1,
                    state: 'failed',
                    failure: 'malformedRequest',
                    correlation: {
                        editSessionId: first.editSessionId,
                        saveRequestId: first.saveRequestId,
                    },
                },
            } }));
        });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('first');
        expect(await request_save(editing_ref)).toBe(true);
        const saves = post_message.mock.calls
            .map(([message]) => message)
            .filter((message) => message?.type === 'saveCsv');
        expect(saves).toHaveLength(2);
        expect(saves[1].operation.worksheets[0].dirtyEdits).toEqual(
            first.worksheets[0].dirtyEdits,
        );
    });

    it('unlocks without replacing valid state from a malformed local proposal', async () => {
        const dirty = { '0:0': { value: 'first', base: 'base' } };
        const edit_session = create_edit_session_store(
            { session_id: 'session-1' },
            dirty,
        );
        const malformed = {
            editSessionId: 'session-1',
            saveRequestId: 'malformed-local',
            worksheets: [{
                sheetIndex: 0,
                sheetName: 'Sheet1',
                edits: { '0:0': 'first' },
                dirtyEdits: { '0:0': null },
            }],
        } as unknown as CsvSaveOperation;
        const { post_message, editing_ref } = await render_grid(undefined, {
            save_operation: malformed,
            edit_session,
        });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('first');
        expect(await request_save(editing_ref)).toBe(false);

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'saveResult',
                success: false,
                lifecycle: {
                    revision: 1,
                    state: 'failed',
                    failure: 'malformedRequest',
                    correlation: {
                        editSessionId: malformed.editSessionId,
                        saveRequestId: malformed.saveRequestId,
                    },
                },
            } }));
        });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('first');
        expect(Object.fromEntries(edit_session.snapshot())).toEqual(dirty);
        expect(await request_save(editing_ref)).toBe(true);
        const retry = posted_save(post_message)!;
        expect(retry.saveRequestId).not.toBe(malformed.saveRequestId);
        expect(retry.worksheets[0].dirtyEdits).toEqual(dirty);
        expect(retry.worksheets[0].edits).toEqual({ '0:0': 'first' });
    });

    it('ignores a raw active lifecycle with an empty worksheet list', async () => {
        const dirty = { '0:0': { value: 'safe', base: 'base' } };
        const { post_message, editing_ref } = await render_grid(undefined, {
            initial_edits: dirty,
        });

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'saveOperationStarted',
                lifecycle: {
                    revision: 1,
                    state: 'active',
                    operation: {
                        editSessionId: 'session-1',
                        saveRequestId: 'empty-workbook',
                        worksheets: [],
                    },
                },
            } }));
        });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('safe');
        expect(await request_save(editing_ref)).toBe(true);
        expect(posted_save(post_message)?.worksheets[0].dirtyEdits).toEqual(dirty);
    });

    it('does not hydrate either of two targets that alias its live worksheet', async () => {
        const dirty = { '0:0': { value: 'safe', base: 'base' } };
        const aliased: CsvSaveOperation = {
            editSessionId: 'session-1',
            saveRequestId: 'aliased-targets',
            worksheets: [
                {
                    sheetIndex: 1,
                    sheetName: 'Sheet1',
                    edits: { '0:0': 'by-name' },
                    dirtyEdits: { '0:0': { value: 'by-name', base: 'name-base' } },
                },
                {
                    sheetIndex: 0,
                    edits: { '0:0': 'by-index' },
                    dirtyEdits: { '0:0': { value: 'by-index', base: 'index-base' } },
                },
            ],
        };
        const { post_message, editing_ref } = await render_grid(undefined, {
            save_lifecycle: { revision: 8, state: 'failed', operation: aliased },
            initial_edits: dirty,
        });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('safe');
        expect(await request_save(editing_ref)).toBe(true);
        expect(posted_save(post_message)?.worksheets[0].dirtyEdits).toEqual(dirty);
    });

    it('keeps the exact dirty map locked through delayed idle before active acceptance', async () => {
        const failed: CsvSaveOperation = {
            editSessionId: 'older-session',
        saveRequestId: 'failed-r2',
        worksheets: [{
            sheetIndex: 0,
            edits: { '0:0': 'older' },
            dirtyEdits: { '0:0': { value: 'older', base: 'older-base' } },
        }],
        };
        const { post_message, editing_ref, rerender_save_lifecycle } = await render_grid(undefined, {
            save_lifecycle: { revision: 2, state: 'failed', operation: failed },
        });
        await edit_cell('proposed');
        post_message.mockClear();
        expect(await request_save(editing_ref)).toBe(true);
        const save = post_message.mock.calls.find(([message]) => (
            message?.type === 'saveCsv'
        ))?.[0];
        const operation = save.operation as CsvSaveOperation;

        await rerender_save_lifecycle({ revision: 3, state: 'idle' });
        await rerender_save_lifecycle({ revision: 4, state: 'active', operation });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('proposed');
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(true);
        expect(await request_save(editing_ref)).toBe(false);
    });

    it('does not rehydrate operation-owned edits from a succeeded snapshot', async () => {
        const operation: CsvSaveOperation = {
            editSessionId: 'session-1',
        saveRequestId: 'already-written',
        worksheets: [{
            sheetIndex: 0,
            edits: { '0:0': 'saved' },
            dirtyEdits: { '0:0': { value: 'saved', base: 'base' } },
        }],
        };
        const { editing_ref } = await render_grid(undefined, {
            save_lifecycle: { revision: 8, state: 'succeeded', operation },
            initial_edits: operation.worksheets[0].dirtyEdits,
            use_fallback_store: true,
        });

        expect(editing_ref.current!.has_uncommitted_changes()).toBe(false);
        expect(await request_save(editing_ref)).toBe(false);
    });

    it('does not hydrate a failed operation into a different current session', async () => {
        const newer = { '0:0': { value: 'newer', base: 'base' } };
        const failed: CsvSaveOperation = {
            editSessionId: 'old-session',
        saveRequestId: 'old-failure',
        worksheets: [{
            sheetIndex: 0,
            edits: { '0:0': 'old' },
            dirtyEdits: { '0:0': { value: 'old', base: 'old-base' } },
        }],
        };
        const { post_message, editing_ref } = await render_grid(undefined, {
            save_lifecycle: { revision: 8, state: 'failed', operation: failed },
            initial_edits: newer,
        });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('newer');
        expect(await request_save(editing_ref)).toBe(true);
        expect(post_message.mock.calls.at(-1)?.[0].operation.worksheets[0].dirtyEdits).toEqual(newer);
    });

    it('preserves a newer session across an older succeeded lifecycle', async () => {
        const newer = { '0:0': { value: 'newer', base: 'base' } };
        const succeeded: CsvSaveOperation = {
            editSessionId: 'old-session',
        saveRequestId: 'old-success',
        worksheets: [{
            sheetIndex: 0,
            edits: { '0:0': 'old' },
            dirtyEdits: { '0:0': { value: 'old', base: 'old-base' } },
        }],
        };
        const { post_message, editing_ref } = await render_grid(undefined, {
            save_lifecycle: { revision: 8, state: 'succeeded', operation: succeeded },
            initial_edits: newer,
        });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('newer');
        expect(await request_save(editing_ref)).toBe(true);
        expect(post_message.mock.calls.at(-1)?.[0].operation.worksheets[0].dirtyEdits).toEqual(newer);
    });

    it('ignores a live failed lifecycle from a different session', async () => {
        const newer = { '0:0': { value: 'newer', base: 'base' } };
        const failed: CsvSaveOperation = {
            editSessionId: 'old-session',
        saveRequestId: 'old-failure',
        worksheets: [{
            sheetIndex: 0,
            edits: { '0:0': 'old' },
            dirtyEdits: { '0:0': { value: 'old', base: 'old-base' } },
        }],
        };
        const { post_message, editing_ref } = await render_grid(undefined, {
            initial_edits: newer,
        });

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'saveResult',
                success: false,
                lifecycle: { revision: 1, state: 'failed', operation: failed },
            } }));
        });

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('newer');
        expect(await request_save(editing_ref)).toBe(true);
        expect(post_message.mock.calls.at(-1)?.[0].operation.worksheets[0].dirtyEdits).toEqual(newer);
    });

    it('fences an active lifecycle for another sheet in the workbook session', async () => {
        const own = { '0:0': { value: 'own draft', base: 'base' } };
        const other: CsvSaveOperation = {
            editSessionId: 'session-1',
        saveRequestId: 'other-sheet-save',
        worksheets: [{
            sheetIndex: 1,
            sheetName: 'Sheet2',
            edits: { '0:0': 'other draft' },
            dirtyEdits: { '0:0': { value: 'other draft', base: 'other base' } },
        }],
        };
        const store = create_edit_session_store({ session_id: 'session-1' }, own);
        const { editing_ref } = await render_grid(undefined, { edit_session: store });

        await act(async () => {
            window.dispatchEvent(new MessageEvent('message', { data: {
                type: 'saveOperationStarted',
                lifecycle: { revision: 1, state: 'active', operation: other },
            } }));
        });

        expect(Object.fromEntries(store.snapshot())).toEqual(own);
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('own draft');
        expect(await request_save(editing_ref)).toBe(false);
    });

    it('accepts a valid workbook save that contains only a sibling worksheet', async () => {
        const operation: CsvSaveOperation = {
            editSessionId: 'session-1',
            saveRequestId: 'sibling-only-save',
            worksheets: [{
                sheetIndex: 1,
                sheetName: 'Sheet2',
                edits: { '0:0': 'sibling draft' },
                dirtyEdits: { '0:0': { value: 'sibling draft', base: 'sibling base' } },
            }],
        };
        const on_save_request = vi.fn(() => operation);
        const { editing_ref } = await render_grid(undefined, { on_save_request });

        expect(await request_save(editing_ref)).toBe(true);
        expect(on_save_request).toHaveBeenCalledOnce();
    });

    it('installs a workbook save lock for a sibling-only operation', async () => {
        let request = 0;
        const on_save_request = vi.fn((): CsvSaveOperation => ({
            editSessionId: 'session-1',
            saveRequestId: `sibling-only-save-${++request}`,
            worksheets: [{
                sheetIndex: 1,
                sheetName: 'Sheet2',
                edits: { '0:0': 'sibling draft' },
                dirtyEdits: { '0:0': { value: 'sibling draft', base: 'sibling base' } },
            }],
        }));
        const store = create_edit_session_store({ session_id: 'session-1' }, {
            '0:0': { value: 'own draft', base: 'base' },
        });
        const { editing_ref } = await render_grid(undefined, {
            edit_session: store,
            on_save_request,
        });

        expect(await request_save(editing_ref)).toBe(true);
        await edit_cell('newer own draft');
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('own draft');
        expect(await request_save(editing_ref)).toBe(false);
        expect(on_save_request).toHaveBeenCalledOnce();
    });

    it('blocks a revert while the save is in flight', async () => {
        const { post_message, editing_ref } = await render_grid();

        await edit_cell('first');
        post_message.mockClear();

        expect(await request_save(editing_ref)).toBe(true);
        expect(save_messages(post_message)).toEqual([{ type: 'saveCsv', edits: { '0:0': 'first' } }]);

        await edit_cell('base');
        await save_result(true);

        expect(editing_ref.current!.has_uncommitted_changes()).toBe(false);

        post_message.mockClear();
        expect(await request_save(editing_ref)).toBe(false);
        expect(save_messages(post_message)).toEqual([]);
    });
});

// The dirty map used to live inside the generation-keyed mount, so a transform
// or refresh ack destroyed it. With an App-owned session store the mount is a
// view over state that outlives it.
describe('GridShell edits across a generation bump', () => {
    it('keeps committed edits when the generation remounts the shell', async () => {
        const store = create_edit_session_store({ session_id: 'session-1' });
        const { editing_ref, remount_at_generation } = await render_grid(undefined, {
            edit_session: store,
            generation: 1,
        });

        await edit_cell('survivor');
        await remount_at_generation(2);

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('survivor');
        expect(editing_ref.current!.has_uncommitted_changes()).toBe(true);
    });

    it('loses committed edits across the same remount without a store', async () => {
        // The negative control for the test above: with the mount-scoped fallback
        // store the remount re-seeds from initial_edits and the edit is gone. If
        // this ever starts reporting 'survivor', the test above proves nothing.
        const { remount_at_generation } = await render_grid(undefined, {
            generation: 1,
            use_fallback_store: true,
        });

        await edit_cell('survivor');
        await remount_at_generation(2);

        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('base');
    });

    it('commit_live_edit writes through to the store synchronously', async () => {
        const store = create_edit_session_store({ session_id: 'session-1' });
        const { editing_ref } = await render_grid(undefined, {
            edit_session: store,
            generation: 1,
        });

        const clip = document.createElement('div');
        clip.className = 'gdg-clip-region';
        const input = document.createElement('input');
        input.value = 'typed but not closed';
        clip.appendChild(input);
        document.body.appendChild(clip);
        await act(async () => {
            grid_mock.props!.onGridSelectionChange!({
                columns: {},
                rows: {},
                current: {
                    cell: [0, 0],
                    range: { x: 0, y: 0, width: 1, height: 1 },
                    rangeStack: [],
                },
            });
        });

        editing_ref.current!.commit_live_edit();

        // Asserted outside act on purpose: the fold before a generation bump only
        // works because this write lands before React flushes anything, so an
        // assertion inside act would not distinguish it from a state update.
        expect(store.snapshot().get('0:0')).toEqual({
            value: 'typed but not closed',
            base: 'base',
            formattingKnown: true,
        });
    });

    it('flushes an open editor to pending-edit durability before returning', async () => {
        const store = create_edit_session_store({ session_id: 'session-1' });
        const { post_message, editing_ref } = await render_grid(undefined, {
            edit_session: store,
            generation: 1,
        });
        const clip = document.createElement('div');
        clip.className = 'gdg-clip-region';
        const input = document.createElement('input');
        input.value = 'typed but not closed';
        clip.appendChild(input);
        document.body.appendChild(clip);
        await act(async () => {
            grid_mock.props!.onGridSelectionChange!({
                columns: {},
                rows: {},
                current: {
                    cell: [0, 0],
                    range: { x: 0, y: 0, width: 1, height: 1 },
                    rangeStack: [],
                },
            });
        });
        post_message.mockClear();

        editing_ref.current!.flush_live_edit();

        expect(store.snapshot().get('0:0')).toEqual({
            value: 'typed but not closed',
            base: 'base',
            formattingKnown: true,
        });
        expect(post_message).toHaveBeenCalledWith({
            type: 'pendingEditsChanged',
            editSessionId: 'session-1',
            edits: {
                '0:0': {
                    value: 'typed but not closed', base: 'base', formattingKnown: true,
                },
            },
            sequence: expect.any(Number),
            sheetIndex: 0,
            sheetName: 'Sheet1',
        });
    });

    describe('folding under an exiting session\'s fence', () => {
        /** A grid whose session is on its way out, with the cell editor as given. */
        async function fenced_grid(typed: string | null) {
            const store = create_edit_session_store({ session_id: 'session-1' });
            const rendered = await render_grid(undefined, {
                edit_session: store,
                generation: 1,
            });
            if (typed !== null) {
                const clip = document.createElement('div');
                clip.className = 'gdg-clip-region';
                const input = document.createElement('input');
                input.value = typed;
                clip.appendChild(input);
                document.body.appendChild(clip);
                await act(async () => {
                    grid_mock.props!.onGridSelectionChange!({
                        columns: {},
                        rows: {},
                        current: {
                            cell: [0, 0],
                            range: { x: 0, y: 0, width: 1, height: 1 },
                            rangeStack: [],
                        },
                    });
                });
            }
            await act(async () => rendered.editing_ref.current!.stop_edit_admission());
            rendered.post_message.mockClear();
            return { ...rendered, store };
        }

        it('refuses with nothing open, as it always has, unless told that is fine', async () => {
            const { editing_ref, post_message } = await fenced_grid(null);

            expect(editing_ref.current!.commit_live_edit()).toBe(false);
            expect(editing_ref.current!.flush_live_edit()).toBe(false);
            expect(editing_ref.current!.commit_live_edit({ fenced_empty_ok: true })).toBe(true);
            expect(editing_ref.current!.flush_live_edit({ fenced_empty_ok: true })).toBe(true);
            // Publication is what the fence forbids: nothing is posted.
            expect(post_message.mock.calls.map((call) => call[0].type))
                .not.toContain('pendingEditsChanged');
        });

        it('dismisses an editor whose text is unchanged, writing nothing', async () => {
            const { editing_ref, store } = await fenced_grid('base');

            expect(editing_ref.current!.commit_live_edit({ fenced_empty_ok: true })).toBe(true);

            expect(store.snapshot().size).toBe(0);
        });

        it('still refuses with changed text in the editor, and leaves it uncommitted', async () => {
            const { editing_ref, store } = await fenced_grid('typed but not closed');

            expect(editing_ref.current!.commit_live_edit({ fenced_empty_ok: true })).toBe(false);
            expect(editing_ref.current!.flush_live_edit({ fenced_empty_ok: true })).toBe(false);

            expect(store.snapshot().size).toBe(0);
        });
    });

    it('leaves a pre-installed store alone when mounting at a settled revision', async () => {
        // applied_save_lifecycle_revision_ref is per-mount and initialized to the
        // revision it mounted with, so apply_save_lifecycle never runs for the
        // mount-time lifecycle: hydrating it was the job of the deleted seeding of
        // editing_initial_edits. That is not a hole, because App runs the same
        // resolve_csv_save_hydration at the same boundary and installs the result,
        // so a hoisted store already holds what the seeding would have recomputed.
        // Re-seeding here would instead overwrite whatever App decided not to
        // install — including a session the host has since replaced.
        const failed: CsvSaveOperation = {
            editSessionId: 'session-1',
        saveRequestId: 'failed-save',
        worksheets: [{
            sheetIndex: 0,
            edits: { '0:0': 'from-failed' },
            dirtyEdits: { '0:0': { value: 'from-failed', base: 'base' } },
        }],
        };
        const store = create_edit_session_store({ session_id: 'session-1' }, {
            '0:1': { value: 'store-only', base: 'middle' },
        });
        await render_grid(undefined, {
            edit_session: store,
            save_lifecycle: { revision: 9, state: 'failed', operation: failed },
        });

        expect(Object.fromEntries(store.snapshot())).toEqual({
            '0:1': { value: 'store-only', base: 'middle' },
        });
    });
});

// Every test here installs a NON-IDENTITY display→source mapping, because under
// identity a display-keyed and a source-keyed save payload are byte-identical and
// the assertions would prove nothing.
describe('GridShell source-keyed save payloads', () => {
    // Display row 0 shows source row 5 — what a sort or a filter produces.
    function permute_display_0_to_source_5(
        source_row_5 = ['five-a', 'five-b', 'five-c'],
    ) {
        grid_mock.source_row_for_display = (display_row: number) => (
            display_row === 0 ? 5 : display_row + 100
        );
        grid_mock.text_for_source_row = (source_row: number) => (
            source_row === 5 ? source_row_5 : ['', '', '']
        );
    }

    // Mount the Glide overlay editor Glide portals into `.gdg-clip-region`, and
    // select the cell it belongs to, so read_live_edit sees an open editor.
    async function open_overlay(value: string, cell: [number, number]) {
        const clip = document.createElement('div');
        clip.className = 'gdg-clip-region';
        const input = document.createElement('input');
        input.value = value;
        clip.appendChild(input);
        document.body.appendChild(clip);
        await act(async () => {
            grid_mock.props!.onGridSelectionChange!({
                columns: {},
                rows: {},
                current: {
                    cell,
                    range: { x: cell[0], y: cell[1], width: 1, height: 1 },
                    rangeStack: [],
                },
            });
        });
    }

    it('posts a committed edit under its source-row key with that row\'s base', async () => {
        permute_display_0_to_source_5();
        const { post_message, editing_ref } = await render_grid();

        await edit_cell('typed');
        expect(await request_save(editing_ref)).toBe(true);

        // Display-keyed, this would post '0:0' — and its base would be whatever
        // source row 0 holds, which is not the text the user was looking at.
        const operation = posted_save(post_message)!;
        expect(operation.worksheets[0].edits).toEqual({ '5:0': 'typed' });
        expect(operation.worksheets[0].dirtyEdits).toEqual({
            '5:0': { value: 'typed', base: 'five-a', formattingKnown: true },
        });
    });

    it('folds an open overlay into the save under its source-row key', async () => {
        permute_display_0_to_source_5();
        const { post_message, editing_ref } = await render_grid();

        await open_overlay('overlay-text', [0, 0]);
        expect(await request_save(editing_ref)).toBe(true);

        // read_live_edit builds the key, so a display-keyed LiveEdit would poison
        // the collectors even though nothing was ever committed through commit_edit.
        const operation = posted_save(post_message)!;
        expect(operation.worksheets[0].edits).toEqual({ '5:0': 'overlay-text' });
        expect(operation.worksheets[0].dirtyEdits).toEqual({
            '5:0': { value: 'overlay-text', base: 'five-a', formattingKnown: true },
        });
    });

    it('drops an open overlay that reverts to the source row\'s own text', async () => {
        // The fold rule reads `original` from the same source-keyed reader. Typing
        // the display row's text back is a revert and must not save; a display-keyed
        // `original` would read some other row and save a spurious edit.
        permute_display_0_to_source_5();
        const { post_message, editing_ref } = await render_grid();

        await open_overlay('five-a', [0, 0]);
        expect(await request_save(editing_ref)).toBe(false);
        expect(posted_save(post_message)).toBeUndefined();
    });

    it('commit_live_edit writes the open overlay under its source-row key', async () => {
        permute_display_0_to_source_5();
        const store = create_edit_session_store({ session_id: 'session-1' });
        const { editing_ref } = await render_grid(undefined, {
            edit_session: store,
            generation: 1,
        });

        await open_overlay('typed but not closed', [0, 0]);
        editing_ref.current!.commit_live_edit();

        // Outside act on purpose, as in the identity-mapped test above: the
        // write-through is synchronous.
        expect(Object.fromEntries(store.snapshot())).toEqual({
            '5:0': {
                value: 'typed but not closed', base: 'five-a', formattingKnown: true,
            },
        });
    });

    it('commit_live_edit preserves a deliberate choice made against a retargeted formula', async () => {
        permute_display_0_to_source_5(['=A1', 'five-b', 'five-c']);
        grid_mock.formula_for_source_cell = (source_row, column) => (
            source_row === 5 && column === 0 ? '=A1' : undefined
        );
        const store = create_edit_session_store({ session_id: 'session-1' });
        const { editing_ref } = await render_grid(undefined, {
            edit_session: store,
            edit_syntax: 'markdown',
            formula_move_retargeter: (formula, _sheet_index, after_order) => (
                after_order === undefined ? '=B1' : formula
            ),
        });

        // The editor opened on the effective =B1. The user explicitly chose the
        // persisted spelling =A1 again, then a remount boundary folded the live
        // editor before Glide's ordinary finish callback.
        await open_overlay('=A1', [0, 0]);
        editing_ref.current!.commit_live_edit();

        expect(store.get('5:0')).toMatchObject({
            value: '=A1',
            base: '=A1',
            formattingKnown: true,
            valueEditOrder: expect.any(Number),
        });
    });
});

describe('GridShell paste of the text Copy wrote', () => {
    // basic.xlsx row 1: Copy writes a date cell's display text, `6/1/23`, and
    // typed text in a date cell is only a date when it is ISO, so the paste
    // used to save the date as the string "6/1/23".
    const DATE_RAW = '2023-06-01T00:00:00.000Z';
    // The paste of this grid's own copy of A1, as Glide reports it once the
    // copy is verified (see verifiedCopyOrigin).
    const OWN_COPY = { cell: { sourceColumn: 0, rowIdentity: { kind: 'source' as const, sourceRow: 0 } } };
    // `null`: text from anywhere else.
    const paste = async (data: string, copiedFrom: typeof OWN_COPY | null = OWN_COPY) => {
        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                {
                    location: [0, 0],
                    value: { kind: 'text', data },
                    ...(copiedFrom === null ? {} : { copiedFrom }),
                },
            ], 'paste');
        });
    };
    const render_date_cell = async (
        options: { show_formatting?: boolean; initial_edits?: Record<string, string> } = {},
    ) => {
        grid_mock.text_for_source_row = () => [DATE_RAW, '', ''];
        grid_mock.formatted_for_source_cell = (_row, column) => (column === 0 ? '6/1/23' : undefined);
        return render_grid(undefined, {
            edit_syntax: 'markdown',
            show_formatting: options.show_formatting ?? true,
            ...(options.initial_edits === undefined ? {} : { initial_edits: options.initial_edits }),
        });
    };

    it('leaves a cell alone when the paste is the text Copy writes for it', async () => {
        const { edit_session } = await render_date_cell();
        await paste('6/1/23');
        expect(edit_session!.snapshot().size).toBe(0);
    });

    // formatted.xlsx: each display text, typed, would save as a string.
    it.each([
        ['currency', '1234.56', '$1,234.56'],
        ['percent', '0.75', '75.00%'],
    ])('leaves a %s cell alone when its numeric copy is pasted back', async (_kind, raw, shown) => {
        grid_mock.numeric_column = 0;
        grid_mock.text_for_source_row = () => [raw, '', ''];
        grid_mock.formatted_for_source_cell = (_row, column) => (column === 0 ? shown : undefined);
        const { edit_session } = await render_grid(undefined, { edit_syntax: 'markdown', show_formatting: true });
        await paste(raw);
        expect(edit_session!.snapshot().size).toBe(0);
    });

    it('still pastes other text over the cell', async () => {
        const { edit_session } = await render_date_cell();
        await paste('6/2/23');
        expect(edit_session!.get('0:0')).toMatchObject({ value: '6/2/23', base: DATE_RAW });
    });

    it('compares with the raw text when Copy writes raw text', async () => {
        const { edit_session } = await render_date_cell({ show_formatting: false });
        await paste(DATE_RAW);
        expect(edit_session!.snapshot().size).toBe(0);
        // With Formatting off Copy never writes `6/1/23`, so it is new text.
        await paste('6/1/23');
        expect(edit_session!.get('0:0')).toMatchObject({ value: '6/1/23', base: DATE_RAW });
    });

    it('pastes the display text over a pending edit, which Copy would have written instead', async () => {
        const { edit_session } = await render_date_cell({ initial_edits: { '0:0': 'typed' } });
        await paste('6/1/23');
        expect(edit_session!.get('0:0')).toMatchObject({ value: '6/1/23', base: DATE_RAW });
    });

    it('keeps a formula when the paste is the result Copy wrote for it', async () => {
        grid_mock.formula_for_source_cell = (_row, column) => (column === 0 ? '=B1+1' : undefined);
        const { edit_session } = await render_date_cell();
        await paste('6/1/23');
        expect(edit_session!.snapshot().size).toBe(0);
    });

    it('writes a fixed value over a formula showing the same text when the paste is not its copy', async () => {
        grid_mock.text_for_source_row = () => ['6', '3', ''];
        grid_mock.formula_for_source_cell = (_row, column) => (column === 0 ? '=B1*2' : undefined);
        const { edit_session } = await render_grid(undefined, { edit_syntax: 'markdown', show_formatting: true });
        await paste('6', null);
        expect(edit_session!.get('0:0')).toMatchObject({ value: '6', base: '=B1*2' });
    });

    it('writes the shown digits over a longer stored number when the paste is not its copy', async () => {
        grid_mock.text_for_source_row = () => ['1.2345', '', ''];
        grid_mock.formatted_for_source_cell = (_row, column) => (column === 0 ? '1.23' : undefined);
        const { edit_session } = await render_grid(undefined, { edit_syntax: 'markdown', show_formatting: true });
        await paste('1.23', null);
        expect(edit_session!.get('0:0')).toMatchObject({ value: '1.23', base: '1.2345' });
    });

    it('leaves a cell with only a pending link alone when the paste is its own copy', async () => {
        // A link edit leaves the underlying numeric value available to Copy.
        grid_mock.numeric_column = 0;
        grid_mock.text_for_source_row = () => ['1.2345', '', ''];
        grid_mock.formatted_for_source_cell = (_row, column) => (column === 0 ? '1.23' : undefined);
        const link_only: CsvDirtyEntry = {
            value: '1.2345',
            base: '1.2345',
            link: { kind: 'external', target: 'https://a.test/' },
            baseLink: null,
        };
        const { edit_session } = await render_grid(undefined, {
            edit_syntax: 'markdown',
            show_formatting: true,
            initial_edits: { '0:0': link_only },
        });
        await paste('1.2345');
        expect(edit_session!.get('0:0')).toMatchObject({ value: '1.2345', base: '1.2345' });
        expect(edit_session!.get('0:0')?.link).toEqual({ kind: 'external', target: 'https://a.test/' });
        // Text that is not its copy is still a new value.
        await paste('1.23', null);
        expect(edit_session!.get('0:0')).toMatchObject({ value: '1.23', base: '1.2345' });
    });

    it('writes a copy of another cell that shows the same text', async () => {
        const { edit_session } = await render_date_cell();
        await paste('6/1/23', { cell: { sourceColumn: 0, rowIdentity: { kind: 'source', sourceRow: 1 } } });
        expect(edit_session!.get('0:0')).toMatchObject({ value: '6/1/23', base: DATE_RAW });
    });

    it('copies the unrounded number in a new row before Save', async () => {
        const pending = create_pending_row_store({ session_id: 'session-1' });
        expect(pending.append_rows('session-1', ['new'], {
            id: 'formats',
            format: {
                kind: 'xlsx', templateSourceRow: 0, styleFingerprint: 'style',
                cellStyleIndexes: [1, 2, 3],
                cellNumberFormats: [{ code: '0.00' }, { code: '@' }, { code: 'yyyy-mm-dd' }],
            },
        }, 1, {
            sourceRowCount: 1, provisionalStartRow: 1, provisionalRowCount: 1,
            columnCount: 3, schemaFingerprint: 'schema',
        })).toBe(true);
        pending.set_cell('session-1', 'new', 0, { value: '1.2345' });
        pending.set_cell('session-1', 'new', 1, { value: '00123' });
        pending.set_cell('session-1', 'new', 2, { value: '44927' });
        const writeText = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
        const grid_actions_ref = React.createRef<GridActionsHandle | null>();
        await render_grid(
            { visible_to_source: [0, 1, 2], source_to_visible: [0, 1, 2], hidden_count: 0 },
            { edit_syntax: 'markdown', pending_row_store: pending, show_formatting: true, grid_actions_ref },
        );
        await act(async () => grid_mock.props!.onGridSelectionChange!({
            current: { cell: [0, 1], range: { x: 0, y: 1, width: 3, height: 1 }, rangeStack: [] },
            columns: CompactSelection.empty(), rows: CompactSelection.empty(),
        }));
        await act(async () => grid_actions_ref.current!.copy_selection());
        await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce());
        expect(writeText).toHaveBeenCalledWith('1.2345\t00123\t2023-01-01');
    });

    it('marks its own copy so pasting the row back changes nothing', async () => {
        // A formula with a rounded result, a cell starting with a quote, and plain text.
        // The plain-text reader would merge the last two.
        const write = vi.fn(async (_items: readonly { items: Record<string, Blob> }[]) => {});
        vi.stubGlobal('ClipboardItem', class {
            constructor(readonly items: Record<string, Blob>) {}
        });
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: vi.fn(async () => {}), write },
        });
        grid_mock.numeric_column = 0;
        grid_mock.text_for_source_row = () => ['1.2345', '"review', 'Ready'];
        grid_mock.formatted_for_source_cell = (_row, column) => column === 0 ? '1.23' : undefined;
        grid_mock.formula_for_source_cell = (_row, column) => (column === 0 ? '=12345/10000' : undefined);
        const grid_actions_ref = React.createRef<GridActionsHandle | null>() as
            React.MutableRefObject<GridActionsHandle | null>;
        const { edit_session } = await render_grid(
            { visible_to_source: [0, 1, 2], source_to_visible: [0, 1, 2], hidden_count: 0 },
            { edit_syntax: 'markdown', show_formatting: true, grid_actions_ref },
        );
        await act(async () => {
            grid_mock.props!.onGridSelectionChange!({
                current: {
                    cell: [0, 0],
                    range: { x: 0, y: 0, width: 3, height: 1 },
                    rangeStack: [],
                },
                columns: CompactSelection.empty(),
                rows: CompactSelection.empty(),
            });
        });
        await act(async () => grid_actions_ref.current!.copy_selection());
        await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
        const item = write.mock.calls[0][0][0];
        expect(await item.items['text/plain'].text()).toBe('1.2345\t"review\tReady');
        // The module the shell loaded, which holds the current copy's record.
        const { currentClipboardOperationId, resolveTextCopy, verifiedCopyOrigin } =
            await import('../webview/glide-data-grid/data-editor/copy-paste');
        const html = await item.items['text/html'].text();
        expect(html).toContain('1.2345');
        // The clipboard carries the token, not the cells' provenance.
        expect(html).not.toContain('data-tv-literal');
        const token = currentClipboardOperationId();
        const pasted = resolveTextCopy(html, await item.items['text/plain'].text())!;
        expect(pasted[0].map((cell) => cell.rawValue)).toEqual(['1.2345', '"review', 'Ready']);
        const origins = pasted[0].map((cell) => verifiedCopyOrigin(cell, 'Sheet1-source', token));
        // Another worksheet sees the numeric result, without the source coordinates.
        expect(origins).toEqual([{ copiedNumber: true }, { literal: true }, { literal: true }]);
        const source = (grid_mock.props!.getCellContent as unknown as (
            cell: [number, number],
        ) => { clipboardData?: { source: string } })([0, 0]).clipboardData!.source;
        const items = pasted[0].map((cell, column) => ({
            location: [column, 0] as [number, number],
            value: { kind: 'text', data: String(cell.rawValue) },
            copiedFrom: verifiedCopyOrigin(cell, source, token) as never,
        }));
        expect(items[0].copiedFrom).toEqual({
            copiedNumber: true,
            cell: { sourceColumn: 0, rowIdentity: { kind: 'source', sourceRow: 0 } },
        });
        await act(async () => {
            grid_mock.props!.onCellsEdited!(items, 'paste');
        });
        expect(edit_session!.snapshot().size).toBe(0);
    });
});

describe('GridShell copy with headers', () => {
    it('marks the header and the plain cells as literal text', async () => {
        const write = vi.fn(async (_items: readonly { items: Record<string, Blob> }[]) => {});
        vi.stubGlobal('ClipboardItem', class {
            constructor(readonly items: Record<string, Blob>) {}
        });
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: vi.fn(async () => {}), write },
        });
        grid_mock.text_for_source_row = (row) => (row === 0 ? ['Budget *draft* v2', '6', ''] : ['', '', '']);
        grid_mock.formula_for_source_cell = (_row, column) => (column === 1 ? '=A1' : undefined);
        const grid_actions_ref = React.createRef<GridActionsHandle | null>() as
            React.MutableRefObject<GridActionsHandle | null>;
        await render_grid(
            { visible_to_source: [0, 1], source_to_visible: [0, 1, undefined], hidden_count: 1 },
            { edit_syntax: 'markdown', grid_actions_ref },
        );
        await act(async () => grid_actions_ref.current!.copy_sheet());
        await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
        const { resolveTextCopy } = await import('../webview/glide-data-grid/data-editor/copy-paste');
        const item = write.mock.calls[0][0][0];
        const pasted = resolveTextCopy(
            await item.items['text/html'].text(),
            await item.items['text/plain'].text(),
        )!;
        expect(pasted.map((row) => row.map((cell) => [cell.rawValue, cell.copyMark?.literal]))).toEqual([
            [[expect.any(String), true], [expect.any(String), true]],
            [['Budget *draft* v2', true], ['6', undefined]],
        ]);
    });
});

describe('GridShell XLSX text starting with equals', () => {
    const columns = { visible_to_source: [0, 1], source_to_visible: [0, 1, undefined], hidden_count: 1 };

    async function reopen(entry: CsvDirtyEntry, col: number) {
        const written = write_xlsx_cell_edits(readFileSync('src/test/fixtures/styled.xlsx'), 0, [{
            row: 0, col, value: entry.value, runs: entry.valueRuns?.runs,
        }]);
        return (await parse_xlsx(written)).data.sheets[0].rows[0][col]!;
    }

    it.each(['\\=foo', '\\\\=foo'])('keeps external paste %j verbatim', async (data) => {
        const { edit_session } = await render_grid(columns, { edit_syntax: 'markdown' });
        act(() => {
            grid_mock.props!.onCellsEdited!([{ location: [0, 0], value: { kind: 'text', data } }], 'paste');
        });
        const saved = await reopen(edit_session!.get('0:0')!, 0);
        expect(saved.raw).toBe(data);
        expect(saved.formula).toBeUndefined();
    });

    it('keeps a verified copy of bold = text literal over a bold destination', async () => {
        grid_mock.text_for_source_row = () => ['=1+2', 'Bold', ''];
        grid_mock.bold_for_source_cell = () => true;
        const { edit_session } = await render_grid(columns, { edit_syntax: 'markdown', show_formatting: true });
        const { beginClipboardOperation, getCopyBufferContents, resolveTextCopy, verifiedCopyOrigin } =
            await import('../webview/glide-data-grid/data-editor/copy-paste');
        const token = beginClipboardOperation();
        const source = grid_mock.props!.getCellContent!([0, 0]);
        const { textHtml, textPlain } = getCopyBufferContents([[source as GridCell]], [0], 'copy', token);
        const copied = resolveTextCopy(textHtml, textPlain)![0][0];
        const copiedFrom = verifiedCopyOrigin(copied, undefined, token);
        expect(copiedFrom?.literal).toBeTruthy();
        act(() => {
            grid_mock.props!.onCellsEdited!([{
                location: [1, 0], value: { kind: 'text', data: String(copied.rawValue) },
                copiedFrom,
            }], 'paste');
        });
        const saved = await reopen(edit_session!.get('0:1')!, 1);
        expect(saved.raw).toBe('=1+2');
        expect(saved.formula).toBeUndefined();
    });

    it('accepts a draft made before plain literal bases recorded runs', async () => {
        grid_mock.text_for_source_row = () => ['=1+2', '', ''];
        const draft = { value: 'changed', base: '=1+2', formattingKnown: true as const };
        const { edit_session } = await render_grid(columns, {
            edit_syntax: 'markdown', initial_edits: { '0:0': draft },
        });
        expect(edit_session!.get('0:0')).toEqual(draft);
        await edit_cell('revised');
        expect(edit_session!.get('0:0')?.observedBase).toBeUndefined();
    });
});

describe('GridShell paste of a copied plain cell', () => {
    const paste_into_b1 = async (copiedFrom?: { literal?: true }) => {
        await act(async () => {
            grid_mock.props!.onCellsEdited!([{
                location: [1, 0],
                value: { kind: 'text', data: 'Budget *draft* v2' },
                ...(copiedFrom === undefined ? {} : { copiedFrom }),
            }], 'paste');
        });
    };
    const render_sheet = () => {
        grid_mock.text_for_source_row = () => ['Budget *draft* v2', 'Old', ''];
        return render_grid(
            { visible_to_source: [0, 1, 2], source_to_visible: [0, 1, 2], hidden_count: 0 },
            { edit_syntax: 'markdown' },
        );
    };

    it('keeps the asterisks of a plain cell copied inside the app', async () => {
        const { edit_session } = await render_sheet();
        // From any sheet of the workbook: only the literal mark matters.
        await paste_into_b1({ literal: true });
        const entry = edit_session!.get('0:1');
        expect(entry).toMatchObject({ value: 'Budget *draft* v2', base: 'Old' });
        expect(entry?.valueRuns).toBeUndefined();
    });

    it('marks a plain cell, and not a formula, as literal in the copy metadata', async () => {
        grid_mock.formula_for_source_cell = (_row, column) => (column === 1 ? '=A1' : undefined);
        await render_sheet();
        const metadata = (column: number) => (grid_mock.props!.getCellContent as unknown as (
            cell: [number, number],
        ) => { clipboardData?: { literal?: true } })([column, 0]).clipboardData;
        expect(metadata(0)).toMatchObject({ literal: true });
        expect(metadata(1)?.literal).toBeUndefined();
    });

    it('keeps a copied string that looks like a formula a string', async () => {
        const { edit_session } = await render_sheet();
        await act(async () => {
            grid_mock.props!.onCellsEdited!([{
                location: [1, 0],
                value: { kind: 'text', data: '=1+1' },
                copiedFrom: { literal: true },
            }], 'paste');
        });
        // Explicit plain runs: text to every layer, never a formula.
        expect(edit_session!.get('0:1')).toMatchObject({
            value: '=1+1',
            valueRuns: { runs: [{ text: '=1+1' }] },
        });
    });

    it('writes a copied string over a formula of the same text', async () => {
        grid_mock.formula_for_source_cell = (_row, column) => (column === 1 ? '=1+1' : undefined);
        grid_mock.text_for_source_row = () => ['=1+1', '2', ''];
        const { edit_session } = await render_grid(
            { visible_to_source: [0, 1, 2], source_to_visible: [0, 1, 2], hidden_count: 0 },
            { edit_syntax: 'markdown' },
        );
        await act(async () => {
            grid_mock.props!.onCellsEdited!([{
                location: [1, 0],
                value: { kind: 'text', data: '=1+1' },
                copiedFrom: { literal: true },
            }], 'paste');
        });
        expect(edit_session!.get('0:1')).toMatchObject({
            value: '=1+1',
            valueRuns: { runs: [{ text: '=1+1' }] },
        });
    });

    it('still reads other pasted text as the editor does', async () => {
        const { edit_session } = await render_sheet();
        await paste_into_b1();
        expect(edit_session!.get('0:1')).toMatchObject({
            value: 'Budget draft v2',
            valueRuns: { runs: [
                { text: 'Budget ' },
                { text: 'draft', style: { italic: true } },
                { text: ' v2' },
            ] },
        });
    });
});

describe('GridShell edit order and move provenance', () => {
    it.each([
        ['markup characters', 'Budget *draft* v2', undefined],
        ['a formula-looking string', '=1+1', { runs: [{ text: '=1+1' }] }],
    ])('moves a cut plain cell holding %s as its literal text', async (_kind, text, runs) => {
        grid_mock.text_for_source_row = () => [text, 'Old', ''];
        const store = create_edit_session_store({ session_id: 'session-1' });
        await render_grid({
            visible_to_source: [0, 1],
            source_to_visible: [0, 1, undefined],
            hidden_count: 1,
        }, {
            edit_session: store,
            edit_syntax: 'markdown',
        });

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [0, 0], value: { kind: 'text', data: '' } },
                {
                    location: [1, 0],
                    value: { kind: 'text', data: text },
                    movedFrom: [0, 0],
                    copiedFrom: { literal: true },
                },
            ], 'paste');
        });

        const destination = store.snapshot().get('0:1');
        expect(destination).toMatchObject({ value: text, movedFrom: { row: 0, col: 0 } });
        expect(destination?.valueRuns).toEqual(runs);
    });

    it('gives a cut source and destination the same move order', async () => {
        const store = create_edit_session_store({ session_id: 'session-1' });
        await render_grid({
            visible_to_source: [0, 1],
            source_to_visible: [0, 1, undefined],
            hidden_count: 1,
        }, {
            edit_session: store,
            edit_syntax: 'markdown',
        });

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [0, 0], value: { kind: 'text', data: '' } },
                {
                    location: [1, 0],
                    value: { kind: 'text', data: 'base' },
                    movedFrom: [0, 0],
                },
            ], 'paste');
        });

        const source = store.snapshot().get('0:0');
        const destination = store.snapshot().get('0:1');
        expect(source?.valueEditOrder).toBeDefined();
        expect(destination?.valueEditOrder).toBe(source?.valueEditOrder);
        expect(destination?.movedFrom).toEqual({
            row: 0,
            col: 0,
            order: source?.valueEditOrder,
            // The source held its saved value, so Save moves that stored value,
            // and its formatting (here, none).
            content: { row: 0, col: 0 },
            format: {},
        });
    });

    it('records that a cut moved no stored value when its source was already edited', async () => {
        // The source's text is the file's, but the user bolded it: Save must
        // write what was moved, not recover the plain stored string.
        const store = create_edit_session_store({ session_id: 'session-1' }, {
            '0:0': {
                value: 'base',
                base: 'base',
                valueRuns: { runs: [{ text: 'base', style: { bold: true } }] },
                formattingKnown: true,
            },
        });
        await render_grid({
            visible_to_source: [0, 1],
            source_to_visible: [0, 1, undefined],
            hidden_count: 1,
        }, {
            edit_session: store,
            edit_syntax: 'markdown',
        });

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [0, 0], value: { kind: 'text', data: '' } },
                {
                    location: [1, 0],
                    // What the grid's copy writes for the cell: its plain text.
                    value: { kind: 'text', data: 'base' },
                    movedFrom: [0, 0],
                },
            ], 'paste');
        });

        const moved = store.snapshot().get('0:1');
        expect(moved?.movedFrom?.content).toBeNull();
        // The pending bold moves with it.
        expect(moved?.valueRuns).toEqual({ runs: [{ text: 'base', style: { bold: true } }] });
    });

    it('orders an explicit same-formula paste after a move but ignores an unchanged edit close', async () => {
        grid_mock.text_for_source_row = () => ['source', 'destination', 'source'];
        grid_mock.formula_for_source_cell = (row, col) => row === 0 && col === 2 ? '=A1' : undefined;
        const store = create_edit_session_store({ session_id: 'session-1' });
        await render_grid({
            visible_to_source: [0, 1, 2],
            source_to_visible: [0, 1, 2],
            hidden_count: 0,
        }, {
            edit_session: store,
            edit_syntax: 'markdown',
        });

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [0, 0], value: { kind: 'text', data: '' } },
                {
                    location: [1, 0],
                    value: { kind: 'text', data: 'source' },
                    movedFrom: [0, 0],
                },
            ], 'paste');
        });
        const move_order = store.get('0:1')?.valueEditOrder;
        expect(move_order).toBeDefined();

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [2, 0], value: { kind: 'text', data: '=A1' } },
            ], 'edit');
        });
        expect(store.get('0:2')).toBeUndefined();

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [2, 0], value: { kind: 'text', data: '=A1' } },
            ], 'paste');
        });
        expect(store.get('0:2')).toMatchObject({
            value: '=A1',
            base: '=A1',
            formattingKnown: true,
        });
        expect(store.get('0:2')?.valueEditOrder).toBeGreaterThan(move_order!);
    });

    it('floors new edit orders above restored durable move provenance', async () => {
        grid_mock.text_for_source_row = () => ['source', 'destination', '=A1'];
        const restored_order = Date.now() * 1_000 + 1_000_000;
        const store = create_edit_session_store({ session_id: 'session-1' }, {
            '0:0': { value: '', base: 'source', valueEditOrder: restored_order },
            '0:1': {
                value: 'source',
                base: 'destination',
                movedFrom: { row: 0, col: 0, order: restored_order },
                valueEditOrder: restored_order,
            },
        });
        await render_grid({
            visible_to_source: [0, 1, 2],
            source_to_visible: [0, 1, 2],
            hidden_count: 0,
        }, {
            edit_session: store,
            edit_syntax: 'markdown',
        });

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [0, 0], value: { kind: 'text', data: 'replacement' } },
            ], 'edit');
        });
        const refill_order = store.get('0:0')?.valueEditOrder;
        expect(refill_order).toBeGreaterThan(restored_order);

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [2, 0], value: { kind: 'text', data: '=A1' } },
            ], 'paste');
        });
        expect(store.get('0:2')?.valueEditOrder).toBeGreaterThan(refill_order!);
    });

    it('floors formula orders above provenance restored on another worksheet', async () => {
        grid_mock.text_for_source_row = () => ['base', 'middle', '=A1'];
        const workbook_floor = Date.now() * 1_000 + 1_000_000;
        const store = create_edit_session_store({ session_id: 'session-1' });
        await render_grid({
            visible_to_source: [0, 1, 2],
            source_to_visible: [0, 1, 2],
            hidden_count: 0,
        }, {
            edit_session: store,
            edit_syntax: 'markdown',
            value_edit_order_floor: workbook_floor,
        });

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [2, 0], value: { kind: 'text', data: '=A1' } },
            ], 'paste');
        });

        expect(store.get('0:2')?.valueEditOrder).toBeGreaterThan(workbook_floor);
    });

    it.each([
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER - 1,
    ])('rebases hydrated edit order %s before issuing another', async (hydrated_order) => {
        grid_mock.text_for_source_row = () => ['restored', 'middle', '=A1'];
        const state = decode_stored_per_file_state({
            pendingEdits: [{
                cells: {
                    '0:0': {
                        value: 'restored',
                        base: 'base',
                        valueEditOrder: hydrated_order,
                    },
                },
            }],
        }) as PerFileState;
        const store = create_edit_session_store(
            { session_id: 'session-1' },
            state.pendingEdits?.[0]?.cells,
        );
        await render_grid({
            visible_to_source: [0, 1, 2],
            source_to_visible: [0, 1, 2],
            hidden_count: 0,
        }, {
            edit_session: store,
            edit_syntax: 'markdown',
        });
        const restored_order = store.get('0:0')?.valueEditOrder;
        expect(store.get('0:0')).toMatchObject({ value: 'restored', base: 'base' });
        expect(restored_order).toEqual(expect.any(Number));
        expect(restored_order).toBeLessThan(hydrated_order);

        await act(async () => {
            grid_mock.props!.onCellsEdited!([
                { location: [2, 0], value: { kind: 'text', data: '=A1' } },
            ], 'paste');
        });

        expect(store.get('0:2')?.valueEditOrder).toBeGreaterThan(restored_order!);
    });

    it('discard_keys removes both halves of a pending move', async () => {
        const store = create_edit_session_store({ session_id: 'session-1' });
        store.install(
            { session_id: 'session-1' },
            {
                '0:0': { value: '', base: 'base', valueEditOrder: 7 },
                '0:1': {
                    value: 'base',
                    base: 'other',
                    movedFrom: { row: 0, col: 0, order: 7 },
                    valueEditOrder: 7,
                },
            },
        );
        const { editing_ref } = await render_grid(undefined, {
            edit_session: store,
            generation: 1,
        });

        await act(async () => { editing_ref.current!.discard_keys(['0:1']); });

        expect(Object.fromEntries(store.snapshot())).toEqual({});
    });
});

describe('GridShell host-rejected save keys', () => {
    it('discard_keys drops a host-named edit that discard_conflicted retains', async () => {
        // Display row 0 shows source row 5, and source row 5's text still matches
        // the edit's base, so is_entry_conflicted is false for it — the residency /
        // agreement gate that makes discard_conflicted a no-op here.
        grid_mock.source_row_for_display = (display_row: number) => (
            display_row === 0 ? 5 : display_row + 100
        );
        grid_mock.text_for_source_row = (source_row: number) => (
            source_row === 5 ? ['five-a', 'five-b', 'five-c'] : ['', '', '']
        );
        const store = create_edit_session_store({ session_id: 'session-1' });
        const { editing_ref } = await render_grid(undefined, {
            edit_session: store,
            generation: 1,
        });

        await edit_cell('typed');
        expect(Object.keys(Object.fromEntries(store.snapshot()))).toEqual(['5:0']);

        await act(async () => { editing_ref.current!.discard_conflicted(); });
        expect(Object.fromEntries(store.snapshot())).toHaveProperty('5:0');

        await act(async () => { editing_ref.current!.discard_keys(['5:0']); });
        expect(Object.fromEntries(store.snapshot())).toEqual({});
    });

    it('reports a host-named key as conflicted only while the store holds it', async () => {
        const statuses: { conflicted: readonly string[] }[] = [];
        const store = create_edit_session_store({ session_id: 'session-1' });
        const { editing_ref } = await render_grid(undefined, {
            edit_session: store,
            generation: 1,
            host_rejected_keys: ['0:0'],
            on_editing_change: (status) => { statuses.push(status); },
        });

        // Before any edit exists there is nothing to mark: a stale rejection must
        // not tint a cell the store does not hold.
        expect(statuses.at(-1)!.conflicted).toEqual([]);

        // The edit's base agrees with the source, so the webview derives no
        // conflict of its own — the union is the only thing that can report it.
        await edit_cell('typed');
        expect(statuses.at(-1)!.conflicted).toEqual(['0:0']);

        await act(async () => { editing_ref.current!.discard_keys(['0:0']); });
        expect(statuses.at(-1)!.conflicted).toEqual([]);
    });
});

describe('GridShell editing with no session held yet', () => {
    /** A grant App can settle from the test, like the host answering. */
    function session_request() {
        let settle!: (granted: boolean) => void;
        const request = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve; }));
        return { request, grant: () => settle(true), refuse: () => settle(false) };
    }
    const no_session = { editing_session_held: false, edit_session_id: undefined } as const;
    const flush = async () => { await act(async () => { await Promise.resolve(); }); };

    it('lets a cell answer an editing gesture, and asks the grid to check first', async () => {
        const { request } = session_request();
        await render_grid(undefined, { ...no_session, on_request_edit_session: request });

        const cell = grid_mock.props!.getCellContent!([0, 0]);
        expect(cell.allowOverlay).toBe(true);
        expect(cell.readonly).not.toBe(true);
        expect(grid_mock.props!.onOverlayOpenRequest).toBeTypeOf('function');
        expect(grid_mock.props!.onPasteAdmission).toBeTypeOf('function');
        // Nothing was asked of the host for merely being shown.
        expect(request).not.toHaveBeenCalled();
    });

    it('offers no editing gesture when no session can be requested', async () => {
        await render_grid(undefined, no_session);

        expect(grid_mock.props!.getCellContent!([0, 0]).allowOverlay).toBe(false);
        expect(grid_mock.props!.onOverlayOpenRequest).toBeUndefined();
        // The paste hook is always there (it is where a paste takes its
        // ticket), and answers that there is nothing to paste into.
        await expect(grid_mock.props!.onPasteAdmission!(Promise.resolve())).resolves.toBe(false);
        expect(grid_mock.props!.onPaste).toBe(false);
    });

    it('answers a gesture waiting on the session no when its grid went away before the grant', async () => {
        const { request, grant } = session_request();
        await render_grid(undefined, { ...no_session, on_request_edit_session: request });
        let admitted: unknown;
        const admission = grid_mock.props!.onPasteAdmission!(Promise.resolve()) as Promise<unknown>;
        void admission.then((answer) => { admitted = answer; });
        expect(request).toHaveBeenCalledTimes(1);

        // The grid goes away (another sheet, a reload) while the host answers.
        await act(async () => root!.unmount());
        root = null;
        grant();
        await vi.waitFor(() => expect(admitted).toBe(false));
    });

    it('holds an editor request for the session and opens it on the grant, with what was typed', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender, editing_ref } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        // The first key starts the edit; the grid opens nothing itself.
        expect(grid_mock.props!.onOverlayOpenRequest!([0, 0], 'h')).toBe(true);
        expect(request).toHaveBeenCalledTimes(1);
        expect(grid_mock.open_overlay).not.toHaveBeenCalled();
        expect(editing_ref.current!.session_busy()).toBe(true);
        // Keys typed while the host answers belong to the same edit.
        expect(grid_mock.props!.onOverlayOpenRequest!([0, 0], 'i')).toBe(true);
        expect(request).toHaveBeenCalledTimes(1);

        grant();
        await flush();
        // Granted, but the grid that holds the session has not rendered yet.
        expect(grid_mock.open_overlay).not.toHaveBeenCalled();
        await rerender({ editing_session_held: true, edit_session_id: 'session-1', on_request_edit_session: undefined });
        await flush();

        expect(grid_mock.open_overlay).toHaveBeenCalledTimes(1);
        expect(grid_mock.open_overlay).toHaveBeenCalledWith([0, 0], 'h');
        expect(overlay.input()!.value).toBe('hi');
        // Under the session the grid opens editors itself again: Glide
        // still asks, and is told to go ahead.
        expect(grid_mock.props!.onOverlayOpenRequest!([0, 0], 'x')).toBe(false);
        // In use while the editor is open.
        expect(editing_ref.current!.session_busy()).toBe(true);
        await overlay.unmount();
    });

    /** A key on the grid, as Glide hands it to GridShell before acting on it. */
    function grid_key(key: string, mods: { shiftKey?: boolean; altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean } = {}) {
        const args = {
            key,
            altKey: false,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            ...mods,
            rawEvent: { code: '', target: document.createElement('canvas') },
            cancel: vi.fn(),
            preventDefault: vi.fn(),
        };
        grid_mock.props!.onKeyDown!(args);
        return args;
    }
    async function select_cell(cell: [number, number]) {
        await act(async () => {
            grid_mock.props!.onGridSelectionChange!({
                current: { cell, range: { x: cell[0], y: cell[1], width: 1, height: 1 }, rangeStack: [] },
                columns: CompactSelection.empty(),
                rows: CompactSelection.empty(),
            });
        });
    }
    const selected_cell = () => (grid_mock.props!.gridSelection as any).current.cell;
    /** Three visible columns, so Tab has somewhere to go. */
    const three_columns = {
        visible_to_source: [0, 1, 2],
        source_to_visible: [0, 1, 2],
        hidden_count: 0,
    };
    /**
     * Glide's openOverlay: it opens only on the cell the grid has rendered as
     * selected, mounts the editor before it returns, and closes the editor
     * once it finishes. `finished` lists what each editor finished with.
     */
    function open_editors_as_glide_does() {
        const finished: unknown[] = [];
        const roots: Root[] = [];
        grid_mock.open_overlay.mockImplementation((cell, initial) => {
            const selected = grid_mock.props!.gridSelection?.current?.cell;
            if (selected?.[0] !== cell[0] || selected?.[1] !== cell[1]) return false;
            const props = grid_mock.props as unknown as {
                provideEditor: (content: unknown) => { editor: React.ComponentType<Record<string, unknown>> };
            };
            const value = grid_mock.props!.getCellContent!(cell);
            const { editor } = props.provideEditor(value);
            function Overlay() {
                const [open, set_open] = React.useState(true);
                if (!open) return null;
                return React.createElement(editor, {
                    value,
                    initialValue: initial,
                    onChange: vi.fn(),
                    onFinishedEditing: (next: unknown) => {
                        finished.push(next === undefined ? undefined : (next as { data: string }).data);
                        set_open(false);
                        return true;
                    },
                });
            }
            const clip = document.body.appendChild(document.createElement('div'));
            clip.className = 'gdg-clip-region';
            const editor_root = createRoot(clip);
            roots.push(editor_root);
            flushSync(() => editor_root.render(React.createElement(Overlay)));
            return true;
        });
        return {
            finished,
            input: () => document.querySelector<HTMLInputElement | HTMLTextAreaElement>('.cell-editor-input'),
            unmount: async () => { await act(async () => { for (const r of roots) r.unmount(); }); },
        };
    }
    it.each(['append', 'clear', 'type over', 'paste'])('tracks literal equals text through the overlay (%s)', async (gesture) => {
        grid_mock.text_for_source_row = () => ['=1+2', '', ''];
        const { editing_ref, edit_session } = await render_grid(three_columns, { edit_syntax: 'markdown' });
        const overlay = open_editors_as_glide_does();
        await select_cell([0, 0]);
        try {
            act(() => { grid_mock.open_overlay([0, 0], gesture === 'type over' ? '=' : undefined); });
            const input = overlay.input()!;
            expect(input.value).toBe(gesture === 'type over' ? '=' : '=1+2');
            const change = (value: string) => act(() => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });
            if (gesture === 'clear') change('');
            if (gesture === 'paste') {
                act(() => {
                    grid_mock.props!.onCellsEdited!([{
                        location: [0, 0], value: { kind: 'text', data: '=1+2' },
                    }], 'paste');
                });
            } else {
                change(gesture === 'append' ? '=1+2 **today**' : '=1+2');
                expect(editing_ref.current!.has_uncommitted_changes()).toBe(true);
                if (gesture === 'clear') expect(await request_save(editing_ref)).toBe(true);
                else await edit_cell(input.value);
            }
            const entry = edit_session!.get('0:0')!;
            if (gesture === 'append') {
                expect(entry.value).toBe('=1+2 today');
                expect(entry.valueRuns?.runs).toEqual([{ text: '=1+2 ' }, { text: 'today', style: { bold: true } }]);
            } else {
                expect(entry.value).toBe('=1+2');
                expect(entry.valueRuns).toBeUndefined();
                expect(entry.valueEditOrder).toBeDefined();
            }
        } finally {
            await overlay.unmount();
        }
    });

    it.each([
        ['=1+2', ['Backspace', '=', '2', '+', '3']],
        ['=1+2', ['=', '2', '+', '3']],
        ['=', ['=', '2', '+', '3']],
    ] as const)('starts fresh when replacing %s with held keys %j', async (original, keys) => {
        grid_mock.text_for_source_row = () => [original, '', ''];
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender, editing_ref, edit_session } = await render_grid(three_columns, {
            ...no_session, edit_syntax: 'markdown', on_request_edit_session: request,
        });
        await select_cell([0, 0]);
        try {
            expect(grid_mock.props!.onOverlayOpenRequest!([0, 0], undefined)).toBe(true);
            for (const key of keys) grid_key(key);
            await grant_session(grant, rerender);
            expect(overlay.input()!.value).toBe('=2+3');
            expect(await request_save(editing_ref)).toBe(true);
            expect(edit_session!.get('0:0')).toMatchObject({ value: '=2+3' });
            expect(edit_session!.get('0:0')?.valueRuns).toBeUndefined();
        } finally {
            await overlay.unmount();
        }
    });

    it.each([
        'undo clear', 'replace all', 'replace same', 'undo replacement', 'redo replacement', 'partial edit',
    ])('restores text and formula intent together in the editor (%s)', async (gesture) => {
        grid_mock.text_for_source_row = () => ['=1+2', '', ''];
        const { editing_ref, edit_session } = await render_grid(three_columns, { edit_syntax: 'markdown' });
        const overlay = open_editors_as_glide_does();
        await select_cell([0, 0]);
        try {
            act(() => { grid_mock.open_overlay([0, 0], undefined); });
            const input = overlay.input()!;
            const change = (value: string, inputType: string) => act(() => {
                input.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType }));
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
                input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
            });
            if (gesture === 'partial edit') input.setSelectionRange(1, input.value.length);
            else input.select();
            if (gesture === 'undo clear') change('', 'deleteContentBackward');
            else change(gesture === 'replace same' ? '=1+2' : '=SUM(1,2)', 'insertText');
            if (gesture.startsWith('undo') || gesture.startsWith('redo')) change('=1+2', 'historyUndo');
            if (gesture === 'redo replacement') change('=SUM(1,2)', 'historyRedo');
            expect(editing_ref.current!.has_uncommitted_changes()).toBe(!gesture.startsWith('undo'));
            await edit_cell(input.value);
            const entry = edit_session!.get('0:0');
            if (gesture.startsWith('undo')) expect(entry).toBeUndefined();
            else if (gesture === 'partial edit') expect(entry?.valueRuns?.runs).toEqual([{ text: '=SUM(1,2)' }]);
            else {
                expect(entry?.value).toBe(input.value);
                expect(entry?.valueRuns).toBeUndefined();
                expect(entry?.valueEditOrder).toBeDefined();
            }
        } finally {
            await overlay.unmount();
        }
    });

    /** Grant the session, and render the grid that holds it, as App does. */
    async function grant_session(
        grant: () => void,
        rerender: (overrides: Record<string, unknown>) => Promise<void>,
        overrides: Record<string, unknown> = {},
    ) {
        grant();
        await flush();
        await rerender({ editing_session_held: true, edit_session_id: 'session-1', on_request_edit_session: undefined, ...overrides });
        await flush();
    }

    it('keeps a space, and every key the editor would take, typed while the session is on its way', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'N');
        const typed = [
            grid_key('e'), grid_key('w'),
            // Glide alone takes Space to activate the cell, Shift+Space to
            // select the row, Backspace to clear it, and an arrow to move.
            grid_key(' '), grid_key('Y'), grid_key('x'), grid_key('Backspace'),
            grid_key('o'), grid_key('ArrowLeft'), grid_key(' ', { shiftKey: true }),
            grid_key('Enter', { shiftKey: true }), grid_key('é', { altKey: true }),
        ];
        for (const args of typed) {
            expect(args.cancel).toHaveBeenCalled();
            expect(args.preventDefault).toHaveBeenCalled();
        }
        // A shortcut is still the app's.
        expect(grid_key('z', { metaKey: true }).cancel).not.toHaveBeenCalled();
        expect(selected_cell()).toEqual([0, 0]);

        await grant_session(grant, rerender);
        expect(grid_mock.open_overlay).toHaveBeenCalledWith([0, 0], 'N');
        // The left arrow moved the caret back over the "o", as it would
        // have in the open editor.
        expect(overlay.input()!.value).toBe('New Y \néo');
        await overlay.unmount();
    });

    it('moves the caret for arrows typed while the session is on its way', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'a');
        for (const key of ['b', 'ArrowLeft', 'c', 'Home', '<', 'End', '>', 'ArrowLeft', 'ArrowLeft', 'ArrowRight', '|']) {
            expect(grid_key(key).cancel).toHaveBeenCalled();
        }
        expect(selected_cell()).toEqual([0, 0]);

        await grant_session(grant, rerender);
        expect(overlay.input()!.value).toBe('<acb|>');
        // The caret is left where the keys put it, for the next key typed.
        expect(overlay.input()!.selectionStart).toBe(5);
        expect(overlay.input()!.selectionEnd).toBe(5);
        await overlay.unmount();
    });

    it('starts from what is typed after Enter opened the editor, as the open editor would', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        // Enter (or Space, or a double click) opens on the cell's own value,
        // all of it selected, so the first key typed replaces it.
        grid_mock.props!.onOverlayOpenRequest!([0, 0], undefined);
        grid_key('a');
        grid_key(' ');
        grid_key('b');

        await grant_session(grant, rerender);
        expect(grid_mock.open_overlay).toHaveBeenCalledWith([0, 0], undefined);
        expect(overlay.input()!.value).toBe('a b');
        await overlay.unmount();
    });

    it('opens the cell\'s own value for keys after Enter, and puts the caret where an arrow sends it', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], undefined);
        grid_key('ArrowRight');
        grid_key('!');

        await grant_session(grant, rerender);
        expect(overlay.input()!.value).toBe('base!');
        await overlay.unmount();
    });

    it('commits on the grant for a Tab typed before it, and starts the next edit where it moves to', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(three_columns, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'H');
        grid_key('i');
        expect(grid_key('Tab').cancel).toHaveBeenCalled();
        // Under a session the commit would have moved the selection, and
        // these would start an edit in the next cell.
        expect(grid_key('Shift', { shiftKey: true }).cancel).toHaveBeenCalled();
        expect(grid_key('T', { shiftKey: true }).cancel).toHaveBeenCalled();
        for (const key of ['h', 'e', 'r', 'e']) expect(grid_key(key).cancel).toHaveBeenCalled();
        // The grid is kept from moving out from under the commit.
        expect(selected_cell()).toEqual([0, 0]);

        await grant_session(grant, rerender, { column_projection: three_columns });
        expect(overlay.finished).toEqual(['Hi']);
        expect(grid_mock.open_overlay.mock.calls).toEqual([[[0, 0], 'H'], [[1, 0], 'T']]);
        expect(selected_cell()).toEqual([1, 0]);
        expect(overlay.input()!.value).toBe('There');
        await overlay.unmount();
    });

    it('starts the next edit with a character typed on any layout after a held commit', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(three_columns, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        // The grid starts an edit for ж as it does for an ASCII letter.
        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'ж');
        for (const key of ['é', 'Tab', 'ü', 'ß']) expect(grid_key(key).cancel).toHaveBeenCalled();

        await grant_session(grant, rerender, { column_projection: three_columns });
        expect(overlay.finished).toEqual(['жé']);
        expect(grid_mock.open_overlay.mock.calls).toEqual([[[0, 0], 'ж'], [[1, 0], 'ü']]);
        expect(selected_cell()).toEqual([1, 0]);
        expect(overlay.input()!.value).toBe('üß');
        await overlay.unmount();
    });

    it('renders the cell a Tab moves to before the next task, so a key typed at once edits there', async () => {
        const overlay = open_editors_as_glide_does();
        await render_grid(three_columns);
        await select_cell([0, 0]);
        await act(async () => { grid_mock.open_overlay([0, 0], 'a'); });
        const input = overlay.input()!;
        expect(input.value).toBe('a');

        // Outside act, as a key reaches the page: React renders a key's own
        // updates in a microtask, and anything else in a later task, after
        // which the next key may already have arrived. Glide opens the editor
        // for that key at the cell it last rendered as selected.
        const act_environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
        act_environment.IS_REACT_ACT_ENVIRONMENT = false;
        try {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
            for (let i = 0; i < 10; i += 1) await Promise.resolve();
            expect(overlay.finished).toEqual(['a']);
            expect(selected_cell()).toEqual([1, 0]);
        } finally {
            act_environment.IS_REACT_ACT_ENVIRONMENT = true;
        }
        await flush();
        await overlay.unmount();
    });

    it('replays every edit a run of Tabs and Spaces leads to before the grant', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(three_columns, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'a');
        // Space after a commit opens the next cell on its own value.
        for (const key of ['Tab', ' ', 'ArrowLeft', '<', 'Tab', 'c']) grid_key(key);

        await grant_session(grant, rerender, { column_projection: three_columns });
        expect(overlay.finished).toEqual(['a', '<middle']);
        expect(selected_cell()).toEqual([2, 0]);
        expect(overlay.input()!.value).toBe('c');
        await overlay.unmount();
    });

    it('refuses a formula it cannot edit when a Space after a held Tab opens it, as the grid does', async () => {
        // A formula that cannot be rendered while a row is being inserted, in
        // the cell the Tab moves to.
        const formula_anchor_workbook = webview_formula_workbook(true, [{
            name: 'Sheet1',
            sourceRowCount: 1,
            columnCount: 3,
        }], () => ({
            ...EMPTY_PENDING_STRUCTURAL_CHANGES,
            appendedRows: [{ id: 'i1', origin: 'insert', cells: {}, formatTemplateId: 't', createdOrder: 1 }],
            rowLayout: {
                runs: [{ kind: 'pending', ids: ['i1'] }, { kind: 'source', start: 0, count: 1 }],
                removedSourceRows: [],
                discardedPendingRows: [],
            },
        }));
        const unrenderable = {
            edit_syntax: 'markdown' as const,
            formula_anchor_workbook,
            initial_edits: { '0:1': { value: '=SUM(INDEX(A:A,MATCH("x",A:A,0)):B5)+C3', base: '' } },
        };
        const refusal = {
            type: 'showWarning',
            message: expect.stringMatching(/can't be edited/),
        };
        // Under a session, Space on that cell activates it, and the grid refuses.
        const open = await render_grid(three_columns, unrenderable);
        await act(async () => { (grid_mock.props as any).onCellActivated([1, 0]); });
        expect(open.post_message).toHaveBeenCalledWith(refusal);
        await act(async () => root!.unmount());
        container?.remove();

        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender, post_message } = await render_grid(three_columns, {
            ...no_session,
            ...unrenderable,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'x');
        grid_key('Tab');
        grid_key(' ');

        await grant_session(grant, rerender);
        expect(post_message).toHaveBeenCalledWith(refusal);
        await overlay.unmount();
    });

    it('replays nothing after a commit once a key only the grid acts on is typed', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(three_columns, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'a');
        for (const key of ['Tab', 'b', 'Tab']) grid_key(key);
        // Under a session this would move the selection on again; the keys
        // after it cannot be placed where they would have gone.
        for (const key of ['ArrowLeft', 'c']) expect(grid_key(key).cancel).toHaveBeenCalled();
        expect(selected_cell()).toEqual([0, 0]);

        await grant_session(grant, rerender, { column_projection: three_columns });
        expect(overlay.finished).toEqual(['a', 'b']);
        expect(grid_mock.open_overlay).toHaveBeenCalledTimes(2);
        expect(selected_cell()).toEqual([2, 0]);
        expect(overlay.input()).toBeNull();
        await overlay.unmount();
    });

    /** A request every gesture joins until the host answers, as App's is. */
    function joined_session_request() {
        let settle!: (granted: boolean) => void;
        const answer = new Promise<boolean>((resolve) => { settle = resolve; });
        return { request: vi.fn(() => answer), grant: () => settle(true) };
    }

    it('cancels the edit for an Escape typed while the session is on its way, and lets the session go', async () => {
        const { request, grant } = joined_session_request();
        const on_edit_session_idle = vi.fn();
        const overlay = open_editors_as_glide_does();
        const { rerender, editing_ref } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
            on_edit_session_idle,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'a');
        grid_key('b');
        expect(editing_ref.current!.typing_held()).toBe(true);
        // Kept from the grid, which would clear the selection: the open
        // editor takes Escape for itself.
        const escape = grid_key('Escape');
        expect(escape.cancel).toHaveBeenCalled();
        expect(escape.preventDefault).toHaveBeenCalled();
        expect(selected_cell()).toEqual([0, 0]);
        expect(editing_ref.current!.typing_held()).toBe(false);
        // The session is still on its way.
        expect(editing_ref.current!.session_busy()).toBe(true);
        on_edit_session_idle.mockClear();

        await grant_session(grant, rerender);
        expect(grid_mock.open_overlay).not.toHaveBeenCalled();
        expect(overlay.input()).toBeNull();
        expect(on_edit_session_idle).toHaveBeenCalled();
        expect(editing_ref.current!.session_busy()).toBe(false);
    });

    it('takes keys after a held Escape as the grid would after the editor closed', async () => {
        const { request, grant } = joined_session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'a');
        grid_key('b');
        grid_key('Escape');
        // Glide starts a new edit for the next key, in the same cell.
        expect(grid_key('x').cancel).not.toHaveBeenCalled();
        expect(grid_mock.props!.onOverlayOpenRequest!([0, 0], 'x')).toBe(true);
        grid_key('y');

        await grant_session(grant, rerender);
        expect(grid_mock.open_overlay.mock.calls).toEqual([[[0, 0], 'x']]);
        expect(overlay.input()!.value).toBe('xy');
        expect(overlay.finished).toEqual([]);
        await overlay.unmount();
    });

    it('cancels only the edit after a held commit on Escape', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(three_columns, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'a');
        for (const key of ['Tab', 'b', 'c', 'Escape', 'd']) expect(grid_key(key).cancel).toHaveBeenCalled();

        await grant_session(grant, rerender, { column_projection: three_columns });
        // "a" is committed; "bc" never opens, and "d" starts over in its cell.
        expect(overlay.finished).toEqual(['a']);
        expect(grid_mock.open_overlay.mock.calls).toEqual([[[0, 0], 'a'], [[1, 0], 'd']]);
        expect(selected_cell()).toEqual([1, 0]);
        expect(overlay.input()!.value).toBe('d');
        await overlay.unmount();
    });

    it('keeps Cmd and Ctrl with a caret key from the grid while the session is on its way', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(three_columns, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([1, 0]);

        grid_mock.props!.onOverlayOpenRequest!([1, 0], 'a');
        // On the grid these jump to the edge of the data, out from under the edit.
        for (const args of [
            grid_key('ArrowLeft', { metaKey: true }), grid_key('ArrowDown', { metaKey: true }),
            grid_key('Home', { ctrlKey: true }), grid_key('End', { ctrlKey: true, shiftKey: true }),
        ]) {
            expect(args.cancel).toHaveBeenCalled();
            expect(args.preventDefault).toHaveBeenCalled();
        }
        // Other shortcuts are still the app's.
        expect(grid_key('z', { metaKey: true }).cancel).not.toHaveBeenCalled();
        expect(selected_cell()).toEqual([1, 0]);

        await grant_session(grant, rerender, { column_projection: three_columns });
        expect(grid_mock.open_overlay).toHaveBeenCalledWith([1, 0], 'a');
        expect(overlay.input()!.value).toBe('a');
        await overlay.unmount();
    });

    it('commits all the lines of a held edit for an Enter typed after a held line break', async () => {
        const { request, grant } = session_request();
        const overlay = open_editors_as_glide_does();
        const { rerender } = await render_grid(three_columns, {
            ...no_session,
            on_request_edit_session: request,
        });
        await select_cell([0, 0]);

        grid_mock.props!.onOverlayOpenRequest!([0, 0], 'a');
        grid_key('Enter', { shiftKey: true });
        grid_key('b');
        grid_key('Tab');

        await grant_session(grant, rerender, { column_projection: three_columns });
        // The editor has switched to lines, and has every key, before the Tab
        // commits it.
        expect(overlay.finished).toEqual(['a\nb']);
        await overlay.unmount();
    });

    it('lets the session go once an editor that mounted inside openOverlay is cancelled', async () => {
        const { request, grant } = session_request();
        const { rerender, editing_ref } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });
        // Glide's openOverlay mounts the editor before it returns.
        const editor_root = createRoot(document.createElement('div'));
        grid_mock.open_overlay.mockImplementationOnce((cell) => {
            const props = grid_mock.props as unknown as {
                provideEditor: (content: unknown) => { editor: React.ComponentType<Record<string, unknown>> };
            };
            const value = grid_mock.props!.getCellContent!(cell);
            const { editor } = props.provideEditor(value);
            flushSync(() => editor_root.render(React.createElement(editor, {
                value,
                onChange: vi.fn(),
                onFinishedEditing: vi.fn(),
            })));
            return true;
        });

        grid_mock.props!.onOverlayOpenRequest!([0, 0], undefined);
        grant();
        await flush();
        await rerender({ editing_session_held: true, edit_session_id: 'session-1', on_request_edit_session: undefined });
        await flush();
        expect(grid_mock.open_overlay).toHaveBeenCalledTimes(1);
        expect(editing_ref.current!.session_busy()).toBe(true);

        // Escape closes it with nothing changed.
        await act(async () => { editor_root.unmount(); });
        expect(editing_ref.current!.session_busy()).toBe(false);
    });

    it('drops the editor request when the host refuses, and says the session is not in use', async () => {
        const { request, refuse } = session_request();
        const on_edit_session_idle = vi.fn();
        const { editing_ref } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
            on_edit_session_idle,
        });

        grid_mock.props!.onOverlayOpenRequest!([0, 0], undefined);
        refuse();
        await flush();

        expect(grid_mock.open_overlay).not.toHaveBeenCalled();
        expect(editing_ref.current!.session_busy()).toBe(false);
        expect(on_edit_session_idle).toHaveBeenCalled();
        // The next gesture asks again rather than joining a request that ended.
        grid_mock.props!.onOverlayOpenRequest!([0, 0], undefined);
        expect(request).toHaveBeenCalledTimes(2);
    });

    it('applies a delete made before the session existed once it is granted', async () => {
        const { request, grant } = session_request();
        const { rerender, edit_session } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });

        let result: unknown;
        await act(async () => {
            result = grid_mock.props!.onCellsEdited!(
                [{ location: [0, 0], value: { kind: 'text', data: '' } }],
                'delete',
            );
        });
        // Not applied yet, and not lost: the session is on its way.
        expect(result).toBe('refused');
        expect(request).toHaveBeenCalledTimes(1);
        expect(edit_session!.snapshot().size).toBe(0);

        grant();
        await flush();
        await rerender({ editing_session_held: true, edit_session_id: 'session-1', on_request_edit_session: undefined });
        await flush();

        expect([...edit_session!.snapshot()]).toEqual([
            ['0:0', expect.objectContaining({ value: '', base: 'base' })],
        ]);
    });

    it('does not replay a delete when the host refuses', async () => {
        const { request, refuse } = session_request();
        const { edit_session } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });

        await act(async () => {
            grid_mock.props!.onCellsEdited!(
                [{ location: [0, 0], value: { kind: 'text', data: '' } }],
                'delete',
            );
        });
        refuse();
        await flush();

        expect(edit_session!.snapshot().size).toBe(0);
    });

    it('makes a paste wait for the session', async () => {
        const { request, grant } = session_request();
        const { rerender } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
        });

        let admitted = false;
        void Promise.resolve(grid_mock.props!.onPasteAdmission!(new Promise(() => {}))).then(() => { admitted = true; });
        await flush();
        expect(request).toHaveBeenCalledTimes(1);
        expect(admitted).toBe(false);

        grant();
        await flush();
        await rerender({ editing_session_held: true, edit_session_id: 'session-1', on_request_edit_session: undefined });
        await flush();

        expect(admitted).toBe(true);
        // And the grid it resumes against accepts the paste.
        expect(grid_mock.props!.onPaste).not.toBe(false);
    });

    it('holds the session until a paste has run, then says it is not in use', async () => {
        const { request, grant } = session_request();
        const on_edit_session_idle = vi.fn();
        const { rerender, editing_ref } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
            on_edit_session_idle,
        });

        let settle_paste!: () => void;
        void grid_mock.props!.onPasteAdmission!(new Promise((resolve) => { settle_paste = resolve; }));
        await grant_session(grant, rerender);
        // Granted, but the paste has yet to run: releasing now would race it.
        expect(editing_ref.current!.session_busy()).toBe(true);
        on_edit_session_idle.mockClear();

        // A paste of what the cells already hold changes no store, so nothing
        // else would ask App to release the session it was granted.
        settle_paste();
        await flush();
        expect(editing_ref.current!.session_busy()).toBe(false);
        expect(on_edit_session_idle).toHaveBeenCalled();
    });

    it('says the session is not in use after a paste the host refused', async () => {
        const { request, refuse } = session_request();
        const on_edit_session_idle = vi.fn();
        const { editing_ref } = await render_grid(undefined, {
            ...no_session,
            on_request_edit_session: request,
            on_edit_session_idle,
        });

        let settle_paste!: () => void;
        void grid_mock.props!.onPasteAdmission!(new Promise((resolve) => { settle_paste = resolve; }));
        refuse();
        await flush();
        expect(editing_ref.current!.session_busy()).toBe(true);
        on_edit_session_idle.mockClear();

        settle_paste();
        await flush();
        expect(editing_ref.current!.session_busy()).toBe(false);
        expect(on_edit_session_idle).toHaveBeenCalled();
    });

    it('reports an edit gesture the header fence refuses, and nothing else', async () => {
        const { request } = session_request();
        const on_edit_paused_gesture = vi.fn();
        for (const held of [true, false]) {
            const { rerender, edit_session } = await render_grid(three_columns, held
                ? {}
                : { ...no_session, on_request_edit_session: request });
            await rerender({ edits_paused: true, on_edit_paused_gesture });
            await select_cell([1, 0]);

            // Navigating and copying are not edits.
            on_edit_paused_gesture.mockClear();
            grid_key('ArrowRight');
            grid_key('c', { metaKey: true });
            grid_key('Escape');
            expect(on_edit_paused_gesture).not.toHaveBeenCalled();

            // Typing, deleting, Enter, paste, cut and a double-click are.
            for (const [key, mods] of [
                ['x', {}],
                ['h', {}],
                ['Delete', {}],
                ['Backspace', {}],
                ['Enter', {}],
                ['v', { metaKey: true }],
                ['x', { ctrlKey: true }],
            ] as const) {
                on_edit_paused_gesture.mockClear();
                grid_key(key, mods);
                expect(on_edit_paused_gesture, key).toHaveBeenCalledTimes(1);
            }
            on_edit_paused_gesture.mockClear();
            await act(async () => { (grid_mock.props as any).onCellActivated([1, 0]); });
            expect(on_edit_paused_gesture).toHaveBeenCalledTimes(1);
            // `h` types into an editable grid; the fence doesn't make it move
            // the selection the way it would on a read-only one.
            expect(selected_cell()).toEqual([1, 0]);
            // Nothing reached the store or an editor, and no session was asked for.
            expect([...(edit_session?.snapshot() ?? [])]).toEqual([]);
            expect(grid_mock.open_overlay).not.toHaveBeenCalled();
            expect(request).not.toHaveBeenCalled();
            await act(async () => { root?.unmount(); });
            root = null;
            container?.remove();
        }

        // Other pauses, and files that take no edits, are not the fence's to explain.
        for (const overrides of [
            { highlight_in_flight: true },
            { csv_editable: false },
            { editing_session_held: false, edit_session_id: undefined, on_request_edit_session: undefined },
        ]) {
            const { rerender } = await render_grid();
            await rerender({ edits_paused: true, on_edit_paused_gesture, ...overrides });
            await select_cell([0, 0]);
            on_edit_paused_gesture.mockClear();
            grid_key('x');
            grid_key('v', { metaKey: true });
            await act(async () => { (grid_mock.props as any).onCellActivated([0, 0]); });
            expect(on_edit_paused_gesture, JSON.stringify(overrides)).not.toHaveBeenCalled();
            await act(async () => { root?.unmount(); });
            root = null;
            container?.remove();
        }
    });
});

describe('GridShell when App pauses edits, or its publications are fenced', () => {
    it('closes the editor without committing what it holds', async () => {
        // Pins existing behaviour the reopen fence relies on (the
        // `editable_cells` layout effect): App pauses edits when it says the
        // view no longer matches the file, and an editor open then would
        // otherwise commit into a store that is never sent.
        const store = create_edit_session_store({ session_id: 'session-1' });
        const { rerender } = await render_grid(undefined, { edit_session: store, generation: 1 });
        const clip = document.createElement('div');
        clip.className = 'gdg-clip-region';
        const input = document.createElement('input');
        input.value = 'typed but not closed';
        clip.appendChild(input);
        document.body.appendChild(clip);
        await act(async () => {
            grid_mock.props!.onGridSelectionChange!({
                columns: {},
                rows: {},
                current: { cell: [0, 0], range: { x: 0, y: 0, width: 1, height: 1 }, rangeStack: [] },
            });
        });
        grid_mock.dismiss_overlay.mockClear();

        await rerender({ edits_paused: true, on_edit_paused_gesture: vi.fn() });

        expect(grid_mock.dismiss_overlay).toHaveBeenCalled();
        expect([...store.snapshot()]).toEqual([]);
        clip.remove();
    });

    it('publishes no store change while the publication fence is up', async () => {
        const { post_message } = await render_grid();
        const { publication_fence } = await import('../webview/host-bridge');
        publication_fence.raise();
        try {
            await edit_cell('held back');
            expect(pending_edit_messages(post_message)).toEqual([]);
        } finally {
            publication_fence.lower();
        }
        await edit_cell('sent');
        expect(pending_edit_messages(post_message)).toEqual([
            { edits: { '0:0': { value: 'sent', base: 'base', formattingKnown: true } } },
        ]);
    });

    it('says why a Delete of whole rows is refused while App pauses edits', async () => {
        const on_edit_paused_gesture = vi.fn();
        const { rerender, edit_session } = await render_grid();
        await rerender({ edits_paused: true, on_edit_paused_gesture });
        let result: unknown;
        await act(async () => {
            result = grid_mock.props!.onCellsEdited!(
                [{ location: [0, 0], value: { kind: 'text', data: '' } }],
                'delete',
            );
        });
        expect(result).toBe('refused');
        expect(on_edit_paused_gesture).toHaveBeenCalledTimes(1);
        expect([...(edit_session?.snapshot() ?? [])]).toEqual([]);
    });

    it('hands Cmd+S to App, which says why nothing is saved, and starts no Save', async () => {
        const on_save_request = vi.fn(() => undefined);
        const on_save_paused = vi.fn();
        const { rerender } = await render_grid(undefined, { on_save_request });
        await rerender({ edits_paused: true, on_edit_paused_gesture: vi.fn(), on_save_request, on_save_paused });
        await act(async () => {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, cancelable: true }));
        });
        expect(on_save_paused).toHaveBeenCalledTimes(1);
        expect(on_save_request).not.toHaveBeenCalled();
    });
});

describe('GridShell row heights handed to the grid', () => {
    it('hands the grid one number while every row has the default height', async () => {
        await render_grid();
        // A number is arithmetic for the grid; a function is a walk over every
        // row on every render, which is what made large files slow to scroll.
        expect(grid_mock.props!.rowHeight).toBeTypeOf('number');
    });

    it('keeps the number while cells are edited', async () => {
        await render_grid();
        await edit_cell('changed');
        expect(grid_mock.props!.rowHeight).toBeTypeOf('number');
    });

    it('hands the grid a function once a row has a height of its own', async () => {
        await render_grid(undefined, { row_heights: { 0: 60 } });
        const row_height = grid_mock.props!.rowHeight;
        expect(row_height).toBeTypeOf('function');
        expect((row_height as (row: number) => number)(0)).toBe(60);
    });

    it('hands the grid a function while a resize is painted ahead of the host', async () => {
        await render_grid(undefined, {
            row_height_overlay: [{ rows: [{ start: 0, end: 0 }], height: 60, requestId: 'drag' }],
        });
        const row_height = grid_mock.props!.rowHeight;
        expect(row_height).toBeTypeOf('function');
        expect((row_height as (row: number) => number)(0)).toBe(60);
    });

    it('keeps the number while the only layer holds the place of a reset and paints no row', async () => {
        await render_grid(undefined, {
            row_height_overlay: [{ rows: [], height: 24, requestId: 'reset' }],
        });
        expect(grid_mock.props!.rowHeight).toBeTypeOf('number');
    });
});

describe('GridShell focus with a selection already made', () => {
    it('ignores the first-cell default the grid applies when it is focused', async () => {
        const grid_focus_ref: React.MutableRefObject<GridFocusHandle | null> = { current: null };
        await render_grid(
            { visible_to_source: [0, 1, 2], source_to_visible: [0, 1, 2], hidden_count: 0 },
            { grid_focus_ref },
        );
        const selection = (cell: [number, number]) => ({
            columns: { length: 0 },
            rows: { length: 0 },
            current: { cell, range: { x: cell[0], y: cell[1], width: 1, height: 1 }, rangeStack: [] },
        });
        await act(async () => { grid_mock.props!.onGridSelectionChange!(selection([2, 0])); });
        expect(grid_mock.props!.gridSelection?.current?.cell).toEqual([2, 0]);

        // The real grid decides "nothing is selected" from its last render and
        // selects its first cell from inside the focus call.
        grid_mock.focus.mockImplementation(() => {
            grid_mock.props!.onGridSelectionChange!(selection([0, 0]));
        });
        await act(async () => { grid_focus_ref.current!.focus(); });

        expect(grid_mock.focus).toHaveBeenCalled();
        expect(grid_mock.props!.gridSelection?.current?.cell).toEqual([2, 0]);
    });
});

describe('GridShell saved presentation', () => {
    const FACTS = { revision: 5, ended_revision: 0, formula_free: true, natural_view: true };

    /**
     * Edit A1, Save it, and settle the Save as App does: the Save's entries
     * go, the session is released, then the saved cells are presented.
     */
    async function saved_a1(
        value = 'saved',
        options: {
            show_formatting?: boolean;
            edit_syntax?: 'plain' | 'markdown';
            grid_actions_ref?: React.MutableRefObject<GridActionsHandle | null>;
        } = {},
    ) {
        const grid = await render_grid(undefined, {
            initial_edits: { '0:0': { value, base: 'base' } },
            ...options,
        });
        expect(await request_save(grid.editing_ref)).toBe(true);
        const operation = posted_save(grid.post_message)!;
        await save_result(true);
        expect(grid.edit_session!.snapshot().size).toBe(0);
        const released = { editing_session_held: false, ...options };
        await grid.rerender(released);
        let shown = false;
        await act(async () => {
            shown = grid.editing_ref.current!.present_saved(operation, FACTS);
        });
        return { ...grid, operation, shown, released };
    }

    it('copies a newly saved number before the workbook refreshes', async () => {
        grid_mock.number_format_for_source_cell = () => ({ code: '0.00' });
        const writeText = vi.fn(async (_text: string) => {});
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
        const grid_actions_ref = React.createRef<GridActionsHandle | null>();
        const grid = await saved_a1('1.2345', { edit_syntax: 'markdown', show_formatting: true, grid_actions_ref });
        expect(grid.shown).toBe(true);
        await act(async () => grid_mock.props!.onGridSelectionChange!({
            current: { cell: [0, 0], range: { x: 0, y: 0, width: 1, height: 1 }, rangeStack: [] },
            columns: CompactSelection.empty(), rows: CompactSelection.empty(),
        }));
        await act(async () => grid_actions_ref.current!.copy_selection());
        await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce());
        expect(writeText).toHaveBeenCalledWith('1.2345');
    });

    it('exports the same unrounded value from a read-only browser Copy', async () => {
        grid_mock.numeric_column = 0;
        grid_mock.text_for_source_row = () => ['1.2345', '', ''];
        grid_mock.formatted_for_source_cell = () => '1.23';
        await render_grid(undefined, {
            edit_syntax: 'markdown', show_formatting: true, editing_session_held: false, csv_editable: false,
        });
        const { getCopyBufferContents } = await import('../webview/glide-data-grid/data-editor/copy-paste');
        const source = grid_mock.props!.getCellContent!([0, 0]) as GridCell;
        const { textPlain, textHtml } = getCopyBufferContents([[source]], [0], 'copy');
        expect(textPlain).toBe('1.2345');
        expect(textHtml).toContain('1.2345');
    });

    it('shows the saved value through the grid readers until restored', async () => {
        const { editing_ref, shown } = await saved_a1();
        expect(shown).toBe(true);
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('saved');
        let restored = false;
        await act(async () => {
            restored = editing_ref.current!.restore_saved();
        });
        expect(restored).toBe(true);
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('base');
    });

    it('shows an .xlsx number formatted as it will reload, and raw with Formatting off', async () => {
        grid_mock.text_for_source_row = (row) => (row === 0 ? ['1', '', ''] : ['', '', '']);
        grid_mock.number_format_for_source_cell = (row, column) =>
            (row === 0 && column === 0 ? { code: '#,##0.00' } : undefined);
        const on = await saved_a1('9876.5', { edit_syntax: 'markdown', show_formatting: true });
        expect(on.shown).toBe(true);
        const shown = () => (grid_mock.props!.getCellContent!([0, 0]) as { displayData?: string }).displayData;
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('9876.5');
        expect(shown()).toBe('9,876.50');
        await on.rerender({ ...on.released, show_formatting: false });
        expect(shown()).toBe('9876.5');
    });

    it('keys a saved cell by its source row when the display rows carry other source rows', async () => {
        grid_mock.source_row_for_display = (display_row) => display_row + 2;
        grid_mock.text_for_source_row = (source_row) => [`s${source_row}`, '', ''];
        const grid = await render_grid(undefined, {
            initial_edits: { '2:0': { value: 'saved', base: 's2' } },
        });
        expect(await request_save(grid.editing_ref)).toBe(true);
        const operation = posted_save(grid.post_message)!;
        await save_result(true);
        await grid.rerender({ editing_session_held: false });
        let shown = false;
        await act(async () => {
            shown = grid.editing_ref.current!.present_saved(operation, FACTS);
        });
        expect(shown).toBe(true);
        // Display row 0 shows source row 2; display row 2 shows source row 4.
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('saved');
        expect(grid_mock.props!.getCellContent!([0, 2]).data).toBe('s4');
    });

    it('shows a number as it reads back, with Formatting off', async () => {
        grid_mock.text_for_source_row = (row) => (row === 0 ? ['1', '', ''] : ['', '', '']);
        const off = await saved_a1('1e3', { edit_syntax: 'markdown', show_formatting: false });
        expect(off.shown).toBe(true);
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('1000');
    });

    it.each(['copy', 'undo'])('keeps the spelling of numeric-looking text on %s before and just after Save', async (source) => {
        const literal = '1e3';
        const dirty: CsvDirtyEntry = {
            value: literal, base: 'base',
            ...(source === 'copy' ? { valueKind: 't' as const } : {}),
            storedValue: {
                value: literal,
                cell: { version: 'a'.repeat(43), kind: 't' },
                ...(source === 'undo' ? { over: { version: 'b'.repeat(43), kind: 'n' as const } } : {}),
            },
        };
        const grid = await render_grid(undefined, {
            initial_edits: { '0:0': dirty }, edit_syntax: 'markdown', show_formatting: true,
        });
        const cell = () => grid_mock.props!.getCellContent!([0, 0]) as { data: string; displayData?: string };
        expect(cell().displayData ?? cell().data).toBe(literal);
        expect(await request_save(grid.editing_ref)).toBe(true);
        const operation = posted_save(grid.post_message)!;
        await save_result(true);
        await grid.rerender({ editing_session_held: false, edit_syntax: 'markdown', show_formatting: false });
        await act(async () => { expect(grid.editing_ref.current!.present_saved(operation, FACTS)).toBe(true); });
        expect(cell().data).toBe(literal);
    });

    it('shows a styled number as it reads back when its style is the cell style', async () => {
        grid_mock.text_for_source_row = (row) => (row === 0 ? ['1', '', ''] : ['', '', '']);
        const grid = await render_grid(undefined, {
            initial_edits: { '0:0': {
                value: '1e3',
                base: 'base',
                valueRuns: { runs: [{ text: '1e3' }] },
            } as CsvDirtyEntry },
            edit_syntax: 'markdown',
            show_formatting: false,
        });
        expect(await request_save(grid.editing_ref)).toBe(true);
        const operation = posted_save(grid.post_message)!;
        await save_result(true);
        await grid.rerender({ editing_session_held: false, edit_syntax: 'markdown', show_formatting: false });
        await act(async () => {
            grid.editing_ref.current!.present_saved(operation, FACTS);
        });
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('1000');
    });

    it('ends when a session is held again, before the grid takes an edit', async () => {
        const { rerender } = await saved_a1();
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('saved');
        await rerender({ editing_session_held: true });
        expect(grid_mock.restore_saved_cells).toHaveBeenCalledTimes(1);
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('base');
    });

    it('survives a commit with the session the grid rendered before the release reached it', async () => {
        const grid = await render_grid(undefined, {
            initial_edits: { '0:0': { value: 'saved', base: 'base' } },
        });
        expect(await request_save(grid.editing_ref)).toBe(true);
        const operation = posted_save(grid.post_message)!;
        await save_result(true);
        // App has released the session and presents, but this grid commits
        // once more with `editing_session_held` still true.
        await act(async () => {
            grid.editing_ref.current!.present_saved(operation, FACTS);
        });
        await grid.rerender({ editing_session_held: true, show_formatting: false });
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('saved');
        // Nor does that commit take an edit over the saved cell.
        expect(grid_mock.props!.getCellContent!([0, 0]).allowOverlay).toBe(false);
        await grid.rerender({ editing_session_held: false });
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('saved');
    });

    it('ends when an entry reaches the worksheet some other way', async () => {
        const { edit_session, rerender, released } = await saved_a1();
        await act(async () => {
            edit_session!.replace('session-1', { '0:1': { value: 'replayed', base: 'middle' } });
        });
        await rerender({ ...released });
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('base');
    });

    it('ends for its own refresh, or a later one, never an earlier one', async () => {
        const { editing_ref } = await saved_a1();
        await act(async () => {
            editing_ref.current!.saved_refresh_ended(FACTS.revision - 1);
        });
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('saved');
        await act(async () => {
            editing_ref.current!.saved_refresh_ended(FACTS.revision);
        });
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('base');
    });

    it('ends before a cut reads the selection', async () => {
        await saved_a1();
        await act(async () => {
            (grid_mock.props as unknown as { onBeforeCut: () => void }).onBeforeCut();
        });
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('base');
    });

    it('shows nothing for a Save this grid did not propose', async () => {
        const grid = await render_grid(undefined, {
            initial_edits: { '0:0': { value: 'saved', base: 'base' } },
        });
        expect(await request_save(grid.editing_ref)).toBe(true);
        const operation = posted_save(grid.post_message)!;
        await save_result(true);
        await grid.rerender({ editing_session_held: false });
        let shown = true;
        await act(async () => {
            shown = grid.editing_ref.current!.present_saved(
                { ...operation, saveRequestId: 'peer:1' },
                FACTS,
            );
        });
        expect(shown).toBe(false);
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('base');
    });

    it('shows nothing while an edit is left unsaved on the worksheet', async () => {
        const grid = await render_grid(undefined, {
            initial_edits: { '0:0': { value: 'saved', base: 'base' } },
        });
        expect(await request_save(grid.editing_ref)).toBe(true);
        const operation = posted_save(grid.post_message)!;
        await save_result(true);
        await act(async () => {
            grid.edit_session!.replace('session-1', { '0:1': { value: 'later', base: 'middle' } });
        });
        await grid.rerender({ editing_session_held: false });
        let shown = true;
        await act(async () => {
            shown = grid.editing_ref.current!.present_saved(operation, FACTS);
        });
        expect(shown).toBe(false);
        expect(grid_mock.props!.getCellContent!([0, 0]).data).toBe('base');
    });
});
