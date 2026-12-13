// @vitest-environment jsdom
// A native paste (Edit -> Paste) over rows not loaded yet runs through the real
// vendored DataEditor and RowLoader: Glide writes nothing to a cell of an
// unloaded row, so before the fix a Copy's paste landed only on the loaded
// part of its destination, silently. The whole paste must stop instead.
import 'vitest-canvas-mock';
import React, { act } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { CsvDataSource } from '../data-source/csv-source';
import { create_edit_session_store } from '../webview/edit-session-store';
import { create_history_store } from '../webview/history-store';
import { create_pending_row_store } from '../webview/pending-row-store';
import { CompactSelection, type DataEditorProps, type GridCell } from '../webview/glide-data-grid';
import { FILE_CHANGED_WHILE_LOADING_MESSAGE } from '../webview/row-structure-model';
import type { MergeRange } from '../types';
import {
    GridShell,
    NATIVE_PASTE_CHANGED_MESSAGE,
    NATIVE_PASTE_CUT_UNLOADED_MESSAGE,
    NATIVE_PASTE_TOO_MANY_ROWS_MESSAGE,
    NATIVE_PASTE_UNLOADED_MESSAGE,
    NATIVE_PASTE_WITHHELD_MESSAGE,
    type AppendRowsAdmission,
    type GridShellProps,
} from '../webview/grid-shell';

type HostMessage = { type: string; [key: string]: unknown };

const ctx = vi.hoisted(() => {
    const state = {
        props: null as DataEditorProps | null,
        requests: [] as [number, number][],
        warnings: [] as string[],
        /** Answer a page's request: its rows in display order, and whether the page is withheld. */
        answer: null as null | ((start: number, count: number) => {
            rows?: unknown[][];
            sourceRows?: number[];
            withheld?: true;
            unavailable?: true;
        }),
        pasted: undefined as Promise<void> | undefined,
        /** The cut source cells Glide handed each `onPaste` call (undefined for a copy). */
        cut_sources: [] as (readonly unknown[] | undefined)[],
    };
    // Installed before any import: the row loader takes the bridge when it loads.
    (globalThis as Record<string, unknown>).__tableViewerHostBridge = {
        postMessage(msg: HostMessage) {
            if (msg.type === 'showWarning') state.warnings.push(msg.message as string);
            if (msg.type !== 'requestRows') return;
            const start = msg.startRow as number;
            const count = msg.count as number;
            state.requests.push([start, count]);
            const page = state.answer!(start, count);
            queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
                data: { ...msg, type: 'rowData', ...page },
            })));
        },
    };
    return state;
});

vi.mock('../webview/glide-data-grid/common/resize-detector', () => ({
    useResizeDetector: () => ({ ref: undefined, width: 900, height: 540 }),
}));
// The real DataEditor, with its props exposed so the test can drive its
// viewport and selection callbacks and await the paste it runs.
vi.mock('../webview/glide-data-grid', async (real) => {
    const lib = await real<typeof import('../webview/glide-data-grid')>();
    const R = await import('react');
    return {
        ...lib,
        DataEditor: R.forwardRef((p: DataEditorProps, ref) => {
            ctx.props = p;
            return R.createElement(lib.DataEditor, {
                ...p,
                ref,
                ...(typeof p.onPaste === 'function' ? {
                    onPaste: (...args: Parameters<Extract<DataEditorProps['onPaste'], Function>>) => {
                        ctx.cut_sources.push(args[2]);
                        return (p.onPaste as Extract<DataEditorProps['onPaste'], Function>)(...args);
                    },
                } : {}),
                onPasteAdmission: (promise: Promise<void>) => {
                    ctx.pasted = promise;
                    return p.onPasteAdmission?.(promise);
                },
            } as DataEditorProps);
        }),
    };
});

const ROWS = 500;
const csv_of = (rows: number) => 'first,hidden,last\n'
    + Array.from({ length: rows }, (_, i) => `new${i},middle${i},old${i}`).join('\n');

beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as Record<string, unknown>).ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    Element.prototype.scrollTo = vi.fn() as never;
    Element.prototype.scrollBy = vi.fn() as never;
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
});

afterEach(() => {
    cleanup();
    ctx.requests = [];
    ctx.warnings = [];
    ctx.pasted = undefined;
    ctx.props = null;
    ctx.cut_sources = [];
});

