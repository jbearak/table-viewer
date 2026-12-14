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
import { XlsxDataSource } from '../data-source/xlsx-source';
import { build_fixture_xlsx } from './helpers/xlsx-structure-fixture';
import { create_edit_session_store } from '../webview/edit-session-store';
import { create_history_store } from '../webview/history-store';
import { plan_pending_row_history_replay } from '../webview/pending-row-history';
import { plan_history_replay } from '../webview/history-replay-model';
import { history_value, overlay_state_from_dirty_entry } from '../webview/history-cell-state-model';
import { create_pending_row_store } from '../webview/pending-row-store';
import { CompactSelection, type DataEditorProps, type DataEditorRef, type GridCell } from '../webview/glide-data-grid';
import { FILE_CHANGED_WHILE_LOADING_MESSAGE } from '../webview/row-structure-model';
import type { MergeRange } from '../types';
import {
    GridShell,
    NATIVE_PASTE_CHANGED_MESSAGE,
    NATIVE_PASTE_CUT_UNLOADED_MESSAGE,
    NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE,
    NATIVE_PASTE_TOO_MANY_ROWS_MESSAGE,
    NATIVE_PASTE_UNLOADED_MESSAGE,
    NATIVE_PASTE_WITHHELD_MESSAGE,
    PASTE_ROWS_BEING_ADDED_MESSAGE,
    paste_fit_counters,
    type AppendRowsAdmission,
    type GridShellProps,
} from '../webview/grid-shell';

type HostMessage = { type: string; [key: string]: unknown };

