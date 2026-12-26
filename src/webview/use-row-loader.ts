import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from 'react';
import type { RenderedCell } from '../data-source/interface';
import type { LoadedRow } from '../row-page-codec';
import type { HostMessage } from '../types';
import { AnchorRequests } from './merge-anchor-cache';
import { host_bridge } from './host-bridge';
import {
    RowLoader,
    type CompareRowDiff,
    type OnRepage,
    type LoadedRowSample,
    type SavedCellPatches,
} from './row-loader';

export { RowLoader };

// One receiver can mount many grids. A completion belongs to the posted
// request even if its sheet has since unmounted or changed generation.
const anchor_requests = new AnchorRequests();
window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
    if (event.data?.type === 'mergeAnchorComplete') anchor_requests.complete(event.data.requestId);
});

export interface UseRowLoader {
    ensure_rows(start_row: number, end_row: number): void;
    /** The visible range as several source-display intervals; see RowLoader. */
    ensure_row_intervals: RowLoader['ensure_row_intervals'];
    get_merge_anchor: RowLoader['get_merge_anchor'];
    /**
     * Load every page covering the range. Resolves `true` once all are resident,
     * or `false` if the cache is cleared mid-load (sheet switch/reload) so the
     * caller can abandon the operation. With `abandon`, also `false` when the
     * host shrinks the pages mid-load (`repage_count()` moves): a bulk load
     * planned by page size plans again.
     */
    ensure_rows_loaded(start_row: number, end_row: number, on_repage?: OnRepage): Promise<boolean>;
    /** Bumps each time the host shrinks this sheet's pages; see RowLoader. */
    repage_count(): number;
    /** Whether the host answered `unavailable`: the file changed and is loading again; see RowLoader. */
    rows_unavailable(): boolean;
    /** The row weight pages, the cache and copies are sized by; see RowLoader. */
    readonly row_bytes: number;
    /** {@link row_bytes} as it is now, for code running after an await. */
    get_row_bytes(): number;
    /** Return completed bulk-load pages to the normal cache cap. */
    trim_rows(): void;
    /**
     * Hold the pages covering the inclusive range resident until the returned
     * token is released. For a row whose identity something outside the viewport
     * depends on — an open cell editor — since the viewport-based protection in
     * `evict` cannot see it.
     */
    pin_rows(start_row: number, end_row: number): symbol;
    /** Release a {@link pin_rows} hold. Unknown/stale tokens are ignored. */
    unpin_rows(token: symbol): void;
    get_row(row: number): LoadedRow | undefined;
    /** Canonical source-row identity for a resident display row. */
    get_source_row(row: number): number | undefined;
    /**
     * A cell's persisted raw text addressed by canonical source row. `''` for a
     * resident-but-blank cell, `undefined` when the source row is not resident —
     * the contract source-keyed conflict detection reads through (see
     * `GetCellRaw` in edit-session-store.ts).
     */
    get_cell_raw_for_source(source_row: number, col: number): string | undefined;
    /** The full loaded cell by canonical source row — same residency contract;
     *  `null` = resident but blank. The markdown edit path builds edit text and
     *  bases from the cell's effective rich content through this. */
    get_cell_for_source(source_row: number, col: number): RenderedCell | null | undefined;
    /** Whether a canonical source row is currently resident on some cached page. */
    has_source_row(source_row: number): boolean;
    /** Display position of a resident canonical source row. */
    get_display_row_for_source(source_row: number): number | undefined;
    /** Git-compare band for a display row, when resident. Derived from
     *  `CompareRowDiff` rather than restated, so a new status cannot drift. */
    get_compare_status(row: number): CompareRowDiff['status'] | undefined;
    /** Original-side text of a changed cell in git compare mode, when resident. */
    get_compare_base(row: number, col: number, show_formatting?: boolean): string | undefined;
    /** Up to `max` resident rows, with their source rows, for sampling (column auto-fit). */
    sample_loaded_rows(max: number): LoadedRowSample[];
    /** Rows per loader page after its width and byte caps. */
    get_page_size(): number;
    /** Pages the cache keeps resident before it evicts (RowLoader.max_resident_pages). */
    get_max_resident_pages(): number;
    /** A row the host answered without its cells (RowLoader.is_row_withheld). */
    is_row_withheld(row: number): boolean;
    /** The display rows the loader holds, as ascending inclusive ranges. */
    resident_row_ranges(): { start: number; end: number }[];
    /**
     * Show the cells a Save wrote until the reloaded file replaces them; see
     * RowLoader.present_saved_cells.
     */
    present_saved_cells(patches: SavedCellPatches): void;
    /** Put back the cells the saved ones replaced; true if any were shown. */
    restore_saved_cells(): boolean;
    /** Whether saved cells are shown. */
    saved_cells_active(): boolean;
    /** The saved cells shown, if any, for cells read past the loader. */
    shown_saved_cells(): SavedCellPatches | undefined;
    /** The generation the loader holds rows for. */
    loaded_generation(): number;
    /** Bumps on every ingested page so consumers can re-key Glide redraws. */
    readonly version: number;
}