async function mount(options: {
    /** Display row i shows source row ROWS - 1 - i, as a descending sort would. */
    readonly sorted?: boolean;
    /** Pages (by first display row) the host answers withheld, as blank stand-ins. */
    readonly withheld?: ReadonlySet<number>;
    /** Pages the host answers unavailable, as for a file changed on disk. */
    readonly unavailable?: ReadonlySet<number>;
    /** Pages the host answers with no rows, as a workbook answers a row too heavy to post. */
    readonly short?: ReadonlySet<number>;
    /** Data rows in the file. */
    readonly rows?: number;
    readonly merges?: readonly MergeRange[];
    /** Hold each append admission until `release_append` is called. */
    readonly hold_append?: boolean;
    /** App's runner for a Save deferred behind a paste; by default the grid's own Save, as App's reaches it. */
    readonly save_after_paste?: () => void;
    /** Show `append_in_flight` while App adds rows, as App does for a held append. */
    readonly show_append_in_flight?: boolean;
    readonly extra_props?: Partial<GridShellProps>;
} = {}) {
    const total = options.rows ?? ROWS;
    const source = new CsvDataSource(Buffer.from(csv_of(total)), ',', total, { firstRowIsHeader: true });
    let source_row = (display: number) => options.sorted ? total - 1 - display : display;
    ctx.answer = (start, count) => {
        if (options.unavailable?.has(start)) return { unavailable: true };
        if (options.short?.has(start)) return { rows: [], sourceRows: [] };
        const end = Math.min(total, start + count);
        const sourceRows = Array.from({ length: end - start }, (_, i) => source_row(start + i));
        if (options.withheld?.has(start)) {
            return { rows: sourceRows.map(() => ['', '', '']), sourceRows, withheld: true };
        }
        const rows = sourceRows.map((row) => source.read_rows(0, row, 1).rows[0] as unknown[]);
        return { rows, sourceRows };
    };
    const store = create_edit_session_store({ session_id: 's' });
    const history = create_history_store();
    const pending = create_pending_row_store({ session_id: 's' });
    let next_row = 0;
    // Held append admissions, oldest first; `release_append` lets the oldest go.
    const held_appends: (() => void)[] = [];
    const on_save_request = vi.fn((): unknown => undefined);
    const editing_ref: { current: { request_save(): boolean } | null } = { current: null };
    const on_append_rows = vi.fn(async (count: number): Promise<AppendRowsAdmission> => {
        if (options.show_append_in_flight) {
            act(() => { ui.rerender(React.createElement(GridShell, { ...props, append_in_flight: true })); });
        }
        if (options.hold_append) await new Promise<void>((resolve) => { held_appends.push(resolve); });
        if (options.show_append_in_flight) {
            act(() => { ui.rerender(React.createElement(GridShell, props)); });
        }
        return admission(count);
    });
    const admission = (count: number): AppendRowsAdmission => ({
        rowIds: Array.from({ length: count }, () => `appended-${next_row++}`),
        formatTemplate: { id: 'plain', format: { kind: 'none' } },
        appendBasis: {
            sourceRowCount: total,
            provisionalStartRow: total,
            columnCount: 3,
            schemaFingerprint: 'schema',
        },
        settle: vi.fn(),
    });
    const props = {
        sheet_meta: source.meta().sheets[0],
        sheet_index: 0,
        row_count: total,
        generation: 1,
        source_generation: 1,
        show_formatting: false,
        edit_activation_id: 0,
        column_projection: { visible_to_source: [0, 2], source_to_visible: [0, undefined, 1], hidden_count: 1 },
        column_widths: { 0: 100, 1: 150, 2: 200 },
        on_columns_resized: vi.fn(),
        row_heights: {},
        on_row_resize: vi.fn(),
        merges: options.merges ?? [],
        editing_session_held: true,
        csv_editable: true,
        edit_session_id: 's',
        edit_session: store,
        history_store: history,
        pending_row_store: pending,
        on_append_rows,
        on_save_request,
        editing_ref,
        on_save_deferred_for_paste: () => options.save_after_paste
            ?? (() => { editing_ref.current?.request_save(); }),
        ...options.extra_props,
    } as unknown as GridShellProps;
    const ui = render(React.createElement(GridShell, props));
    const canvas = ui.getByTestId('data-grid-canvas');
    vi.spyOn(document, 'activeElement', 'get').mockImplementation(() => canvas);
    const grid = () => ctx.props!;
    const show = (y: number) => act(async () => {
        grid().onVisibleRegionChanged!({ x: 0, y, width: 2, height: 16 }, 0, 0, {});
    });
    const select = (x: number, y: number, height: number) => act(async () => {
        grid().onGridSelectionChange!({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: { cell: [x, y], range: { x, y, width: 1, height }, rangeStack: [] },
        });
    });
    const clipboard = new Map<string, string>();
    /** Select the first `height` data cells of the first visible column and copy or cut them. */
    const take = async (action: 'copy' | 'cut', height = 60) => {
        await show(0);
        await select(0, 0, height);
        clipboard.clear();
        fireEvent[action](window, {
            clipboardData: { types: [], setData: (t: string, v: string) => clipboard.set(t, v) },
        });
        expect(clipboard.get('text/plain')?.split('\n')).toHaveLength(height);
    };
    /** Paste the clipboard at data row `row` of the last visible column. */
    /** Start a paste of the clipboard at data row `row` of the last visible column. */
    const start_paste = async (row: number, scroll = true) => {
        if (scroll) await show(Math.max(0, row - 4));
        await select(1, row, 1);
        ctx.pasted = undefined;
        act(() => {
            fireEvent.paste(window, {
                clipboardData: { types: [...clipboard.keys()], getData: (t: string) => clipboard.get(t) },
            });
        });
        expect(ctx.pasted).toBeDefined();
        const pasted = ctx.pasted!;
        /** Wait for the paste to end. */
        return async () => {
            // Awaited outside act: a paste that appends rows waits for the grid
            // to render them, which act would hold until its scope ends.
            const was_act = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
            (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
            try {
                await pasted;
            } finally {
                (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = was_act;
            }
            await act(async () => {});
        };
    };
    const paste_at = async (row: number, scroll = true) => (await start_paste(row, scroll))();
    /** Scroll page by page through display rows [from, to), waiting for each page to land. */
    const scroll_through = async (from: number, to: number) => {
        for (let row = from; row < to; row += 100) {
            await show(row);
            await vi.waitUntil(() => text(0, row) !== '');
        }
    };
    const text = (column: number, row: number) =>
        (grid().getCellContent([column, row]) as GridCell & { displayData?: string }).displayData;
    return {
        store, history, pending, on_append_rows, on_save_request, show, select, take, start_paste, paste_at,
        unmount: () => ui.unmount(),
        rerender: (extra: Partial<GridShellProps>) => act(() => {
            ui.rerender(React.createElement(GridShell, { ...props, ...extra }));
        }),
        editing: () => editing_ref.current,
        scroll_through, text,
        release_append: () => held_appends.shift()?.(),
        /** Answer later requests with another source row for each display row. */
        remap: (next: (display: number) => number) => { source_row = next; },
    };
}

/** The values data rows 50-109 of the last visible column show. */
async function landed(view: Awaited<ReturnType<typeof mount>>) {
    await view.show(110);
    await vi.waitUntil(() => view.text(1, 109) !== '');
    await view.show(50);
    return Array.from({ length: 60 }, (_, i) => view.text(1, 50 + i));
}

it('stops a Copy pasted over unloaded rows whole, with a warning, then pastes all 60 once they load', async () => {
    const view = await mount();
    await view.take('copy');
    await view.paste_at(50);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.history.snapshot().undoStack).toHaveLength(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_UNLOADED_MESSAGE]);
    // Rows 100-109 kept their own values.
    const kept = await landed(view);
    expect(kept.slice(48, 52)).toEqual(['old98', 'old99', 'old100', 'old101']);

    // Loaded now: the same paste lands whole.
    ctx.warnings = [];
    await view.paste_at(50);
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(60);
    expect(ctx.cut_sources).toEqual([undefined, undefined]);
    expect(await landed(view)).toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
});