const ctx = vi.hoisted(() => {
    const state = {
        props: null as DataEditorProps | null,
        editor: null as DataEditorRef | null,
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
                ref: (editor: DataEditorRef | null) => {
                    ctx.editor = editor;
                    if (typeof ref === 'function') ref(editor);
                    else if (ref !== null) ref.current = editor;
                },
                ...(typeof p.onPaste === 'function' ? {
                    onPaste: (...args: Parameters<Extract<DataEditorProps['onPaste'], Function>>) => {
                        ctx.cut_sources.push(args[2]);
                        return (p.onPaste as Extract<DataEditorProps['onPaste'], Function>)(...args);
                    },
                } : {}),
                onPasteAdmission: (...args: Parameters<NonNullable<DataEditorProps['onPasteAdmission']>>) => {
                    ctx.pasted = args[0];
                    return p.onPasteAdmission?.(...args);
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
    /** Mark App's append in flight from the request until its answer, as App does. */
    readonly append_in_flight?: boolean;
    readonly estimated_row_bytes?: number;
    /** A sheet of this many columns, all visible, instead of the default three with one hidden. */
    readonly columns?: number;
    /** Not editable yet: a gesture asks for the edit session, which waits for `grant`. */
    readonly ungranted?: boolean;
    /** A workbook in place of the CSV: every column shown, edited as `.xlsx` is. */
    readonly workbook?: XlsxDataSource;
} = {}) {
    const total = options.rows ?? ROWS;
    const columns = options.columns;
    const csv = columns === undefined ? csv_of(total)
        : Array.from({ length: columns }, (_, i) => `c${i}`).join(',') + '\n'
            + Array.from({ length: total }, (_, i) => Array(columns).fill(`v${i}`).join(',')).join('\n');
    const source = options.workbook
        ?? new CsvDataSource(Buffer.from(csv), ',', total, { firstRowIsHeader: true });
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
    let set_append_in_flight: (busy: boolean) => void = () => {};
    const on_save_request = vi.fn((): unknown => undefined);
    const editing_ref: { current: { request_save(): boolean } | null } = { current: null };
    const on_append_rows = vi.fn(async (count: number): Promise<AppendRowsAdmission> => {
        if (options.show_append_in_flight) act(() => { set_append_in_flight(true); });
        else if (options.append_in_flight) set_append_in_flight(true);
        if (options.hold_append) await new Promise<void>((resolve) => { held_appends.push(resolve); });
        if (options.show_append_in_flight) act(() => { set_append_in_flight(false); });
        else if (options.append_in_flight) set_append_in_flight(false);
        return admission(count);
    });
    const admission = (count: number): AppendRowsAdmission => ({
        rowIds: Array.from({ length: count }, () => `appended-${next_row++}`),
        formatTemplate: { id: 'plain', format: { kind: 'none' } },
        appendBasis: {
            sourceRowCount: total,
            provisionalStartRow: total,
            columnCount: columns ?? 3,
            schemaFingerprint: 'schema',
        },
        settle: vi.fn(),
    });
    const highlight_ref = { current: null } as NonNullable<GridShellProps['highlight_ref']>;
    const props = {
        highlight_ref,
        sheet_meta: { ...source.meta().sheets[0], estimatedRowBytes: options.estimated_row_bytes },
        sheet_index: 0,
        row_count: total,
        generation: 1,
        source_generation: 1,
        show_formatting: false,
        edit_activation_id: 0,
        column_projection: options.workbook
            ? { visible_to_source: [0, 1, 2], source_to_visible: [0, 1, 2], hidden_count: 0 }
            : columns === undefined
            ? { visible_to_source: [0, 2], source_to_visible: [0, undefined, 1], hidden_count: 1 }
            : {
                visible_to_source: Array.from({ length: columns }, (_, i) => i),
                source_to_visible: Array.from({ length: columns }, (_, i) => i),
                hidden_count: 0,
            },
        ...(options.workbook ? { edit_syntax: 'markdown', source_digest: 'workbook-digest' } : {}),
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
    let grant_session: (granted: boolean) => void = () => {};
    const request_edit_session = vi.fn(() => new Promise<boolean>((resolve) => { grant_session = resolve; }));
    let set_overrides: React.Dispatch<React.SetStateAction<Partial<GridShellProps>>> = () => {};
    // App's append in flight reaches the grid as a prop, as do the edit
    // session and the view's mapping.
    let set_extra: (extra: Partial<GridShellProps>) => void = () => {};
    const Host = () => {
        const [busy, set_busy] = React.useState(false);
        const [extra, update_extra] = React.useState<Partial<GridShellProps>>({});
        set_extra = update_extra;
        const [overrides, update_overrides] = React.useState<Partial<GridShellProps>>(options.ungranted ? {
            editing_session_held: false,
            csv_editable: false,
            edit_session_id: undefined,
            on_request_edit_session: request_edit_session,
        } : {});
        set_append_in_flight = set_busy;
        set_overrides = update_overrides;
        return React.createElement(GridShell, { ...props, ...overrides, append_in_flight: busy, ...extra });
    };
    const ui = render(React.createElement(Host));
    const canvas = ui.getByTestId('data-grid-canvas');
    vi.spyOn(document, 'activeElement', 'get').mockImplementation(() => canvas);
    const grid = () => ctx.props!;
    const show = (y: number, height = 16) => act(async () => {
        grid().onVisibleRegionChanged!({ x: 0, y, width: 2, height }, 0, 0, {});
    });
    const select = (x: number, y: number, height: number, width = 1) => act(async () => {
        grid().onGridSelectionChange!({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: { cell: [x, y], range: { x, y, width, height }, rangeStack: [] },
        });
    });
    const clipboard = new Map<string, string>();
    /** Put text from another app on the clipboard. */
    const external_text = (value: string) => {
        clipboard.clear();
        clipboard.set('text/plain', value);
    };
    /** Select the first `height` data cells of the first `width` visible columns and copy or cut them. */
    const take = async (action: 'copy' | 'cut', height = 60, width = 1) => {
        await show(0);
        await select(0, 0, height, width);
        clipboard.clear();
        fireEvent[action](window, {
            clipboardData: { types: [], setData: (t: string, v: string) => clipboard.set(t, v) },
        });
        expect(clipboard.get('text/plain')?.split('\n')).toHaveLength(height);
    };
    /** Paste the clipboard at data row `row` of the last visible column. */
    /** Start a paste of the clipboard at data row `row` of the last visible column. */
    const start_paste = async (row: number, scroll = true, column = 1) => {
        if (scroll) await show(Math.max(0, row - 4));
        await select(column, row, 1);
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
        ui, store, history, pending, highlight_ref, on_append_rows, on_save_request, show, select, take, start_paste,
        paste_at,
        unmount: () => ui.unmount(),
        /** Render with these props on top, in place of any given before. */
        rerender: (extra: Partial<GridShellProps>) => act(() => { set_extra(extra); }),
        editing: () => editing_ref.current,
        scroll_through, text, external_text, clipboard, request_edit_session,
        release_append: () => held_appends.shift()?.(),
        /** The host grants the edit session the grid asked for. */
        grant: () => act(async () => {
            grant_session(true);
            // Editable now: only the props that held it back go.
            set_overrides(({
                editing_session_held: _held,
                csv_editable: _editable,
                edit_session_id: _id,
                on_request_edit_session: _request,
                ...rest
            }) => rest);
        }),
        /** Show only these source columns, in this order (none: the grid goes away). */
        set_visible_columns: (visible_to_source: number[]) => act(async () => {
            set_overrides((current) => ({
                ...current,
                column_projection: {
                    visible_to_source,
                    source_to_visible: [0, 1, 2].map((column) => {
                        const at = visible_to_source.indexOf(column);
                        return at === -1 ? undefined : at;
                    }),
                    hidden_count: 3 - visible_to_source.length,
                },
            }) as Partial<GridShellProps>);
        }),
        /** Re-sort or re-filter: the view's rows now mean other source rows. */
        set_mapping_generation: (mapping_generation: number) => act(async () => {
            set_overrides((current) => ({ ...current, mapping_generation }) as Partial<GridShellProps>);
        }),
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

it('leaves the rows it appended to its own commit when a cell is edited after they appear', async () => {
    const view = await mount({ hold_append: true, append_in_flight: true });
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    // Hold the paste between its rows appearing and its write.
    const real_raf = window.requestAnimationFrame;
    let poll: FrameRequestCallback | undefined;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        if (callback.name === 'poll') {
            poll = callback;
            return -1;
        }
        return real_raf.call(window, callback);
    });
    try {
        await act(async () => {
            view.release_append();
            await vi.waitUntil(() => poll !== undefined);
        });
        expect(view.pending.snapshot().appendedRows).toHaveLength(30);
        // Typed into a file row meanwhile: taken, as an edit of its own.
        await act(async () => {
            expect(ctx.props!.onCellsEdited!([{
                location: [1, ROWS - 20],
                value: { kind: 'text', data: 'typed meanwhile', displayData: 'typed meanwhile', allowOverlay: true },
            } as never], 'edit')).toBe(true);
        });
        poll!(0);
        await finish();
    } finally {
        raf.mockRestore();
    }
    expect(ctx.warnings).toEqual([NATIVE_PASTE_CHANGED_MESSAGE]);
    expect(view.pending.snapshot().appendedRows).toHaveLength(0);
    // The edit's Undo entry holds its one cell, not the rows the paste rolled back.
    const undo = view.history.snapshot().undoStack;
    expect(undo).toHaveLength(1);
    expect({
        changes: undo[0].action.changes.length,
        undo: plan_pending_row_history_replay(undo[0].action, 'undo', () => view.pending.snapshot()),
    }).toEqual({ changes: 1, undo: { kind: 'not-structural' } });
});

it('pastes a ragged clipboard whose short row falls on an unloaded row only as covered merge cells', async () => {
    // Rows 99-100 of the first visible column are merged; row 100 is not loaded.
    const view = await mount({ merges: [{ startRow: 99, endRow: 100, startCol: 0, endCol: 0 }] });
    await view.show(0);
    view.external_text('new anchor\tnew second\ncovered cell');
    await (await view.start_paste(99, false, 0))();
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(2);
});

it('pastes a line ending in a line break above an unloaded row', async () => {
    const view = await mount();
    view.external_text('pasted value\n');
    await view.paste_at(99, false);
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(1);
    expect(view.text(1, 99)).toBe('pasted value');
});

it('stops an appending paste when the host answers rows unavailable while it waits', async () => {
    const view = await mount({ hold_append: true, unavailable: new Set([200]) });
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    await view.show(210);
    await vi.waitUntil(() => ctx.requests.some(([start]) => start === 200));
    view.release_append();
    await finish();
    expect({
        warnings: ctx.warnings,
        edits: view.store.snapshot().size,
        rows: view.pending.snapshot().appendedRows.length,
        undo: view.history.snapshot().undoStack.length,
    }).toEqual({ warnings: [FILE_CHANGED_WHILE_LOADING_MESSAGE], edits: 0, rows: 0, undo: 0 });
});

it('says to scroll, not to paste a smaller range, when the rows fit in one view', async () => {
    // Rows so heavy the loader keeps fewer pages than the paste's 12 rows; the
    // view protects every page it shows, though, so all 12 can be loaded.
    const view = await mount({ estimated_row_bytes: 7 * 1024 * 1024 });
    await view.show(0);
    view.external_text(Array.from({ length: 12 }, () => 'new value').join('\n'));
    await view.paste_at(200, false);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_UNLOADED_MESSAGE]);
    ctx.warnings = [];
    await view.show(200);
    await vi.waitUntil(() => view.text(1, 211) === 'old211');
    await view.paste_at(200, false);
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(12);
});

it('refuses a cut too large to keep whole, saying how large, and rolls back the rows it appended', async () => {
    const rows = 1600;
    const view = await mount({ rows, columns: 200 });
    await view.scroll_through(0, rows);
    // 160,000 cells: more than a call can take as spread arguments.
    await view.take('cut', 800, 200);
    await view.select(0, 900, 1);
    Object.assign(navigator.clipboard, {
        read: () => Promise.resolve([{
            types: [...view.clipboard.keys()],
            getType: (type: string) => Promise.resolve({ text: () => Promise.resolve(view.clipboard.get(type)) }),
        }]),
    });
    const was_act = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    try {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
        await ctx.editor!.emit('paste');
    } finally {
        delete (navigator.clipboard as { read?: unknown }).read;
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = was_act;
    }
    expect(ctx.cut_sources.at(-1)).toHaveLength(160_000);
    // 160,000 moves and 160,000 clears are more than the pending changes keep:
    // one message, which says so, and not Glide's "busy" after it.
    expect({
        warnings: ctx.warnings,
        edits: view.store.snapshot().size,
        rows: view.pending.snapshot().appendedRows.length,
        undo: view.history.snapshot().undoStack.length,
    }).toEqual({
        warnings: [
            'Nothing was moved: the cut is too large to apply at once '
                + '(160,000 cells; pending changes are limited to about 8 MB). Cut a smaller range.',
        ],
        edits: 0,
        rows: 0,
        undo: 0,
    });
}, 60_000);

it.each(['copy', 'cut'] as const)(
    'pastes a %s where the selection was at Paste, not where a click while editing starts moved it',
    async (action) => {
        const view = await mount({ ungranted: true });
        await view.take(action, 2);
        const finish = await view.start_paste(10);
        await vi.waitUntil(() => view.request_edit_session.mock.calls.length > 0);
        await view.select(1, 15, 1);
        await view.grant();
        await finish();
        expect(ctx.warnings).toEqual([]);
        expect(view.store.snapshot().size).toBe(action === 'cut' ? 4 : 2);
        expect([view.text(1, 10), view.text(1, 11), view.text(1, 15), view.text(1, 16)])
            .toEqual(['new0', 'new1', 'old15', 'old16']);
        expect([view.text(0, 0), view.text(0, 1)]).toEqual(action === 'cut' ? ['', ''] : ['new0', 'new1']);
    },
);

it('stops a Cut pasted over unloaded rows while editing starts, though a click moved the selection to loaded ones', async () => {
    const view = await mount({ ungranted: true });
    await view.take('cut');
    const finish = await view.start_paste(50);
    await vi.waitUntil(() => view.request_edit_session.mock.calls.length > 0);
    await view.select(1, 15, 1);
    await view.grant();
    await finish();
    expect(ctx.warnings).toEqual([NATIVE_PASTE_UNLOADED_MESSAGE]);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.text(0, 0)).toBe('new0');
});

it('pastes a paste queued behind an appending one where the selection was at its Paste', async () => {
    const view = await mount({ hold_append: true, rows: 50 });
    await view.take('copy', 2);
    const finish = await view.start_paste(49);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    view.external_text('queued value');
    const finish_queued = await view.start_paste(10);
    await view.select(1, 15, 1);
    view.release_append();
    await finish();
    await finish_queued();
    expect(ctx.warnings).toEqual([]);
    expect(view.pending.snapshot().appendedRows).toHaveLength(1);
    expect([view.text(1, 49), view.text(1, 50), view.text(1, 10), view.text(1, 15)])
        .toEqual(['new0', 'new1', 'queued value', 'old15']);
});