/**
 * React binding for {@link RowLoader}. Threads `sheet_index`/`generation` in,
 * subscribes to host `rowData` messages, and forces a re-render (which the grid
 * shell uses to repaint freshly-loaded cells). On a sheet switch or reload the
 * cache is cleared and the loader immediately re-requests the currently-visible
 * region at the new generation (see {@link RowLoader.configure}), so a remount-
 * generation refresh never leaves the visible rows blank until the next scroll.
 */
export function use_row_loader(
    sheet_index: number,
    row_count: number,
    generation: number,
    enabled = true,
    column_count = 1,
    estimated_row_bytes = 0,
): UseRowLoader {
    const [version, bump] = useReducer((n: number) => n + 1, 0);
    const ref = useRef<RowLoader | null>(null);
    if (ref.current === null) {
        ref.current = new RowLoader((m) => host_bridge.postMessage(m), bump,
            undefined, undefined, undefined, anchor_requests);
    }
    const loader = ref.current;
    useLayoutEffect(() => loader.subscribe_anchor_requests(), [loader]);

    // A layout effect, ahead of the caller's: a grid that mounts with a request
    // waiting for it (a Go to cell on another sheet) asks for rows in its own
    // layout effect, and an unconfigured loader has no rows to load, so it
    // would report the row loaded without asking the host for it.
    useLayoutEffect(() => {
        loader.configure(
            sheet_index,
            row_count,
            generation,
            enabled,
            column_count,
            estimated_row_bytes,
        );
    }, [
        loader,
        sheet_index,
        row_count,
        generation,
        enabled,
        column_count,
        estimated_row_bytes,
    ]);

    // Listening from the same phase that configures, so rows asked for in a
    // layout effect can't arrive before anything listens for them.
    useLayoutEffect(() => {
        const handler = (e: MessageEvent) => {
            const data: unknown = e.data;
            if (data === null || typeof data !== 'object') return;
            const msg = data as HostMessage;
            if (msg.type === 'rowData') loader.on_row_data(msg);
            else if (msg.type === 'rowPageSize') loader.on_row_page_size(msg);
            else if (msg.type === 'compareDiff') loader.on_compare_diff(msg);
        };
        window.addEventListener('message', handler);
        return () => window.removeEventListener('message', handler);
    }, [loader]);

    // On unmount the message listener is gone, so no further rowData can settle a
    // bulk copy load. Clear the loader so any outstanding ensure_rows_loaded
    // promise resolves (false) instead of dangling — GridShell is keyed by sheet
    // and generation, so a switch/reload unmounts rather than reconfigures.
    useEffect(() => () => loader.clear(), [loader]);

    const ensure_rows = useCallback((s: number, en: number) => loader.ensure_rows(s, en), [loader]);
    const get_merge_anchor = useCallback((row: number, column: number) =>
        loader.get_merge_anchor(row, column), [loader]);
    const ensure_row_intervals = useCallback<RowLoader['ensure_row_intervals']>(
        (intervals, anchors) => loader.ensure_row_intervals(intervals, anchors),
        [loader],
    );
    const ensure_rows_loaded = useCallback(
        (s: number, en: number, on_repage?: OnRepage) => loader.ensure_rows_loaded(s, en, on_repage),
        [loader],
    );
    const repage_count = useCallback(() => loader.repage_count, [loader]);
    const rows_unavailable = useCallback(() => loader.source_unavailable, [loader]);
    const get_row_bytes = useCallback(() => loader.row_bytes, [loader]);
    const trim_rows = useCallback(() => loader.trim(), [loader]);
    const pin_rows = useCallback(
        (s: number, en: number) => loader.pin_rows(s, en),
        [loader],
    );
    const unpin_rows = useCallback((token: symbol) => loader.unpin_rows(token), [loader]);
    const get_row = useCallback((r: number) => loader.get_row(r), [loader]);
    const get_source_row = useCallback((r: number) => loader.get_source_row(r), [loader]);
    const get_cell_raw_for_source = useCallback(
        (source_row: number, col: number) => loader.get_cell_raw_for_source(source_row, col),
        [loader],
    );
    const get_cell_for_source = useCallback(
        (source_row: number, col: number) => loader.get_cell_for_source(source_row, col),
        [loader],
    );
    const has_source_row = useCallback((source_row: number) => loader.has_source_row(source_row), [loader]);
    const get_display_row_for_source = useCallback(
        (source_row: number) => loader.get_display_row_for_source(source_row),
        [loader],
    );
    const get_compare_status = useCallback(
        (row: number) => loader.get_compare_status(row),
        [loader],
    );
    const get_compare_base = useCallback(
        (row: number, col: number, show_formatting = false) =>
            loader.get_compare_base(row, col, show_formatting),
        [loader],
    );
    const get_page_size = useCallback(() => loader.effective_page_size, [loader]);
    const get_max_resident_pages = useCallback(() => loader.max_resident_pages, [loader]);
    const is_row_withheld = useCallback((row: number) => loader.is_row_withheld(row), [loader]);
    const resident_row_ranges = useCallback(() => loader.resident_row_ranges(), [loader]);
    const sample_loaded_rows = useCallback((max: number) => loader.sample_loaded_rows(max), [loader]);
    const present_saved_cells = useCallback(
        (patches: SavedCellPatches) => loader.present_saved_cells(patches),
        [loader],
    );
    const restore_saved_cells = useCallback(() => loader.restore_saved_cells(), [loader]);
    const saved_cells_active = useCallback(() => loader.saved_cells_active, [loader]);
    const shown_saved_cells = useCallback(() => loader.shown_saved_cells, [loader]);
    const loaded_generation = useCallback(() => loader.generation, [loader]);

    return {
        ensure_rows,
        ensure_row_intervals,
        get_merge_anchor,
        ensure_rows_loaded,
        repage_count,
        rows_unavailable,
        get_row_bytes,
        // Read at render: every raise calls on_change, which re-renders.
        row_bytes: loader.row_bytes,
        trim_rows,
        pin_rows,
        unpin_rows,
        get_row,
        get_source_row,
        get_cell_raw_for_source,
        get_cell_for_source,
        has_source_row,
        get_display_row_for_source,
        get_compare_status,
        get_compare_base,
        sample_loaded_rows,
        present_saved_cells,
        restore_saved_cells,
        saved_cells_active,
        shown_saved_cells,
        loaded_generation,
        get_page_size,
        get_max_resident_pages,
        is_row_withheld,
        resident_row_ranges,
        version,
    };
}