it('stops a Cut pasted over unloaded rows whole, keeps the cut, and moves all of it once they load', async () => {
    const view = await mount();
    await view.take('cut');
    await view.paste_at(50);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.history.snapshot().undoStack).toHaveLength(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_UNLOADED_MESSAGE]);

    ctx.warnings = [];
    await landed(view);
    await view.paste_at(50);
    expect(ctx.warnings).toEqual([]);
    // 60 destination writes and 60 source clears.
    expect(view.store.snapshot().size).toBe(120);
    // Glide named the 60 cells the cut moves from.
    expect(ctx.cut_sources.at(-1)).toHaveLength(60);
    expect(await landed(view)).toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
    expect(view.text(0, 0)).toBe('');
});

it('stops a Cut pasted after its own rows were evicted, then moves it once they load again', async () => {
    // 100 pages: more than the loader keeps, so scrolling evicts the cut's page.
    const view = await mount({ rows: 10_000 });
    await view.take('cut');
    await view.select(1, 9000, 1);
    await view.scroll_through(1000, 10_000);
    await vi.waitUntil(() => view.text(0, 0) !== 'new0');
    await view.paste_at(9000);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.history.snapshot().undoStack).toHaveLength(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_CUT_UNLOADED_MESSAGE]);

    ctx.warnings = [];
    await view.show(0);
    await vi.waitUntil(() => view.text(0, 0) === 'new0');
    await view.paste_at(9000);
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(120);
    await view.show(8996);
    expect(Array.from({ length: 60 }, (_, i) => view.text(1, 9000 + i)))
        .toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
});