it('follows its column when a column to its left is hidden while editing starts', async () => {
    const view = await mount({ ungranted: true });
    await view.set_visible_columns([0, 1, 2]);
    await view.take('copy', 2);
    // Aimed at display column 2, source column 2.
    await view.show(6);
    await view.select(2, 10, 1);
    ctx.pasted = undefined;
    act(() => {
        fireEvent.paste(window, {
            clipboardData: { types: [...view.clipboard.keys()], getData: (t: string) => view.clipboard.get(t) },
        });
    });
    const finish = ctx.pasted!;
    await vi.waitUntil(() => view.request_edit_session.mock.calls.length > 0);
    // Source column 1 hidden: source column 2 is display column 1 now.
    await view.set_visible_columns([0, 2]);
    await view.grant();
    const was_act = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    try {
        await finish;
    } finally {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = was_act;
    }
    await act(async () => {});
    expect(ctx.warnings).toEqual([]);
    expect([...view.store.snapshot().keys()].sort()).toEqual(['10:2', '11:2']);
    expect([view.text(1, 10), view.text(1, 11)]).toEqual(['new0', 'new1']);
});

it('stops a paste whose column was hidden while editing starts, with a warning', async () => {
    const view = await mount({ ungranted: true });
    await view.take('copy', 2);
    const finish = await view.start_paste(10);
    await vi.waitUntil(() => view.request_edit_session.mock.calls.length > 0);
    await view.set_visible_columns([0]);
    await view.grant();
    await finish();
    expect(ctx.warnings).toEqual([NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE]);
    expect(view.store.snapshot().size).toBe(0);
});

it('stops a paste whose rows took another order while editing starts, with a warning', async () => {
    const view = await mount({ ungranted: true });
    await view.take('copy', 2);
    const finish = await view.start_paste(10);
    await vi.waitUntil(() => view.request_edit_session.mock.calls.length > 0);
    // Reversed without a remount: source rows 10 and 11 are now display rows
    // 489 and 488, out of the paste's order.
    view.remap((display) => ROWS - 1 - display);
    await view.set_mapping_generation(2);
    await view.show(484);
    await vi.waitUntil(() => view.text(1, 489) === 'old10');
    await view.grant();
    await finish();
    expect(ctx.warnings).toEqual([NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE]);
    expect(view.store.snapshot().size).toBe(0);
});

it('rolls back the rows and pending cells of a paste that throws before it applies, then pastes again', async () => {
    const view = await mount();
    await view.show(ROWS - 16);
    await view.take('copy');
    // Rows 470-499 are the file's, 500-529 pending now.
    await view.paste_at(ROWS - 30);
    expect(view.pending.snapshot().appendedRows).toHaveLength(30);
    const edits = view.store.snapshot();
    const undo = view.history.snapshot().undoStack.length;
    await view.show(ROWS - 20);
    await view.select(1, ROWS - 20, 1);
    Object.assign(navigator.clipboard, {
        read: () => Promise.resolve([{
            types: [...view.clipboard.keys()],
            getType: (type: string) => Promise.resolve({ text: () => Promise.resolve(view.clipboard.get(type)) }),
        }]),
    });
    // Thrown as its Undo entry is staged: after it set the cells of the
    // pending rows it covers and of the 10 it appended, before it committed.
    const failure = new Error('history failed');
    const stage_record = vi.spyOn(view.history, 'stage_record').mockImplementationOnce(() => { throw failure; });
    const was_act = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    let error: unknown;
    try {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
        await ctx.editor!.emit('paste').catch((caught: unknown) => { error = caught; });
    } finally {
        delete (navigator.clipboard as { read?: unknown }).read;
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = was_act;
    }
    await act(async () => {});
    expect(error).toBe(failure);
    expect(stage_record).toHaveBeenCalled();
    expect(ctx.warnings).toEqual(['The paste could not be applied, so nothing was changed.']);
    expect(view.store.snapshot()).toBe(edits);
    expect(view.history.snapshot().undoStack).toHaveLength(undo);
    expect(view.pending.snapshot().appendedRows).toHaveLength(30);
    // The pending rows keep the first paste's values.
    expect([view.text(1, ROWS), view.text(1, ROWS + 29)]).toEqual(['new30', 'new59']);

    // Nothing of it is left holding the grid: the same paste lands whole.
    ctx.warnings = [];
    await view.paste_at(ROWS - 20);
    expect(ctx.warnings).toEqual([]);
    expect(view.pending.snapshot().appendedRows).toHaveLength(40);
    await view.show(ROWS - 20);
    expect(Array.from({ length: 60 }, (_, i) => view.text(1, ROWS - 20 + i)))
        .toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
});

it('keeps a paste that landed before something threw as one Undo step, applied once', async () => {
    const view = await mount();
    await view.show(ROWS - 16);
    await view.take('copy');
    const pending_before = view.pending.snapshot();
    // Thrown by a subscriber of the edits as the paste's commit is announced:
    // after its cells, rows and Undo entry have all landed.
    const failure = new Error('subscriber failed');
    let armed = true;
    const unsubscribe = view.store.subscribe(() => {
        if (!armed) return;
        armed = false;
        throw failure;
    });
    // The history is told of it all the same (the Undo menu stays current).
    let history_told = 0;
    const unsubscribe_history = view.history.subscribe(() => { history_told += 1; });
    // The error is reported apart, in a microtask of its own.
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
        await view.paste_at(ROWS - 30);
        await vi.waitUntil(() => reported.length > 0);
    } finally {
        queue.mockRestore();
        unsubscribe();
        unsubscribe_history();
    }
    expect(armed).toBe(false);
    expect(history_told).toBeGreaterThan(0);
    expect(reported).toEqual([failure]);
    expect(ctx.warnings).toEqual([]);
    // Applied once: 30 file cells and 30 new rows, one Undo entry.
    expect(view.store.snapshot().size).toBe(30);
    expect(view.pending.snapshot().appendedRows).toHaveLength(30);
    const undo = view.history.snapshot().undoStack;
    expect(undo).toHaveLength(1);
    await view.show(ROWS - 30);
    expect(Array.from({ length: 60 }, (_, i) => view.text(1, ROWS - 30 + i)))
        .toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));

    // That one entry undoes exactly what landed: the rows and their cells...
    const action = undo[0].action;
    const rows = plan_pending_row_history_replay(action, 'undo', () => view.pending.snapshot());
    if (rows.kind !== 'plan') throw new Error(`no structural undo: ${rows.kind}`);
    expect(rows.plans).toHaveLength(1);
    expect(rows.plans[0].expected).toBe(view.pending.snapshot());
    expect(rows.plans[0].next.appendedRows).toEqual(pending_before.appendedRows);
    // ...and the file cells, back to no edit at all.
    const entries = new Map(view.store.snapshot());
    const cells = plan_history_replay(action, 'undo', (_worksheet, row, column) => {
        const entry = entries.get(`${row}:${column}`);
        return {
            overlay: entry === undefined ? { kind: 'absent' } : overlay_state_from_dirty_entry(entry),
            persisted: history_value(column === 2 ? `old${row}` : `new${row}`),
            persistedHyperlink: null,
        };
    });
    if (cells.kind !== 'plan') throw new Error(`no cell undo: ${cells.reason}`);
    expect(cells.writes).toHaveLength(30);
    for (const { key, entry } of cells.writes) {
        if (entry === undefined) entries.delete(key);
        else entries.set(key, entry);
    }
    expect(entries.size).toBe(0);
});

it('refuses a paste too large for the pending changes with one message that says how large', async () => {
    const rows = 1600;
    const view = await mount({ rows, columns: 200 });
    await view.scroll_through(0, rows);
    await view.take('copy', 800, 200);
    await (await view.start_paste(800, true, 0))();
    expect({
        warnings: ctx.warnings,
        edits: view.store.snapshot().size,
        undo: view.history.snapshot().undoStack.length,
    }).toEqual({
        warnings: [
            'Nothing was pasted: it is too large to apply at once '
                + '(160,000 cells; pending changes are limited to about 8 MB). Paste a smaller range.',
        ],
        edits: 0,
        undo: 0,
    });
}, 60_000);

it('says once, without the table being busy, that a paste could not be applied completely', async () => {
    const view = await mount();
    await view.show(110);
    await view.take('copy');
    // The edits decline the paste's writes, as for a session that moved on.
    const stage_writes = vi.spyOn(view.store, 'stage_writes').mockReturnValueOnce(undefined);
    await view.paste_at(50);
    expect(stage_writes).toHaveBeenCalled();
    expect(ctx.warnings).toEqual(['The paste could not be applied completely, so nothing was changed.']);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.history.snapshot().undoStack).toHaveLength(0);
});