it('stops a paste once the host answers rows unavailable', async () => {
    const view = await mount({ unavailable: new Set([100]) });
    await view.take('copy');
    await view.paste_at(50);
    await view.show(110);
    ctx.warnings = [];
    await view.paste_at(50);
    expect(view.store.snapshot().size).toBe(0);
    expect(ctx.warnings).toEqual([FILE_CHANGED_WHILE_LOADING_MESSAGE]);
});

it('appends no rows for a paste past the last row that stops over unloaded rows', async () => {
    const view = await mount();
    await view.take('copy');
    // Rows 470-499 sit on a page never shown.
    await view.select(1, ROWS - 30, 1);
    await view.paste_at(ROWS - 30, false);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_UNLOADED_MESSAGE]);
    expect(view.on_append_rows).not.toHaveBeenCalled();
    expect(view.pending.snapshot().appendedRows).toHaveLength(0);
    expect(view.store.snapshot().size).toBe(0);
});

it('stops a paste over rows the host held back for size', async () => {
    const view = await mount({ withheld: new Set([100]) });
    await view.show(110);
    await view.take('copy');
    await view.paste_at(50);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.history.snapshot().undoStack).toHaveLength(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_WITHHELD_MESSAGE]);
});

it('stops a paste over unloaded rows of a sorted view', async () => {
    const view = await mount({ sorted: true });
    await view.take('copy');
    await view.paste_at(50);
    expect(view.store.snapshot().size).toBe(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_UNLOADED_MESSAGE]);

    ctx.warnings = [];
    await landed(view);
    await view.paste_at(50);
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(60);
    expect(await landed(view)).toEqual(Array.from({ length: 60 }, (_, i) => `new${ROWS - 1 - i}`));
});

it('pastes all 60 when every destination row is loaded', async () => {
    const view = await mount();
    await view.show(110);
    await view.take('copy');
    await view.paste_at(50);
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(60);
    expect(view.history.snapshot().undoStack.at(-1)?.action.changes).toHaveLength(60);
    expect(await landed(view)).toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
});

it('still appends the rows a paste past the last row needs', async () => {
    const view = await mount();
    await view.show(ROWS - 16);
    await view.take('copy');
    await view.paste_at(ROWS - 30);
    expect(ctx.warnings).toEqual([]);
    expect(view.pending.snapshot().appendedRows).toHaveLength(30);
    await view.show(ROWS - 30);
    expect(Array.from({ length: 60 }, (_, i) => view.text(1, ROWS - 30 + i)))
        .toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
});

it('keeps the rows it vetted loaded while it waits for the rows it appends', async () => {
    const view = await mount({ rows: 10_000, hold_append: true });
    await view.take('copy');
    const finish = await view.start_paste(9970);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    // Scrolling away meanwhile would evict rows 9970-9999.
    await view.scroll_through(1000, 9900);
    view.release_append();
    await finish();
    expect(ctx.warnings).toEqual([]);
    expect(view.pending.snapshot().appendedRows).toHaveLength(30);
    await view.show(9966);
    await vi.waitUntil(() => view.text(0, 9970) === 'new9970');
    expect(Array.from({ length: 60 }, (_, i) => view.text(1, 9970 + i)))
        .toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
});