/** Two saved rows removed at the tail, and a pending row with `cells` after them. */
async function tail_removals_and_a_pending_row(
    view: Awaited<ReturnType<typeof mount>>,
    cells?: readonly Readonly<Record<number, { value: string }>>[],
) {
    await act(async () => {
        expect(view.pending.replace_tail_removals('s', [48, 49].map((sourceRow) => ({
            appendHistoryId: `saved-${sourceRow}`,
            sourceRow,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: {}, format: { kind: 'none' } },
        })))).toBe(true);
        expect(view.pending.append_rows('s', ['existing'], {
            id: 'plain', format: { kind: 'none' },
        }, 1, undefined, cells)).toBe(true);
    });
}

it('refuses an edit typed into a waiting paste\'s own new row, then lands the paste whole', async () => {
    const view = await mount({ hold_append: true, append_in_flight: true });
    await view.take('copy');
    const finish = await view.start_paste(ROWS - 30);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    const real_raf = window.requestAnimationFrame;
    let poll: FrameRequestCallback | undefined;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        if (callback.name === 'poll') {
            poll = callback;
            return -1;
        }
        return real_raf.call(window, callback);
    });
    let edited: unknown;
    try {
        await act(async () => {
            view.release_append();
            await vi.waitUntil(() => poll !== undefined);
        });
        expect(view.pending.snapshot().appendedRows).toHaveLength(30);
        await act(async () => {
            edited = ctx.props!.onCellsEdited!([{
                location: [1, ROWS + 5],
                value: { kind: 'text', data: 'typed in new row', displayData: 'typed in new row', allowOverlay: true },
            } as never], 'edit');
        });
        poll!(0);
        await finish();
    } finally {
        raf.mockRestore();
    }
    expect(edited).toBe('refused');
    expect(ctx.warnings).toEqual([PASTE_ROWS_BEING_ADDED_MESSAGE]);
    expect(view.pending.snapshot().appendedRows).toHaveLength(30);
    expect(view.history.snapshot().undoStack).toHaveLength(1);
    await view.show(ROWS - 30);
    expect(Array.from({ length: 60 }, (_, i) => view.text(1, ROWS - 30 + i)))
        .toEqual(Array.from({ length: 60 }, (_, i) => `new${i}`));
    const undo = view.history.snapshot().undoStack[0].action;
    expect(plan_pending_row_history_replay(undo, 'undo', () => view.pending.snapshot()).kind).toBe('plan');
});

it('refuses an edit to a new row of the paste while it waits, by any edit source', async () => {
    const view = await mount({ hold_append: true, append_in_flight: true, rows: 50 });
    view.external_text('one\ntwo');
    const finish = await view.start_paste(49);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    const real_raf = window.requestAnimationFrame;
    let poll: FrameRequestCallback | undefined;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        if (callback.name === 'poll') {
            poll = callback;
            return -1;
        }
        return real_raf.call(window, callback);
    });
    const results: unknown[] = [];
    try {
        await act(async () => {
            view.release_append();
            await vi.waitUntil(() => poll !== undefined);
        });
        expect(ctx.props!.rows).toBe(51);
        for (const source of ['edit', 'fill', 'delete'] as const) {
            await act(async () => {
                results.push(ctx.props!.onCellsEdited!([{
                    location: [0, 50],
                    value: { kind: 'text', data: `by ${source}`, displayData: `by ${source}`, allowOverlay: true },
                } as never], source as never));
            });
        }
        poll!(0);
        await finish();
    } finally {
        raf.mockRestore();
    }
    expect(results).toEqual(['refused', 'refused', 'refused']);
    expect(ctx.warnings).toEqual(Array(3).fill(PASTE_ROWS_BEING_ADDED_MESSAGE));
    expect([view.text(1, 49), view.text(1, 50), view.text(0, 50)]).toEqual(['one', 'two', '']);
    const undo = view.history.snapshot().undoStack;
    expect(undo).toHaveLength(1);
    expect(plan_pending_row_history_replay(undo[0].action, 'undo', () => view.pending.snapshot()).kind).toBe('plan');
});

it('stops a paste over rows marked removed, and lands the one queued behind it on its pending row', async () => {
    const view = await mount({ hold_append: true, rows: 50 });
    await tail_removals_and_a_pending_row(view, [{ 0: { value: 'original-A' } }]);
    expect(ctx.props!.rows).toBe(50);
    expect(view.text(0, 49)).toBe('original-A');

    // Rows 48 and 49 of its five are marked removed: it stops before asking
    // for any rows.
    view.external_text('first\nsecond\nthird\nfourth\nfifth');
    const finish = await view.start_paste(47);
    // Aimed at the pending row 'existing', first column.
    view.external_text('queued value');
    const finish_queued = await view.start_paste(49, false, 0);
    await finish();
    await finish_queued();

    expect(view.on_append_rows).not.toHaveBeenCalled();
    const existing = view.pending.snapshot().appendedRows.find((row) => row.id === 'existing');
    expect({
        existing: existing?.cells,
        rows: view.pending.snapshot().appendedRows.map((row) => row.id),
        edits: view.store.snapshot().size,
        warnings: ctx.warnings,
    }).toEqual({
        existing: { 0: expect.objectContaining({ value: 'queued value' }) },
        rows: ['existing'],
        edits: 0,
        warnings: [NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE],
    });
});

it('stops, rather than paste in part, when its new rows add no rows to the view', async () => {
    const view = await mount({ rows: 50 });
    await tail_removals_and_a_pending_row(view);
    view.external_text('first\nsecond\nthird\nfourth\nfifth');
    await view.paste_at(47);
    expect(ctx.warnings).toEqual(['The table layout changed while pasting. No cells were changed.']);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.history.snapshot().undoStack).toHaveLength(0);
    expect(view.pending.snapshot().appendedRows.map((row) => row.id)).toEqual(['existing']);
});

it('stops a clipboard read begun in a grid that went away before it landed', async () => {
    const view = await mount({ rows: 50 });
    await view.show(0);
    await view.select(1, 10, 1);
    let resolve_clipboard!: (text: string) => void;
    const readText = vi.fn(() => new Promise<string>((resolve) => { resolve_clipboard = resolve; }));
    Object.assign(navigator.clipboard, { readText });
    try {
        const pasting = ctx.editor!.emit('paste');
        await vi.waitUntil(() => readText.mock.calls.length === 1);
        const old_editor = ctx.editor;
        // Every column hidden (the grid goes away), then another one shown.
        await view.set_visible_columns([]);
        expect(ctx.editor).toBe(null);
        await view.set_visible_columns([0]);
        expect(ctx.editor).not.toBe(old_editor);
        resolve_clipboard('old grid paste');
        await pasting;
        expect({ edits: [...view.store.snapshot()], warnings: ctx.warnings }).toEqual({
            edits: [],
            warnings: ['The table layout changed while pasting. No cells were changed.'],
        });
    } finally {
        delete (navigator.clipboard as { readText?: unknown }).readText;
    }
});

it('removes the rows it installed when settling their append throws', async () => {
    const view = await mount({ rows: 50 });
    const original = view.on_append_rows.getMockImplementation()!;
    const error = new Error('host failed while settling append');
    const settle = vi.fn(() => { throw error; });
    view.on_append_rows.mockImplementationOnce(async (count) => ({
        ...await original(count),
        settle,
    }));
    await view.show(40);
    await view.select(1, 49, 1);
    Object.assign(navigator.clipboard, { readText: vi.fn(async () => 'one\ntwo') });
    try {
        await expect(ctx.editor!.emit('paste')).rejects.toBe(error);
    } finally {
        delete (navigator.clipboard as { readText?: unknown }).readText;
    }
    expect(settle).toHaveBeenCalledWith(true);
    expect(ctx.warnings).toEqual(['The paste could not be applied, so nothing was changed.']);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.history.snapshot().undoStack).toHaveLength(0);
    expect(view.pending.snapshot().appendedRows).toHaveLength(0);
});

it('says to scroll when a merge anchor above the view holds the rest of its rows', async () => {
    const view = await mount({
        columns: 3,
        estimated_row_bytes: 7 * 1024 * 1024,
        merges: [{ startRow: 200, endRow: 216, startCol: 0, endCol: 0 }],
    });
    await view.show(0);
    view.external_text(Array.from({ length: 17 }, () => 'anchor\tvalue').join('\n'));
    await (await view.start_paste(200, false, 0))();
    expect(ctx.warnings).toEqual([NATIVE_PASTE_UNLOADED_MESSAGE]);
    ctx.warnings = [];
    // Rows 201-216 in view, and the merge's anchor row 200 with them.
    await view.show(201);
    await vi.waitUntil(() => view.text(1, 200) === 'v200' && view.text(1, 216) === 'v216');
    await (await view.start_paste(200, false, 0))();
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(18);
});

it('appends no row for the empty record after a final line break on the last row', async () => {
    const view = await mount({ rows: 50 });
    view.external_text('last\n');
    await view.paste_at(49);
    expect(ctx.warnings).toEqual([]);
    expect(view.text(1, 49)).toBe('last');
    expect(view.pending.snapshot().appendedRows).toHaveLength(0);
});

it('still writes an explicit blank field after a final tab on the last row', async () => {
    const view = await mount({ rows: 50 });
    view.external_text('a\t\n');
    await (await view.start_paste(49, true, 0))();
    expect(ctx.warnings).toEqual([]);
    expect([view.text(0, 49), view.text(1, 49)]).toEqual(['a', '']);
    expect(view.store.snapshot().size).toBe(2);
    expect(view.pending.snapshot().appendedRows).toHaveLength(0);
});

it('pastes into a remounted grid with its own ticket while the paste begun in the old one waits', async () => {
    const view = await mount({ rows: 50 });
    await view.show(0);
    await view.select(1, 10, 1);
    let resolve_clipboard!: (text: string) => void;
    const readText = vi.fn(() => new Promise<string>((resolve) => { resolve_clipboard = resolve; }));
    Object.assign(navigator.clipboard, { readText });
    try {
        const old_editor = ctx.editor;
        const old_paste = old_editor!.emit('paste');
        await vi.waitUntil(() => readText.mock.calls.length === 1);
        try {
            await view.set_visible_columns([]);
            expect(ctx.editor).toBe(null);
            await view.set_visible_columns([0, 2]);
            expect(ctx.editor).not.toBe(old_editor);
            vi.mocked(Object.getOwnPropertyDescriptor(document, 'activeElement')!.get!)
                .mockImplementation(() => document.querySelector('[data-testid="data-grid-canvas"]'));
            await view.show(0);
            await vi.waitUntil(() => view.text(1, 10) === 'old10');
            view.external_text('fresh grid paste');
            await view.paste_at(20);
            expect({ old: view.text(1, 10), fresh: view.text(1, 20), warnings: ctx.warnings })
                .toEqual({ old: 'old10', fresh: 'fresh grid paste', warnings: [] });
        } finally {
            resolve_clipboard('old grid paste');
            await old_paste;
        }
    } finally {
        delete (navigator.clipboard as { readText?: unknown }).readText;
    }
});

it('warns when the layout changes while a paste waits for the host to admit its rows', async () => {
    const view = await mount({ hold_append: true, rows: 50 });
    view.external_text('one\ntwo');
    const finish = await view.start_paste(49);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    await view.set_visible_columns([2, 0]);
    view.release_append();
    await finish();
    expect(view.store.snapshot().size).toBe(0);
    expect(view.pending.snapshot().appendedRows).toHaveLength(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE]);
});

it('refuses a highlight on a row a waiting paste appended', async () => {
    const view = await mount({ hold_append: true, append_in_flight: true, rows: 50 });
    view.external_text('one\ntwo');
    const finish = await view.start_paste(49);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    const real_raf = window.requestAnimationFrame;
    let poll: FrameRequestCallback | undefined;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        if (callback.name === 'poll') {
            poll = callback;
            return -1;
        }
        return real_raf.call(window, callback);
    });
    let result: boolean | undefined;
    try {
        await act(async () => {
            view.release_append();
            await vi.waitUntil(() => poll !== undefined);
        });
        expect(ctx.props!.rows).toBe(51);
        await view.select(1, 50, 1);
        await act(async () => {
            result = view.highlight_ref.current!.apply('yellow');
        });
        poll!(0);
        await finish();
    } finally {
        raf.mockRestore();
    }
    expect({
        result, warnings: ctx.warnings, rows: view.pending.snapshot().appendedRows.length,
        value: view.text(1, 49), history: view.history.snapshot().undoStack.map(({ action }) => action.label),
    }).toEqual({
        result: false, warnings: [PASTE_ROWS_BEING_ADDED_MESSAGE], rows: 1,
        value: 'one', history: [expect.stringMatching(/paste/i)],
    });
});

it('stops a queued paste aimed at a removed row rather than write into the row composed in its place', async () => {
    const view = await mount({ rows: 50 });
    await tail_removals_and_a_pending_row(view);
    await view.show(0);
    await view.select(1, 10, 1);
    let resolve_clipboard!: (text: string) => void;
    const readText = vi.fn(() => new Promise<string>((resolve) => { resolve_clipboard = resolve; }));
    Object.assign(navigator.clipboard, { readText });
    try {
        const first = ctx.editor!.emit('paste');
        await vi.waitUntil(() => readText.mock.calls.length === 1);
        try {
            view.external_text('paste aimed at a removed row');
            const finish = await view.start_paste(48);
            fireEvent.click(view.ui.getByRole('button', { name: 'Add rows' }));
            fireEvent.click(view.ui.getByRole('button', { name: 'Compose row…' }));
            fireEvent.change(view.ui.getByLabelText('last'), { target: { value: 'value from the composer' } });
            fireEvent.click(view.ui.getByRole('button', { name: 'Stage row' }));
            await vi.waitUntil(() => view.pending.snapshot().appendedRows.some((row) =>
                row.id === 'appended-0' && row.cells[2]?.value === 'value from the composer'));
            await act(async () => {});
            resolve_clipboard('first paste');
            await first;
            await finish();
            expect(view.pending.snapshot().appendedRows.find((row) => row.id === 'appended-0')?.cells[2]?.value)
                .toBe('value from the composer');
            expect(ctx.warnings).toContain(NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE);
        } finally {
            resolve_clipboard('first paste');
            await first;
        }
    } finally {
        delete (navigator.clipboard as { readText?: unknown }).readText;
    }
});

it('says to scroll when the pages in view hold all its rows, though they are more than the view shows', async () => {
    const view = await mount({ estimated_row_bytes: 4 * 1024 * 1024 });
    await view.show(0);
    view.external_text(Array(17).fill('pasted').join('\n'));
    await view.paste_at(201, false);
    const initialWarnings = [...ctx.warnings];
    expect(view.store.snapshot().size).toBe(0);
    ctx.warnings = [];
    // The 16-row viewport includes pages 200–201 through 216–217.
    await view.show(201);
    await vi.waitUntil(() => view.text(1, 201) === 'old201' && view.text(1, 217) === 'old217');
    await view.paste_at(201, false);
    expect(view.store.snapshot().size).toBe(17);
    expect(ctx.warnings).toEqual([]);
    expect(initialWarnings).toEqual([NATIVE_PASTE_UNLOADED_MESSAGE]);
});

it('removes the rows and releases the host when announcing a paste\'s new rows throws', async () => {
    const view = await mount({ rows: 50 });
    await view.show(40);
    await view.select(1, 49, 1);
    const failure = new Error('pending row listener failed');
    const original = view.on_append_rows.getMockImplementation()!;
    const settle = vi.fn();
    view.on_append_rows.mockImplementationOnce(async (count) => ({
        ...await original(count), settle,
    }));
    const unsubscribe = view.pending.subscribe(() => {
        if (view.pending.snapshot().appendedRows.length > 0) {
            unsubscribe();
            throw failure;
        }
    });
    Object.assign(navigator.clipboard, { readText: vi.fn(async () => 'one\ntwo') });
    try {
        await expect(ctx.editor!.emit('paste')).rejects.toBe(failure);
    } finally {
        delete (navigator.clipboard as { readText?: unknown }).readText;
        unsubscribe();
    }
    expect({
        rows: view.pending.snapshot().appendedRows.map(({ id }) => id),
        settled: settle.mock.calls,
        warnings: ctx.warnings,
    }).toEqual({
        rows: [],
        settled: [[false]],
        warnings: ['The paste could not be applied, so nothing was changed.'],
    });
});

it('stops a paste past the rows it names by identity when the layout changes while it waits', async () => {
    const count = 10_001;
    const view = await mount({ ungranted: true, rows: count });
    await view.show(0, count);
    await vi.waitUntil(() => Array.from({ length: 101 }, (_, i) =>
        view.text(1, i * 100) === `old${i * 100}`).every(Boolean), { timeout: 5000 });
    view.external_text(Array(count).fill('pasted').join('\n'));
    const finish = await view.start_paste(0, false);
    await vi.waitUntil(() => view.request_edit_session.mock.calls.length === 1);
    await view.set_visible_columns([2]);
    await view.grant();
    await finish();
    expect(view.store.snapshot().size).toBe(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE]);
});