it('pastes over an unloaded row whose destination cells are all covered by a merge', async () => {
    // Rows 100-109 of the last visible column are covered by a merge anchored at row 99.
    const view = await mount({ merges: [{ startRow: 99, endRow: 109, startCol: 1, endCol: 1 }] });
    await view.take('copy');
    await view.paste_at(50);
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(50);
});

it('pastes over pending rows in its range, which are never loaded from the file', async () => {
    const view = await mount();
    await view.show(ROWS - 16);
    await view.take('copy');
    await view.paste_at(ROWS - 30);
    expect(view.pending.snapshot().appendedRows).toHaveLength(30);
    // Rows 480-499 are the file's, 500-529 pending, 530-539 appended now.
    await view.paste_at(ROWS - 20);
    expect(ctx.warnings).toEqual([]);
    expect(view.pending.snapshot().appendedRows).toHaveLength(40);
    await view.show(ROWS - 20);
    expect(Array.from({ length: 60 }, (_, i) => view.text(1, ROWS - 20 + i)))
        .toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
});

it('says a workbook row held back for size is too large, not unloaded', async () => {
    // A workbook answers a heavy row with a page that stops short of it.
    const view = await mount({ short: new Set([100]) });
    await view.show(110);
    await view.take('copy');
    await view.paste_at(50);
    expect(view.store.snapshot().size).toBe(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_WITHHELD_MESSAGE]);
});

it('refuses a Cut whose rows moved and were evicted when the move is applied', async () => {
    const view = await mount({ rows: 10_000 });
    await view.take('cut');
    await view.select(1, 9000, 1);
    await view.scroll_through(1000, 10_000);
    await vi.waitUntil(() => view.text(0, 0) !== 'new0');
    // The host now answers display rows 0-99 with source rows 100-199 and
    // 100-199 with 0-99: the cut rows sit on a page that is not loaded, and
    // other rows are loaded where the cut left them.
    view.remap((display) => display < 100 ? display + 100 : display < 200 ? display - 100 : display);
    await view.show(0);
    await vi.waitUntil(() => view.text(0, 0) === 'new100');
    await view.paste_at(9000);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.pending.snapshot().appendedRows).toHaveLength(0);
    expect(ctx.warnings[0]).toBe('The cut source row no longer exists, so nothing was pasted.');
});

it('suggests a smaller range when its rows are more than the loader keeps', async () => {
    const view = await mount({ rows: 12_000 });
    await view.take('copy', 6000);
    ctx.warnings = [];
    // 6,000 rows on 60 pages; the loader keeps 50.
    await view.paste_at(6000);
    expect(view.store.snapshot().size).toBe(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_TOO_MANY_ROWS_MESSAGE]);
});

it('stops, rather than overwrite, a cell edited while it waits for the rows it appends', async () => {
    const view = await mount({ hold_append: true });
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    // Typed into a destination cell meanwhile: taken.
    await act(async () => {
        expect(ctx.props!.onCellsEdited!([{
            location: [1, ROWS - 20],
            value: { kind: 'text', data: 'typed meanwhile', displayData: 'typed meanwhile', allowOverlay: true },
        } as never], 'edit')).toBe(true);
    });
    view.release_append();
    await finish();
    expect(view.text(1, ROWS - 20)).toBe('typed meanwhile');
    expect(ctx.warnings).toEqual([NATIVE_PASTE_CHANGED_MESSAGE]);
    expect(view.store.snapshot().size).toBe(1);
    expect(view.pending.snapshot().appendedRows).toHaveLength(0);
    expect(view.history.snapshot().undoStack).toHaveLength(1);
});

it('takes Cmd+S while it waits for the rows it appends, and saves once the paste has landed whole', async () => {
    const view = await mount({ hold_append: true });
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    // What the Save took: the paste's cells and rows, not the stores before it.
    let saved: { edits: number; appended: number } | undefined;
    view.on_save_request.mockImplementation(() => {
        saved = {
            edits: view.store.snapshot().size,
            appended: view.pending.snapshot().appendedRows.length,
        };
        return undefined;
    });
    // Twice: presses while it waits ask for the one Save.
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    expect(view.on_save_request).not.toHaveBeenCalled();
    expect(ctx.warnings).toEqual([]);
    view.release_append();
    await finish();
    await vi.waitUntil(() => view.on_save_request.mock.calls.length > 0);
    expect(view.on_save_request).toHaveBeenCalledTimes(1);
    expect(saved).toEqual({ edits: 30, appended: 30 });
    expect(ctx.warnings).toEqual([]);
    await view.show(ROWS - 30);
    expect(Array.from({ length: 60 }, (_, i) => view.text(1, ROWS - 30 + i)))
        .toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
});