it('stops a paste whose row, unloaded at its gesture, loads only after the layout moved', async () => {
    const view = await mount({ ungranted: true });
    await view.show(0);
    await vi.waitUntil(() => view.text(1, 99) === 'old99');
    expect(view.text(1, 100)).toBe('');
    view.external_text('first\nsecond');
    const finish = await view.start_paste(99, false);
    await vi.waitUntil(() => view.request_edit_session.mock.calls.length === 1);
    await view.set_visible_columns([2]);
    await view.show(99);
    await vi.waitUntil(() => view.text(0, 100) === 'old100');
    await view.grant();
    await finish();
    expect(view.store.snapshot().size).toBe(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE]);
});

it('stops a paste whose row was marked removed while editing starts, with a warning', async () => {
    const view = await mount({ ungranted: true, rows: 50 });
    view.external_text('X');
    const finish = await view.start_paste(49);
    await vi.waitUntil(() => view.request_edit_session.mock.calls.length > 0);
    await act(async () => {
        expect(view.pending.replace_tail_removals('s', [49].map((sourceRow) => ({
            appendHistoryId: `saved-${sourceRow}`,
            sourceRow,
            savedFingerprint: 'fingerprint',
            savedRow: { cells: {}, format: { kind: 'none' } },
        })))).toBe(true);
    });
    await view.grant();
    await finish();
    expect({
        warnings: ctx.warnings,
        edits: view.store.snapshot().size,
        rows: view.pending.snapshot().appendedRows.length,
        undo: view.history.snapshot().undoStack.length,
    }).toEqual({ warnings: [NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE], edits: 0, rows: 0, undo: 0 });
});

it('refuses removing a row a waiting paste appended from the row menu', async () => {
    const view = await mount({ hold_append: true, append_in_flight: true, rows: 50 });
    view.external_text('one\ntwo');
    const finish = await view.start_paste(49);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    const real_raf = window.requestAnimationFrame;
    let poll: FrameRequestCallback | undefined;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        if (callback.name === 'poll') {
            poll = callback;
            return -1;
        }
        return real_raf.call(window, callback);
    });
    try {
        await act(async () => {
            view.release_append();
            await vi.waitUntil(() => poll !== undefined);
        });
        expect(ctx.props!.rows).toBe(51);
        await act(async () => {
            (ctx.props!.onCellContextMenu as unknown as (cell: [number, number], event: Record<string, unknown>) => void)([-1, 50], {
                preventDefault: vi.fn(),
                bounds: { x: 0, y: 24 * 51, width: 40, height: 24 },
                localEventX: 10,
                localEventY: 10,
            });
        });
        await act(async () => {
            fireEvent.click(view.ui.getByRole('menuitem', { name: 'Remove pending row' }));
        });
        poll!(0);
        await finish();
    } finally {
        raf.mockRestore();
    }
    expect({
        warnings: ctx.warnings,
        rows: view.pending.snapshot().appendedRows.length,
        history: view.history.snapshot().undoStack.map(({ action }) => action.label),
    }).toEqual({
        warnings: [PASTE_ROWS_BEING_ADDED_MESSAGE],
        rows: 1,
        history: [expect.stringMatching(/paste/i)],
    });
    expect([view.text(1, 49), view.text(1, 50)]).toEqual(['one', 'two']);
});

it('does not paste into the grid a paste made while it was not focused, when focus arrives before it runs', async () => {
    const view = await mount();
    await view.show(6);
    await view.select(1, 10, 1);
    view.external_text('not for the grid');
    const canvas = view.ui.getByTestId('data-grid-canvas');
    let focused = false;
    vi.mocked(Object.getOwnPropertyDescriptor(document, 'activeElement')!.get!)
        .mockImplementation(() => (focused ? canvas : document.body) as Element);
    try {
        act(() => {
            fireEvent.paste(window, {
                clipboardData: { types: [...view.clipboard.keys()], getData: (t: string) => view.clipboard.get(t) },
            });
            // Focus moves into the grid before the paste runs.
            focused = true;
        });
        await act(async () => {});
        await vi.waitFor(() => expect(ctx.props!.onPaste).toBeDefined());
        await act(async () => {});
    } finally {
        focused = true;
    }
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(0);
    expect(view.text(1, 10)).toBe('old10');
});

it('warns when the layout changes while a paste\'s new rows render', async () => {
    const view = await mount({ hold_append: true, append_in_flight: true, rows: 50 });
    view.external_text('one\ntwo');
    const finish = await view.start_paste(49);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    const real_raf = window.requestAnimationFrame;
    let poll: FrameRequestCallback | undefined;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        if (callback.name === 'poll') {
            poll = callback;
            return -1;
        }
        return real_raf.call(window, callback);
    });
    try {
        await act(async () => {
            view.release_append();
            await vi.waitUntil(() => poll !== undefined);
        });
        // A column moves before the poll sees the rows rendered.
        await view.set_visible_columns([2, 0]);
        poll!(0);
        await finish();
    } finally {
        raf.mockRestore();
    }
    expect({
        warnings: ctx.warnings,
        edits: view.store.snapshot().size,
        rows: view.pending.snapshot().appendedRows.length,
    }).toEqual({ warnings: [NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE], edits: 0, rows: 0 });
});

it('says a paste of heavy rows cannot fit without walking every merge for every view', async () => {
    // 1,000 two-row merges down the first column, over rows a page apiece.
    const merges = Array.from({ length: 1000 }, (_, i) => ({ startRow: 2 * i, endRow: 2 * i + 1, startCol: 0, endCol: 0 }));
    const view = await mount({ rows: 3000, merges, estimated_row_bytes: 7 * 1024 * 1024 });
    await view.show(0);
    const visits = async (rows: number) => {
        view.external_text(Array.from({ length: rows }, () => 'x').join('\n'));
        const before = paste_fit_counters.merges_visited;
        await view.paste_at(1001, false);
        return paste_fit_counters.merges_visited - before;
    };
    // 20 rows: more than a view holds, so each view is tried, each with
    // only the merges that reach into it.
    expect(await visits(20)).toBeLessThan(200);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_TOO_MANY_ROWS_MESSAGE]);
    // 200 rows: more pages than any view keeps, so no view is tried.
    ctx.warnings = [];
    expect(await visits(200)).toBe(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_TOO_MANY_ROWS_MESSAGE]);
    expect(view.store.snapshot().size).toBe(0);
});

it('releases the host, and takes its rows back, when announcing a paste\'s new rows throws every time', async () => {
    const view = await mount({ rows: 50 });
    await view.show(40);
    await view.select(1, 49, 1);
    const original = view.on_append_rows.getMockImplementation()!;
    const settle = vi.fn();
    view.on_append_rows.mockImplementationOnce(async (count) => ({
        ...await original(count), settle,
    }));
    // Throws when told of the rows, and again when told they are gone.
    const failure = new Error('observer failed for both append and rollback');
    const listener = vi.fn(() => { throw failure; });
    const unsubscribe = view.pending.subscribe(listener);
    Object.assign(navigator.clipboard, { readText: vi.fn(async () => 'one\ntwo') });
    try {
        await expect(ctx.editor!.emit('paste')).rejects.toBe(failure);
    } finally {
        delete (navigator.clipboard as { readText?: unknown }).readText;
        unsubscribe();
    }
    expect(listener).toHaveBeenCalledTimes(2);
    expect(view.pending.snapshot().appendedRows).toEqual([]);
    expect(settle.mock.calls).toEqual([[false]]);
    expect(ctx.warnings).toEqual(['The paste could not be applied, so nothing was changed.']);
});

it('says to scroll, not to paste a smaller range, when it cannot afford to try every view', async () => {
    // A merge down 20,001 rows of the first column: a paste over it writes its
    // anchor and the 16 rows below, which one view of the bottom keeps loaded
    // with the anchor's page; but finding that view means trying ~20,000.
    const end_row = 20000;
    const view = await mount({
        rows: end_row + 150,
        estimated_row_bytes: 4 * 1024 * 1024,
        merges: [{ startRow: 0, endRow: end_row, startCol: 0, endCol: 0 }],
    });
    await view.show(0, 110);
    await vi.waitUntil(() => view.text(0, 0) === 'new0');
    view.external_text(Array(end_row + 17).fill('pasted').join('\n'));
    await (await view.start_paste(0, false, 0))();
    expect(view.store.snapshot().size).toBe(0);
    expect(ctx.warnings).toEqual([NATIVE_PASTE_UNLOADED_MESSAGE]);
    ctx.warnings = [];
    await view.show(end_row, 110);
    await vi.waitUntil(() => view.text(0, 0) === 'new0' && view.text(0, end_row + 16) === 'new20016');
    await (await view.start_paste(0, false, 0))();
    expect(ctx.warnings).toEqual([]);
    expect(view.store.snapshot().size).toBe(17);
}, 60_000);

it('takes back an old grid\'s waiting paste rows when it goes away, and guards the new grid\'s paste rows', async () => {
    const view = await mount({ hold_append: true, append_in_flight: true, rows: 50 });
    view.external_text('old first\nold second');
    const finish_old = await view.start_paste(49);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    const real_raf = window.requestAnimationFrame;
    const polls: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        if (callback.name === 'poll') {
            polls.push(callback);
            return -1;
        }
        return real_raf.call(window, callback);
    });
    try {
        await act(async () => {
            view.release_append();
            await vi.waitUntil(() => polls.length > 0);
        });
        expect(ctx.props!.rows).toBe(51);
        const old_poll = polls.shift()!;
        // Every column hidden (the grid goes away), then shown again: the old
        // paste's row is taken back before the new grid shows it.
        await view.set_visible_columns([]);
        expect(view.pending.snapshot().appendedRows).toEqual([]);
        await view.set_visible_columns([0, 2]);
        vi.mocked(Object.getOwnPropertyDescriptor(document, 'activeElement')!.get!)
            .mockImplementation(() => document.querySelector('[data-testid="data-grid-canvas"]'));
        expect(ctx.props!.rows).toBe(50);
        // A paste in the new grid appends a row and waits.
        view.external_text('new first\nnew second');
        const finish_new = await view.start_paste(49);
        await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 2);
        await act(async () => {
            view.release_append();
            await vi.waitUntil(() => polls.length > 0);
        });
        expect(ctx.props!.rows).toBe(51);
        // Typed into the new paste's row meanwhile: refused.
        await act(async () => {
            expect(ctx.props!.onCellsEdited!([{
                location: [0, 50],
                value: { kind: 'text', data: 'typed meanwhile', displayData: 'typed meanwhile', allowOverlay: true },
            } as never], 'edit')).toBe('refused');
        });
        expect(ctx.warnings).toContain(PASTE_ROWS_BEING_ADDED_MESSAGE);
        await act(async () => {
            old_poll(0);
            polls.shift()!(0);
        });
        await finish_old();
        await finish_new();
    } finally {
        raf.mockRestore();
    }
    // The new paste lands whole, as one Undo step that replays.
    expect(view.pending.snapshot().appendedRows).toHaveLength(1);
    expect([view.text(1, 49), view.text(1, 50), view.text(0, 50)]).toEqual(['new first', 'new second', '']);
    const undo = view.history.snapshot().undoStack;
    expect(undo).toHaveLength(1);
    expect(plan_pending_row_history_replay(undo[0].action, 'undo', () => view.pending.snapshot()).kind).toBe('plan');
});

it('stops, whole, a paste whose destination column was deleted while it read the clipboard', async () => {
    const view = await mount({
        rows: 50,
        columns: 3,
        extra_props: {
            transform_sections: true,
            structural_support: {
                rows: { supported: true },
                columns: { supported: true },
                basis: { kind: 'delimited', byteLength: 10, digest: 'digest', sourceRowCount: 50, sourceColumnCount: 3 },
            },
        } as unknown as Partial<GridShellProps>,
    });
    await view.show(0);
    await view.select(0, 10, 1);
    let resolve_clipboard!: (text: string) => void;
    const readText = vi.fn(() => new Promise<string>((resolve) => { resolve_clipboard = resolve; }));
    Object.assign(navigator.clipboard, { readText });
    try {
        const pasting = ctx.editor!.emit('paste');
        await vi.waitUntil(() => readText.mock.calls.length === 1);
        // The second destination column is deleted meanwhile: it stays in
        // view, marked removed.
        await act(async () => {
            (ctx.props!.onHeaderContextMenu as unknown as (column: number, event: Record<string, unknown>) => void)(1, {
                preventDefault: vi.fn(),
                bounds: { x: 140, y: 0, width: 100, height: 36 },
                localEventX: 10,
                localEventY: 10,
            });
        });
        await act(async () => fireEvent.click(view.ui.getByRole('menuitem', { name: 'Delete column' })));
        expect(view.pending.snapshot().columnLayout?.removedSourceColumns).toEqual([1]);
        await act(async () => {
            resolve_clipboard('first destination\tsecond destination');
            await pasting;
        });
    } finally {
        delete (navigator.clipboard as { readText?: unknown }).readText;
    }
    expect({
        values: [view.text(0, 10), view.text(1, 10)],
        edits: view.store.snapshot().size,
        warnings: ctx.warnings,
    }).toEqual({ values: ['v10', 'v10'], edits: 0, warnings: [NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE] });
});

it('stops, whole, a paste that reaches across a column already marked removed', async () => {
    const view = await mount({
        rows: 50,
        columns: 3,
        extra_props: {
            transform_sections: true,
            structural_support: {
                rows: { supported: true },
                columns: { supported: true },
                basis: { kind: 'delimited', byteLength: 10, digest: 'digest', sourceRowCount: 50, sourceColumnCount: 3 },
            },
        } as unknown as Partial<GridShellProps>,
    });
    await view.show(0);
    await act(async () => {
        (ctx.props!.onHeaderContextMenu as unknown as (column: number, event: Record<string, unknown>) => void)(1, {
            preventDefault: vi.fn(),
            bounds: { x: 140, y: 0, width: 100, height: 36 },
            localEventX: 10,
            localEventY: 10,
        });
    });
    await act(async () => fireEvent.click(view.ui.getByRole('menuitem', { name: 'Delete column' })));
    expect(view.pending.snapshot().columnLayout?.removedSourceColumns).toEqual([1]);
    await view.select(0, 10, 1);
    const readText = vi.fn(async () => 'first\tsecond\tthird');
    Object.assign(navigator.clipboard, { readText });
    try {
        await act(async () => {
            await ctx.editor!.emit('paste');
        });
    } finally {
        delete (navigator.clipboard as { readText?: unknown }).readText;
    }
    expect({
        values: [view.text(0, 10), view.text(1, 10), view.text(2, 10)],
        edits: view.store.snapshot().size,
        warnings: ctx.warnings,
    }).toEqual({ values: ['v10', 'v10', 'v10'], edits: 0, warnings: [NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE] });
});

it('stops a queued paste reaching into a row added by something other than a paste ahead of it', async () => {
    const view = await mount({ hold_append: true, rows: 50 });
    await view.take('copy', 2);
    // The first would append row 50.
    const finish_first = await view.start_paste(49);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    // The second, queued, reaches past the last row to row 51.
    view.external_text('p2a\np2b\np2c\np2d');
    const finish_second = await view.start_paste(48, false);
    // Meanwhile a row is added by something other than a paste (a composed
    // row, say): it takes row 50, and the first stops, appending nothing.
    await act(async () => {
        expect(view.pending.append_rows('s', ['other'], {
            id: 'plain', format: { kind: 'none' },
        }, 1)).toBe(true);
    });
    view.release_append();
    await finish_first();
    // The second either ends, refused, or takes row 50 as a paste ahead's
    // and asks for row 51: whichever comes first, and soon.
    let second_ended = false;
    const second = finish_second().then(() => { second_ended = true; });
    try {
        await vi.waitUntil(
            () => second_ended || view.on_append_rows.mock.calls.length > 1,
            { timeout: 2000 },
        );
        // The second does not take row 50 as rows a paste ahead of it appended.
        expect(view.on_append_rows).toHaveBeenCalledTimes(1);
        expect(second_ended).toBe(true);
    } finally {
        // A second that asked for rows is let go, so it ends here.
        view.release_append();
        await second;
    }
    expect(ctx.warnings).toEqual([NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE, NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE]);
    expect(view.pending.snapshot().appendedRows.map((row) => row.id)).toEqual(['other']);
    expect(view.store.snapshot().size).toBe(0);
    expect([48, 49, 50].map((row) => view.text(1, row))).toEqual(['old48', 'old49', '']);
});