it('runs a Save asked for while two pastes are queued after both, losing neither', async () => {
    const view = await mount({ hold_append: true });
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish_first = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    // The second ten rows higher, over rows the first appends: it appends none.
    const finish_second = await view.start_paste(ROWS - 40);
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    let saved: { undo: number } | undefined;
    view.on_save_request.mockImplementation(() => {
        saved = { undo: view.history.snapshot().undoStack.length };
        return undefined;
    });
    view.release_append();
    await finish_first();
    await finish_second();
    await vi.waitUntil(() => view.on_save_request.mock.calls.length > 0);
    expect(view.on_save_request).toHaveBeenCalledTimes(1);
    expect(saved).toEqual({ undo: 2 });
    expect(ctx.warnings).toEqual([]);
});

it('takes Cmd+S while App adds the rows the paste appends, though the cells are not editable then', async () => {
    const view = await mount({ hold_append: true, show_append_in_flight: true });
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    let prevented = false;
    act(() => { prevented = !fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    expect(prevented).toBe(true);
    view.release_append();
    await finish();
    await vi.waitUntil(() => view.on_save_request.mock.calls.length > 0);
    expect(view.on_save_request).toHaveBeenCalledTimes(1);
    expect(view.pending.snapshot().appendedRows).toHaveLength(30);
});

it('runs a deferred Save before a press of Undo made after it, and refuses a Save made after the press', async () => {
    // App's rule, reduced: a press takes the next epoch and is held; a
    // gesture is admitted while it is held only under a ticket from before it.
    let epoch = 3;
    let held = false;
    let ambient: number | undefined;
    const on_history_hold_gesture = vi.fn();
    const editing_ref_runs: (() => void)[] = [];
    const view = await mount({
        hold_append: true,
        extra_props: {
            history_press_held: () => held,
            on_history_hold_gesture,
            gestures_admitted: () => !held || (ambient !== undefined && ambient < epoch),
            // The paste runs under the ticket its event took, as App's do.
            gesture_ticket: () => epoch,
            with_gesture_ticket: ((ticket: number, run: () => unknown) => {
                const outer = ambient;
                ambient = ticket;
                try {
                    return run();
                } finally {
                    ambient = outer;
                }
            }) as GridShellProps['with_gesture_ticket'],
            // App's runner: the ordinary Save, under the ticket taken when it was asked for.
            on_save_deferred_for_paste: () => {
                const ticket = epoch;
                return () => editing_ref_runs.push(() => {
                    const outer = ambient;
                    ambient = ticket;
                    try {
                        (ctx_editing() as { request_save(): boolean }).request_save();
                    } finally {
                        ambient = outer;
                    }
                });
            },
        },
    });
    const ctx_editing = () => view.editing();
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    // Then Undo, held behind the paste.
    epoch += 1;
    held = true;
    let saved: { edits: number; appended: number; undo: number } | undefined;
    view.on_save_request.mockImplementation(() => {
        saved = {
            edits: view.store.snapshot().size,
            appended: view.pending.snapshot().appendedRows.length,
            undo: view.history.snapshot().undoStack.length,
        };
        return undefined;
    });
    view.release_append();
    await finish();
    // The paste, made before the press, landed whole.
    expect(ctx.warnings).toEqual([]);
    await vi.waitUntil(() => editing_ref_runs.length > 0);
    act(() => { editing_ref_runs[0]!(); });
    expect(view.on_save_request).toHaveBeenCalledTimes(1);
    expect(saved).toEqual({ edits: 30, appended: 30, undo: 1 });
    expect(on_history_hold_gesture).not.toHaveBeenCalled();
    // A Save asked for now, after the press, waits for it, and says so.
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    expect(view.on_save_request).toHaveBeenCalledTimes(1);
    expect(on_history_hold_gesture).toHaveBeenCalledTimes(1);
});

it('folds a second Save press into the deferred one while the next queued paste reads the clipboard', async () => {
    const view = await mount({ hold_append: true });
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish_first = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    // A second paste whose event carries no data: it reads the clipboard
    // once it runs, and is not admitted until that read returns.
    let provide!: (text: string) => void;
    const read_text = vi.fn(() => new Promise<string>((resolve) => { provide = resolve; }));
    const clipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { ...clipboard, readText: read_text } });
    try {
        ctx.pasted = undefined;
        act(() => { fireEvent.paste(window, {}); });
        const second = ctx.pasted!;
        expect(second).toBeDefined();
        let saved: { undo: number } | undefined;
        view.on_save_request.mockImplementation(() => {
            saved = { undo: view.history.snapshot().undoStack.length };
            return undefined;
        });
        view.release_append();
        await finish_first();
        await vi.waitUntil(() => read_text.mock.calls.length === 1);
        act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
        expect(view.on_save_request).not.toHaveBeenCalled();
        const was_act = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
        try {
            provide('second paste');
            await second;
        } finally {
            (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = was_act;
        }
        await act(async () => {});
        await vi.waitUntil(() => view.on_save_request.mock.calls.length > 0);
        expect(view.on_save_request).toHaveBeenCalledTimes(1);
        expect(saved).toEqual({ undo: 2 });
    } finally {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    }
});

it('takes a Save pressed in a later edit session as its own, not as the earlier session\'s deferred Save', async () => {
    const runs: string[] = [];
    const asked: string[] = [];
    const view = await mount({
        hold_append: true,
        extra_props: {
            on_save_deferred_for_paste: () => {
                const name = `save ${asked.length + 1}`;
                asked.push(name);
                return () => { runs.push(name); };
            },
        },
    });
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    expect(asked).toEqual(['save 1']);
    // A Discard ended that session; a new one began while the paste waits.
    await view.rerender({ edit_session_id: 's2' } as Partial<GridShellProps>);
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    expect(asked).toEqual(['save 1', 'save 2']);
    view.release_append();
    await finish();
    await vi.waitUntil(() => runs.length > 0);
    expect(runs).toEqual(['save 2']);
});

it('still saves, with the edit that stopped it, a Save asked for while a paste waited', async () => {
    const view = await mount({ hold_append: true });
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    await act(async () => {
        expect(ctx.props!.onCellsEdited!([{
            location: [1, ROWS - 20],
            value: { kind: 'text', data: 'typed meanwhile', displayData: 'typed meanwhile', allowOverlay: true },
        } as never], 'edit')).toBe(true);
    });
    let saved: string | undefined;
    view.on_save_request.mockImplementation(() => {
        saved = view.text(1, ROWS - 20);
        return undefined;
    });
    view.release_append();
    await finish();
    await vi.waitUntil(() => view.on_save_request.mock.calls.length > 0);
    expect(view.on_save_request).toHaveBeenCalledTimes(1);
    expect(saved).toBe('typed meanwhile');
    expect(ctx.warnings).toEqual([NATIVE_PASTE_CHANGED_MESSAGE]);
    expect(view.pending.snapshot().appendedRows).toHaveLength(0);
});

it("hands a Save asked for while a paste waited to App's Save once the paste ends", async () => {
    const save_after_paste = vi.fn();
    const view = await mount({ hold_append: true, save_after_paste });
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    expect(save_after_paste).not.toHaveBeenCalled();
    view.release_append();
    await finish();
    await vi.waitUntil(() => save_after_paste.mock.calls.length > 0);
    expect(save_after_paste).toHaveBeenCalledTimes(1);
    expect(view.pending.snapshot().appendedRows).toHaveLength(30);
    expect(view.on_save_request).not.toHaveBeenCalled();
    // No Save asked for: none run.
    const again = await view.start_paste(ROWS - 30);
    view.release_append();
    await again();
    expect(save_after_paste).toHaveBeenCalledTimes(1);
});

it('hands App the Save asked for while a paste waited, even if the grid goes away first', async () => {
    const save_after_paste = vi.fn();
    const view = await mount({ hold_append: true, save_after_paste });
    await view.show(ROWS - 16);
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    act(() => { fireEvent.keyDown(window, { key: 's', metaKey: true }); });
    // A refresh replaces the grid while the paste waits.
    view.unmount();
    view.release_append();
    await finish();
    await vi.waitUntil(() => save_after_paste.mock.calls.length > 0);
    expect(save_after_paste).toHaveBeenCalledTimes(1);
    expect(ctx.warnings).toEqual([]);
});