it('stops, whole, a paste whose destination column was deleted while it waited for the rows it appends', async () => {
    const view = await mount({
        rows: 50,
        columns: 3,
        hold_append: true,
        extra_props: {
            transform_sections: true,
            structural_support: {
                rows: { supported: true },
                columns: { supported: true },
                basis: { kind: 'delimited', byteLength: 10, digest: 'digest', sourceRowCount: 50, sourceColumnCount: 3 },
            },
        } as unknown as Partial<GridShellProps>,
    });
    await view.take('copy', 2, 2);
    const finish = await view.start_paste(49, true, 0);
    await vi.waitUntil(() => view.on_append_rows.mock.calls.length === 1);
    await act(async () => {
        (ctx.props!.onHeaderContextMenu as unknown as (column: number, event: Record<string, unknown>) => void)(1, {
            preventDefault: vi.fn(),
            bounds: { x: 140, y: 0, width: 100, height: 36 },
            localEventX: 10,
            localEventY: 10,
        });
    });
    await act(async () => fireEvent.click(view.ui.getByRole('menuitem', { name: 'Delete column' })));
    expect(view.pending.snapshot().columnLayout?.removedSourceColumns).toEqual([1]);
    view.release_append();
    await finish();
    expect({
        values: [view.text(0, 49), view.text(1, 49)],
        edits: view.store.snapshot().size,
        appended: view.pending.snapshot().appendedRows.length,
        warnings: ctx.warnings,
    }).toEqual({ values: ['v49', 'v49'], edits: 0, appended: 0, warnings: [NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE] });
});

it('pastes the app\'s own copy of a bold number onto a bold value as a clone of the copied cell', async () => {
    const workbook = await XlsxDataSource.create(build_fixture_xlsx({
        sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1" s="1"><v>42</v></c><c r="B1" s="1"><v>7</v></c><c r="C1"><v>9</v></c></row></sheetData>' }],
    }));
    const view = await mount({ workbook, rows: 1 });
    await view.take('copy', 1);
    await (await view.start_paste(0, true, 1))();
    // Its value as the cell holds it, not the bold destination's runs: Save
    // writes the copied cell's own `<c>`.
    expect(view.store.get('0:1')).toMatchObject({
        value: '42',
        clonedFrom: { row: 0, col: 0, content: { row: 0, col: 0 }, revision: 'workbook-digest', format: { bold: true } },
    });
    expect(view.store.get('0:1')?.valueRuns).toBeUndefined();
});

it('pastes the app\'s own copy of a bold string that reads as a number as that string', async () => {
    const workbook = await XlsxDataSource.create(build_fixture_xlsx({
        sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1" s="1" t="inlineStr"><is><t>1e3</t></is></c><c r="B1"><v>7</v></c><c r="C1"><v>9</v></c></row></sheetData>' }],
    }));
    const view = await mount({ workbook, rows: 1 });
    await view.take('copy', 1);
    await (await view.start_paste(0, true, 1))();
    expect(view.store.get('0:1')).toMatchObject({ value: '1e3', valueKind: 't', clonedFrom: { content: { row: 0, col: 0 } } });
});

it('pastes the app\'s own copy onto a cell with the same text as a clone of the copied cell', async () => {
    const workbook = await XlsxDataSource.create(build_fixture_xlsx({
        sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1" s="1"><v>42</v></c><c r="B1"><v>42</v></c><c r="C1"><v>9</v></c></row></sheetData>' }],
    }));
    const view = await mount({ workbook, rows: 1 });
    await view.take('copy', 1);
    await (await view.start_paste(0, true, 1))();
    expect(view.store.get('0:1')?.clonedFrom).toMatchObject({ row: 0, col: 0, format: { bold: true } });
    // Onto itself it is still nothing.
    await view.take('copy', 1);
    await (await view.start_paste(0, true, 0))();
    expect(view.store.get('0:0')).toBeUndefined();
});

it('pastes a formula copied before the file changed as its clipboard text, never the formula, and says so', async () => {
    const bytes = build_fixture_xlsx({
        sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1" s="1"><f>C1+1</f><v>11</v></c><c r="B1"><v>7</v></c><c r="C1"><v>10</v></c></row></sheetData>' }],
    });
    const workbook = await XlsxDataSource.create(bytes);
    const view = await mount({ workbook, rows: 1 });
    await view.take('copy', 1);
    expect(view.clipboard.get('text/plain')).toBe('11');
    await view.rerender({ source_digest: 'another-digest' });
    await (await view.start_paste(0, true, 1))();
    await vi.waitFor(() => expect(ctx.warnings).toContainEqual(expect.stringContaining('pasted as text')));
    // Text from another program, in the cell's own style: the number 11.
    expect(view.store.get('0:1')).toMatchObject({ value: '11' });
    expect(view.store.get('0:1')?.clonedFrom).toBeUndefined();
    const { write_xlsx_workbook_cell_edits } = await import('../xlsx-package');
    const { open_xlsx, part_text } = await import('./helpers/xlsx-viewer');
    const host = await open_xlsx(write_xlsx_workbook_cell_edits(bytes,
        [{ sheetIndex: 0, edits: [{ row: 0, col: 2, value: '12' }] }]),
        { state: { excelFirstRowHeaders: { Data: 'off' } } });
    expect((await host.save([{ sheetIndex: 0, cells: Object.fromEntries(view.store.snapshot()) as never }])).success).toBe(true);
    expect(part_text(host.file.bytes, 'xl/worksheets/sheet1.xml')).toMatch(/<c r="B1"(?: t="n")?><v>11<\/v><\/c>/);
});

it('copies a pasted copy that no longer clones as the text it shows, by keys and by the menu', async () => {
    const workbook = await XlsxDataSource.create(build_fixture_xlsx({
        sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1" s="2"><v>0.5</v></c><c r="B1"><v>7</v></c><c r="C1"><v>9</v></c></row></sheetData>' }],
    }));
    const grid_actions_ref = React.createRef<import('../webview/grid-shell').GridActionsHandle>();
    const view = await mount({ workbook, rows: 1, extra_props: { grid_actions_ref } });
    // A1 copied with Formatting on (the clipboard held 50%), pasted on B1,
    // then the file changed: B1 is 50% pasted from another program.
    await act(async () => view.store.install({ session_id: 's' }, { '0:1': {
        value: '0.5', base: '7', formattingKnown: true,
        clonedFrom: { row: 0, col: 0, order: 1, revision: 'an-earlier-digest', format: { numberFormat: { code: '0%' } },
            content: { row: 0, col: 0 }, clip: '50%' },
    } }));
    await view.show(0);
    expect(view.text(1, 0)).toBe('50%');
    await view.select(1, 0, 1);
    view.clipboard.clear();
    fireEvent.copy(window, { clipboardData: { types: [], setData: (t: string, v: string) => view.clipboard.set(t, v) } });
    expect(view.clipboard.get('text/plain')).toBe('50%');
    const write = vi.fn(async () => {});
    vi.stubGlobal('ClipboardItem', class { constructor(readonly items: Record<string, Blob>) {} });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => {}), write } });
    await act(async () => grid_actions_ref.current!.copy_selection());
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    const items = (write.mock.calls as unknown as [{ items: Record<string, Blob> }[]][])[0][0][0].items;
    const read = (blob: Blob) => new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blob);
    });
    expect(await read(items['text/plain'])).toBe('50%');
});

it('copies a merge from the menu without the hidden contents of the cells it covers', async () => {
    const workbook = await XlsxDataSource.create(build_fixture_xlsx({
        sheets: [{ name: 'Data', body: '<sheetData><row r="1"><c r="A1"><v>10</v></c><c r="B1" s="1"><v>42</v></c></row>'
            + '<row r="2"><c r="A2"><v>7</v></c><c r="B2"><v>9</v></c></row></sheetData>'
            + '<mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>' }],
    }));
    const grid_actions_ref = React.createRef<import('../webview/grid-shell').GridActionsHandle>();
    const view = await mount({
        workbook, rows: 2, merges: [{ startRow: 0, endRow: 0, startCol: 0, endCol: 1 }],
        extra_props: { grid_actions_ref },
    });
    const write = vi.fn(async () => {});
    vi.stubGlobal('ClipboardItem', class { constructor(readonly items: Record<string, Blob>) {} });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => {}), write } });
    await view.show(0);
    await view.select(0, 0, 1, 2);
    await act(async () => grid_actions_ref.current!.copy_selection());
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    const entries = (write.mock.calls as unknown as [{ items: Record<string, Blob> }[]][])[0][0][0].items;
    const read = (blob: Blob) => new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blob);
    });
    for (const [type, blob] of Object.entries(entries)) view.clipboard.set(type, await read(blob));
    expect(view.clipboard.get('text/plain')).toBe('10\t');
    await (await view.start_paste(1, true, 0))();
    expect(view.store.get('1:1')?.value).toBe('');
});
