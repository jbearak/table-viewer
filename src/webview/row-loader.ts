import { AnchorRequests, MergeAnchorCache, type MergeAnchor } from './merge-anchor-cache';
import type { RenderedCell } from '../data-source/interface';
import type { HostMessage, WebviewMessage } from '../types';
import type { CompareRowStatus } from '../diff-compare/compare-source';
import { PAGE_SIZE, get_needed_page_starts } from './grid-model';
import { page_rows_for_row_bytes } from '../data-source/row-text-weight';
import { open_row_page, type LoadedRow, type PackedRow } from '../row-page-codec';
import { row_with_cells } from './loaded-row';

type PostFn = (msg: WebviewMessage) => void;
type RowDataMsg = Extract<HostMessage, { type: 'rowData' }>;
type CompareDiffMsg = Extract<HostMessage, { type: 'compareDiff' }>;
type RowPageSizeMsg = Extract<HostMessage, { type: 'rowPageSize' }>;

/**
 * What a load waiter does when the host shrinks the sheet's pages
 * ({@link RowLoader.on_row_page_size}): `keep` goes on loading its rows at
 * the new size; `abandon` resolves false, for a bulk load whose range was
 * sized by the old page size and must be planned again.
 */
export type OnRepage = 'keep' | 'abandon';

/** A resident row and the canonical source row it shows. */
export interface LoadedRowSample {
    readonly cells: LoadedRow;
    readonly source_row: number | undefined;
}

interface CompareCellBase {
    readonly raw: string;
    readonly formatted: string;
}

/** One display row's git-compare diff: its band, and the original-side raw and
 * formatted text of changed cells keyed by canonical source column. */
export interface CompareRowDiff {
    readonly status?: Exclude<CompareRowStatus, 'same'>;
    readonly bases?: ReadonlyMap<number, CompareCellBase>;
}

interface CachedPage {
    readonly rows: readonly PackedRow[];
    /** The rows with the cells a Save wrote, by offset, shown in place of the
     *  page's own while saved cells are presented. */
    saved_rows?: Map<number, LoadedRow>;
    readonly source_rows: number[];
    /** The requestRows id this page answered — the compareDiff sidecar echoes
     *  it, which is what pairs the diff to exactly this delivery. */
    readonly request_id: string;
    /** Git-compare sidecar for this page's rows, by offset. Ingested after the
     *  page (the host posts compareDiff right behind rowData), and living on
     *  the page so eviction, clear, and replacement can never strand it. */
    compare_rows?: (CompareRowDiff | undefined)[];
    /** The page's one row is a blank stand-in for a row too heavy to post. */
    readonly withheld?: true;
}

/**
 * A saved cell to show in place of a resident one, built from the cell it
 * replaces so that cell's own format and style carry over.
 */
export type SavedCellPatch = (original: RenderedCell | null) => RenderedCell | null;
/** Saved cells by canonical source row, then source column. */
export type SavedCellPatches = ReadonlyMap<number, ReadonlyMap<number, SavedCellPatch>>;

let next_loader_id = 0;
const MAX_CELLS_PER_PAGE = 64 * 1024;
const DEFAULT_MAX_CACHED_CELLS = 1_000_000;
const DEFAULT_MAX_CACHED_SOURCE_BYTES = 64 * 1024 * 1024;
/** Keep bulk operations from synchronously flooding the extension host. */
export const MAX_PENDING_PAGE_REQUESTS = 16;

/** A page's row as every reader sees it: with the saved cells, while they are presented. */
function shown_row(page: CachedPage, offset: number): LoadedRow | undefined {
    return page.saved_rows?.get(offset) ?? page.rows[offset];
}

function sanitize_row_bytes(row_bytes: number): number {
    return Number.isFinite(row_bytes) ? Math.max(0, Math.floor(row_bytes)) : 0;
}

/** Rows per page for a sheet this wide whose rows weigh `row_bytes`. */
function page_size_for(column_count: number, row_bytes: number): number {
    return Math.min(
        PAGE_SIZE,
        Math.max(1, Math.floor(MAX_CELLS_PER_PAGE / column_count)),
        row_bytes > 0 ? page_rows_for_row_bytes(row_bytes) : PAGE_SIZE,
    );
}

/**
 * Demand-paged row store for the Glide grid. Pure (no React, no vscode import):
 * `post` and `on_change` are injected, so the whole fetch/cache/generation/LRU
 * logic is unit-testable with plain spies. The `use_row_loader` hook
 * (use-row-loader.ts) wires it to the host bridge and a forced re-render.
 *
 * - Pages are PAGE_SIZE-aligned windows keyed by their start row.
 * - `generation` guards against `rowData` belonging to a superseded document
 *   version (bumped by the host on every reload); stale or wrong-sheet windows
 *   are dropped.
 * - An LRU cap bounds memory; pages intersecting the current viewport are never
 *   evicted so the visible region always has a chance to stay resident. Explicit
 *   {@link pin_rows} holds add to that protection for a range whose identity
 *   something outside the viewport depends on (an open cell editor).
 */
export class RowLoader {
    private readonly pages = new Map<number, CachedPage>();
    /**
     * Reverse index: canonical source row → the resident page (and offset within
     * it) that currently claims it. Durable CSV edit keys are source-keyed, so
     * conflict detection has to read a cell by *source* row without knowing which
     * display row it landed on; scanning resident pages per read would be
     * O(resident rows) on a hot path.
     *
     * Maintained incrementally (on_row_data / evict / clear) rather than derived
     * lazily: a lazily-built map would be discarded and rebuilt on every page
     * landing during a scroll — O(resident rows) per page instead of O(PAGE_SIZE).
     *
     * Bound: this tracks resident *rows*, not a fixed page cap. Steady state is
     * `max_pages` x PAGE_SIZE (50 x 100 = 5,000 rows). Bulk-copy waiters may
     * temporarily exceed that cap because their pages are eviction-protected;
     * the caller invokes {@link trim} immediately after serialization.
     *
     * Deliberately total rather than injective, so no assertion here. Nothing we
     * ship produces a non-injective projection — `transform_indices` is a
     * permutation and Excel header promotion only drops rows — but `sourceRows` is
     * host-supplied and only shape-validated on ingest, so a host bug must not
     * crash the webview. The rule is therefore **last ingest wins**: the most
     * recent page to claim a source row owns it, and a page being replaced or
     * evicted retracts only entries that still point at itself
     * (see {@link unindex_page}).
     */
    private readonly source_to_page = new Map<number, { start: number; offset: number }>();
    private readonly anchors = new MergeAnchorCache();
    private readonly pending = new Map<number, string>();
    private readonly loader_id = ++next_loader_id;
    private _generation = 1;
    private sheet_index = 0;
    private row_count = 0;
    private req_seq = 0;
    /**
     * The inclusive source-display ranges the grid shows: usually one, more
     * when moved rows put far-apart source rows on screen together.
     */
    private viewport: readonly { readonly start: number; readonly end: number }[] = [{ start: 0, end: 0 }];
    private viewport_set = false;
    /** The rows the view paints that are here, which keep the cells they build. */
    private rows_in_view: ReadonlySet<PackedRow> = new Set();
    private enabled = true;
    private page_size = PAGE_SIZE;
    private column_count = 1;
    /** The sheet's own `estimatedRowBytes` (see {@link configure}). */
    private meta_row_bytes = 0;
    /** The heavier row weight the host measured (see {@link on_row_page_size}). */
    private raised_row_bytes = 0;
    private _repage_count = 0;
    private configured = false;
    /**
     * The generation an `unavailable` reply came for: its source's file
     * changed on disk, and nothing more is asked of it (every answer would be
     * the same) until the reload brings a new generation.
     */
    private unavailable_generation: number | undefined;
    /** Pages landed that `on_change` has not been told of (see {@link announce}). */
    private change_deferred = false;
    // Outstanding bulk-copy loads: each holds its own range's pages resident
    // until that range is fully cached and the promise settles.
    private load_waiters: Array<{
        start: number;
        end: number;
        on_repage: OnRepage;
        resolve: (loaded: boolean) => void;
    }> = [];
    /**
     * Explicit eviction holds, keyed by an opaque token the caller releases (see
     * {@link pin_rows}). Separate from `load_waiters` because a pin has no
     * promise to settle it: its lifetime is a UI state (an open cell editor), so
     * only the caller knows when it ends.
     */
    private readonly pins = new Map<symbol, { start: number; end: number }>();
    /**
     * The cells a Save just wrote, shown in place of the pre-Save rows this
     * generation still holds until the reloaded file replaces them (see
     * {@link present_saved_cells}). Undefined when nothing is shown.
     */
    private saved_cells: SavedCellPatches | undefined;

    constructor(
        private readonly post: PostFn,
        private readonly on_change: () => void,
        private readonly max_pages = 50,
        private readonly max_cached_cells = DEFAULT_MAX_CACHED_CELLS,
        private readonly max_cached_source_bytes = DEFAULT_MAX_CACHED_SOURCE_BYTES,
        private readonly anchor_requests = new AnchorRequests(),
    ) {}

    get generation(): number {
        return this._generation;
    }

    /** Rows per page after the width and byte caps `configure` applies. */
    get effective_page_size(): number {
        return this.page_size;
    }

    /** The row weight pages, the cache and copies are sized by: the sheet's
     *  estimate, or the heavier one the host measured. 0 when unknown. */
    get row_bytes(): number {
        return Math.max(this.meta_row_bytes, this.raised_row_bytes);
    }

    /** Bumps each time the host shrinks the pages (see {@link on_row_page_size}),
     *  so a bulk load that came back false can tell it apart from a reload. */
    get repage_count(): number {
        return this._repage_count;
    }

    /**
     * The display rows the loader holds, as ascending inclusive ranges: one
     * per resident page, so a few dozen at most.
     */
    resident_row_ranges(): { start: number; end: number }[] {
        const ranges: { start: number; end: number }[] = [];
        for (const [start, page] of this.pages) {
            if (page.rows.length > 0) ranges.push({ start, end: start + page.rows.length - 1 });
        }
        return ranges.sort((left, right) => left.start - right.start);
    }

    /** For tests: number of resident pages. */
    get page_count(): number {
        return this.pages.size;
    }

    /**
     * Point the loader at a sheet + generation. Clears the cache whenever either
     * changes so stale rows never bleed across a sheet switch or a reload.
     * Idempotent: safe to call on every render.
     *
     * When a sheet switch or reload (generation bump) clears the cache, the
     * currently-visible pages are immediately re-requested at the new
     * generation. Without this, a snapshot refresh that keeps the grid mounted
     * would leave the visible region blank until the user happens to scroll
     * (Glide only re-fetches via `onVisibleRegionChanged`, which does not fire
     * when the region is unchanged). The first `configure` of a session has no
     * established viewport yet, so nothing is re-requested — the grid's mount
     * effect drives the initial load.
     *
     * Needs no separate `source_to_page` handling: the only path here that drops
     * pages is `clear()`, which empties the source index too.
     */
    configure(
        sheet_index: number,
        row_count: number,
        generation: number,
        enabled = true,
        column_count = 1,
        estimated_row_bytes = 0,
    ): void {
        const next_column_count = Math.max(1, Math.floor(column_count));
        const next_meta_row_bytes = sanitize_row_bytes(estimated_row_bytes);
        // A host-measured raise belongs to this sheet and generation; a
        // re-render passing the same estimate keeps it.
        const same_rows = this.configured && sheet_index === this.sheet_index && generation === this._generation;
        this.configured = true;
        const next_raised_row_bytes = same_rows ? this.raised_row_bytes : 0;
        const next_page_size = page_size_for(
            next_column_count,
            Math.max(next_meta_row_bytes, next_raised_row_bytes),
        );
        const source_changed =
            !same_rows
            || next_page_size !== this.page_size
            || next_meta_row_bytes !== this.meta_row_bytes;
        const resized = this.row_count !== row_count;
        this.sheet_index = sheet_index;
        this.row_count = row_count;
        this._generation = generation;
        this.enabled = enabled;
        this.column_count = next_column_count;
        this.meta_row_bytes = next_meta_row_bytes;
        this.raised_row_bytes = next_raised_row_bytes;
        this.page_size = next_page_size;
        if (source_changed) {
            // The rows are the same when the rest of a workbook follows its
            // first ones, and needs smaller pages: as after a `rowPageSize`.
            if (same_rows) this.repage();
            else this.clear();
        } else if (resized) {
            this.anchors.reset(this.page_size, this.row_count);
        }
        if ((source_changed || resized) && this.viewport_set && enabled) {
            this.pump_requests();
        }
    }

    /** Request any not-yet-resident pages covering the inclusive visible range. */
    ensure_rows(start_row: number, end_row: number): void {
        this.ensure_row_intervals([{ start: start_row, end: end_row }]);
    }

    /**
     * Like {@link ensure_rows} for a visible range whose source-display rows
     * form several intervals: only their pages are requested and protected,
     * not the rows between them.
     */
    ensure_row_intervals(
        intervals: readonly { readonly start: number; readonly end: number }[],
        anchors: readonly MergeAnchor[] = [],
    ): void {
        this.anchors.set_view(anchors, this.page_size, this.row_count);
        this.viewport = intervals.map(({ start, end }) => ({ start, end }));
        this.viewport_set = true;
        this.keep_cells_in_view();
        // The new view may show pages that landed unannounced.
        if (this.change_deferred) this.notify();
        if (!this.enabled || this.row_count <= 0) return;
        this.pump_requests();
    }

    subscribe_anchor_requests(): () => void {
        return this.anchor_requests.subscribe(id => {
            // A failed row post still completes. Retire its pending claim so
            // a normal waiter can fetch it, without looping on the same view.
            for (const [start, pending] of this.pending) {
                if (pending !== id) continue;
                this.pending.delete(start);
                this.anchors.abandon(start);
                break;
            }
            this.pump_requests();
        });
    }

    get_merge_anchor(row: number, column: number) {
        const sample = this.anchors.get(row, column, this.page_size);
        if (!sample) return undefined;
        const patch = this.saved_cells?.get(sample.source_row)?.get(column);
        return patch ? { ...sample, cell: patch(sample.cell) } : sample;
    }

    /** Whether every page covering the inclusive range is already resident. */
    private range_resident(start_row: number, end_row: number): boolean {
        if (this.row_count <= 0) return true;
        for (const start of get_needed_page_starts(start_row, end_row, this.page_size)) {
            if (start >= this.row_count) continue;
            if (!this.pages.has(start)) return false;
        }
        return true;
    }

    /**
     * Send requests for missing pages in a range until the global in-flight cap
     * is full. Returns early at the cap; each accepted reply pumps the next page.
     */
    private request_missing_pages(start_row: number, end_row: number): void {
        for (const start of get_needed_page_starts(start_row, end_row, this.page_size)) {
            if (start >= this.row_count) continue;
            if (this.pages.has(start)) {
                this.touch(start);
                continue;
            }
            if (this.pending.has(start)) continue;
            if (this.pending.size >= MAX_PENDING_PAGE_REQUESTS) return;
            this.request_page(start, false);
        }
    }

    private request_page(start: number, anchor: boolean): boolean {
        const request_id = `${this.loader_id}:${this.sheet_index}:${start}:${++this.req_seq}`;
        if (anchor && !this.anchor_requests.reserve(request_id)) return false;
        this.pending.set(start, request_id);
        this.post({
            type: 'requestRows',
            sheetIndex: this.sheet_index,
            startRow: start,
            count: this.page_size,
            requestId: request_id,
            generation: this._generation,
            ...(anchor ? { mergeAnchor: true as const } : {}),
        });
        return true;
    }

    /** Fill available request slots, prioritizing the visible range over copies. */
    private pump_requests(): void {
        if (!this.enabled || this.row_count <= 0) return;
        if (this.unavailable_generation === this._generation) return;
        if (this.viewport_set) {
            for (const interval of this.viewport) this.request_missing_pages(interval.start, interval.end);
        }
        for (const waiter of this.load_waiters) {
            if (this.pending.size >= MAX_PENDING_PAGE_REQUESTS) return;
            this.request_missing_pages(waiter.start, waiter.end);
        }
        // Only post extra pages once the protected view is complete. Do not
        // mark demand pending while another sheet still owns the two slots.
        for (const start of this.anchors.missing_pages()) {
            if (this.pending.size >= MAX_PENDING_PAGE_REQUESTS) return;
            if (start >= this.row_count || this.pages.has(start) || this.pending.has(start)) continue;
            if (this.viewport.some(v => !this.range_resident(v.start, v.end))) return;
            if (!this.request_page(start, true)) return;
        }
    }

    /**
     * Request every page covering the inclusive range and resolve once they are
     * all resident. Unlike {@link ensure_rows} this does not move the display
     * viewport — it is for whole-selection copies that must serialize rows the
     * user never scrolled into view (e.g. "Copy sheet" on a freshly switched-to
     * sheet, whose pages are still in flight).
     *
     * The range's pages are protected from LRU eviction until this promise
     * settles (see {@link evict}), so a bulk copy can hold more than `max_pages`
     * pages resident at once. Resolves `true` once the whole range is resident.
     * Resolves `false` if a sheet switch or reload clears the cache mid-load, so
     * the caller can abandon the copy rather than serialize a now-empty cache
     * into the clipboard.
     */
    ensure_rows_loaded(
        start_row: number,
        end_row: number,
        on_repage: OnRepage = 'keep',
    ): Promise<boolean> {
        if (!this.enabled || this.row_count <= 0) {
            return Promise.resolve(this.range_resident(start_row, end_row));
        }
        // The host answered this generation unavailable: its file changed, so
        // rows already resident are outdated too. They still paint until the
        // reload lands, but an operation that reads them stops.
        if (this.unavailable_generation === this._generation) return Promise.resolve(false);
        const start = Math.max(0, start_row);
        const end = Math.min(end_row, this.row_count - 1);
        if (this.range_resident(start, end)) {
            this.request_missing_pages(start, end); // touch for LRU recency
            return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
            // Register the waiter before requesting, so its range is protected
            // from eviction the moment any of its pages start arriving.
            this.load_waiters.push({ start, end, on_repage, resolve });
            this.pump_requests();
        });
    }

    /** Drop completed bulk-load pages back to the normal LRU/cell cap. */
    trim(): void {
        this.evict();
    }

    /**
     * Hold every page covering the inclusive range resident until the returned
     * token is passed to {@link unpin_rows}. Unlike {@link ensure_rows_loaded}
     * this requests nothing and promises nothing about *becoming* resident — it
     * only refuses to let {@link evict} drop what is already there.
     *
     * Why this exists: the protect set was the current viewport plus in-flight
     * bulk copies, and neither covers the row under an *open cell editor*. Glide's
     * overlay does not close on scroll, so a user can type into display row 12,
     * scroll thousands of rows away (evicting row 12's page and retracting its
     * source-row claims), and then press Enter. The commit needs that row's
     * canonical identity and its persisted text — pinning is what keeps both
     * readable. GridShell captures the identity too, so a pin that could not be
     * taken (page already gone) still does not lose the typed text.
     *
     * A pin is a leak if it is never released, so the token is deliberately
     * opaque and single-purpose: one open editor, one token, released on close,
     * on unmount, and by {@link clear} (a sheet switch or reload throws the pages
     * away regardless, so holding their pins would protect nothing and outlive
     * the editor). Releasing an unknown or already-released token is a no-op, so
     * a double release cannot strand another editor's pin.
     */
    pin_rows(start_row: number, end_row: number): symbol {
        const token = Symbol('row-pin');
        this.pins.set(token, { start: start_row, end: end_row });
        return token;
    }

    /** Release a {@link pin_rows} hold. Unknown/stale tokens are ignored. */
    unpin_rows(token: symbol): void {
        this.pins.delete(token);
    }

    /** For tests: number of outstanding {@link pin_rows} holds. */
    get pin_count(): number {
        return this.pins.size;
    }

    /**
     * Whether the host answered this generation `unavailable` (its file changed
     * on disk and is being loaded again): a bulk load that ended `false` ended
     * for that, not for a sheet switch or a repage.
     */
    get source_unavailable(): boolean {
        return this.unavailable_generation === this._generation;
    }

    /** Ingest a host `rowData` reply. Returns false (and ignores) when stale or malformed. */
    on_row_data(msg: RowDataMsg): boolean {
        if (msg.generation !== this._generation) return false;
        if (msg.sheetIndex !== this.sheet_index) return false;
        const start = msg.startRow;
        if (this.pending.get(start) !== msg.requestId) return false;
        if (msg.unavailable === true) {
            this.pending.delete(start);
            if (this.anchor_requests.has(msg.requestId)) this.anchors.abandon(start);
            this.unavailable_generation = this._generation;
            // Bulk loads (Copy, Auto-fit) end unsuccessfully rather than
            // finish over pages that hold none of their rows.
            const waiters = this.load_waiters;
            this.load_waiters = [];
            for (const waiter of waiters) waiter.resolve(false);
            this.notify();
            return true;
        }
        const rows = open_row_page(msg.rows);
        if (rows === undefined || !Array.isArray(msg.sourceRows)) return false;
        if (rows.length !== msg.sourceRows.length) return false;
        for (let i = 0; i < rows.length; i++) {
            const source_row = msg.sourceRows[i];
            if (!Number.isSafeInteger(source_row) || source_row < 0) return false;
        }

        // Every validation early-return above runs before any indexing below, so a
        // rejected (stale / malformed) page can never pollute the source index.
        const page: CachedPage = {
            rows,
            source_rows: msg.sourceRows,
            request_id: msg.requestId,
            ...(msg.withheld === true ? { withheld: true as const } : {}),
        };
        this.pending.delete(start);
        // An overflow request can become a normal load while in flight.
        // Otherwise take just the wanted cells without disturbing the LRU.
        if (this.anchor_requests.has(msg.requestId) && !this.protected_pages().has(start)) {
            this.capture_anchors(start, page);
            if (this.anchors.needs(start)) this.notify();
            this.pump_requests();
            return true;
        }
        if (this.saved_cells !== undefined) this.patch_page(page, this.saved_cells);
        // Retract-before-insert. A page replaced in place must give up the claims
        // its replacement no longer covers (a shorter or renamed redelivery),
        // otherwise the stale entries outlive the rows they named.
        //
        // Defensive, exactly like the `pages.delete(start)` below it: replacing a
        // *resident* page is unreachable today, because a request is only posted
        // when the page is absent (`request_missing_pages`) and its pending id is
        // consumed by the first reply, so no second reply for a now-resident page
        // can pass the guard above. Kept because the alternative to one Map read
        // is a silent leak the moment that residency/pending invariant changes.
        // The reachable path — evict, re-request, redeliver with different
        // identities — is retracted by `evict` and covered in the tests.
        const previous = this.pages.get(start);
        if (previous !== undefined) this.unindex_page(start, previous);
        this.pages.delete(start); // re-insert to mark most-recently-used
        this.pages.set(start, page);
        this.index_page(start, page);
        this.keep_cells_in_view();
        // Index before evicting so `evict` (which retracts what it drops) sees a
        // map consistent with `pages`.
        this.evict();
        this.announce(start, this.settle_load_waiters());
        this.pump_requests();
        return true;
    }

    /**
     * Tell the grid that page `start` changed, now or with a later page.
     *
     * Every `on_change` re-renders the grid and repaints its whole viewport. A
     * bulk load (Auto-fit Rows, Copy) lands hundreds of pages the grid
     * is not showing, so those wait for the page that completes a load, and
     * are announced together. A page in view, or one no load asked for, is
     * announced at once.
     */
    private announce(start: number, completes_load: boolean): void {
        const deferred = !completes_load
            && this.load_waiters.length > 0
            && !this.anchors.needs(start)
            && !this.viewport.some((interval) =>
                start <= interval.end && start + this.page_size > interval.start);
        if (deferred) this.change_deferred = true;
        else this.notify();
    }

    /** Call `on_change`, which shows every page landed so far. */
    private notify(): void {
        this.change_deferred = false;
        this.on_change();
    }

    /**
     * Ingest a host `rowPageSize`: this sheet's rows weigh at least
     * `estimatedRowBytes` (a Parquet or .dta sheet, whose estimate came from
     * the file). Only a raise for this sheet and generation counts. When it
     * makes pages smaller, the resident pages and every request in flight
     * were sized by the old page and are dropped (late replies then fail the
     * request-id check), `abandon` load waiters resolve false, and the
     * viewport and `keep` waiters are asked for again at the new size. Pins,
     * saved cells and the viewport are kept. Returns whether it was applied.
     */
    on_row_page_size(msg: RowPageSizeMsg): boolean {
        if (msg.generation !== this._generation) return false;
        if (msg.sheetIndex !== this.sheet_index) return false;
        const row_bytes = sanitize_row_bytes(msg.estimatedRowBytes);
        if (row_bytes <= this.row_bytes) return false;
        this.raised_row_bytes = row_bytes;
        const page_size = page_size_for(this.column_count, this.row_bytes);
        if (page_size < this.page_size) {
            this.page_size = page_size;
            this.repage();
        } else {
            // Same pages; the cache and copy limits read the new weight.
            this.evict();
        }
        this.notify();
        this.pump_requests();
        return true;
    }

    private repage(): void {
        this.anchors.reset(this.page_size, this.row_count);
        this.pages.clear();
        this.rows_in_view = new Set();
        this.source_to_page.clear();
        this.pending.clear();
        this._repage_count += 1;
        const abandoned = this.load_waiters.filter((waiter) => waiter.on_repage === 'abandon');
        this.load_waiters = this.load_waiters.filter((waiter) => waiter.on_repage === 'keep');
        for (const waiter of abandoned) waiter.resolve(false);
    }

    /**
     * Ingest the git-compare sidecar the host posts right behind a `rowData`
     * window. It attaches to the resident page whose `requestId` it echoes, so
     * it can never describe rows other than the ones that delivery carried —
     * and it shares that page's whole lifecycle (LRU, clear, replacement) for
     * free. An evicted page can still have a visible merge anchor.
     */
    on_compare_diff(msg: CompareDiffMsg): boolean {
        if (msg.generation !== this._generation) return false;
        if (msg.sheetIndex !== this.sheet_index) return false;
        const page = this.pages.get(msg.startRow);
        if (page ? page.request_id !== msg.requestId
            : !this.anchors.accepts_compare(msg.startRow, msg.requestId)) return false;
        const length = page?.rows.length ?? this.page_size;
        if (!Array.isArray(msg.rowStatus) || !Array.isArray(msg.changedCells)) return false;
        const records: (
            { status?: CompareRowDiff['status']; bases?: Map<number, CompareCellBase> } | undefined
        )[] =
            new Array<undefined>(length);
        for (let offset = 0; offset < msg.rowStatus.length && offset < length; offset++) {
            const status = msg.rowStatus[offset];
            // 'same' carries no band, so it is retained as absent rather than
            // stored. Anything else is dropped: an unknown status from a newer
            // host must not paint an arbitrary band.
            if (status === 'added' || status === 'deleted' || status === 'moved') {
                records[offset] = { status };
            }
        }
        for (const cell of msg.changedCells) {
            const offset = cell.row - msg.startRow;
            if (!Number.isSafeInteger(offset) || offset < 0 || offset >= length) continue;
            if (!Number.isSafeInteger(cell.col) || cell.col < 0) continue;
            if (typeof cell.base !== 'string') continue;
            const formatted = typeof cell.formattedBase === 'string'
                ? cell.formattedBase
                : cell.base;
            const record = records[offset] ?? (records[offset] = {});
            (record.bases ?? (record.bases = new Map())).set(cell.col, {
                raw: cell.base,
                formatted,
            });
        }
        if (page) page.compare_rows = records;
        else this.anchors.compare(msg.startRow, msg.requestId, records);
        this.announce(msg.startRow, false);
        return true;
    }

    /** Git-compare band ('added'/'deleted') for a display row, when resident. */
    get_compare_status(row: number): CompareRowDiff['status'] | undefined {
        return this.compare_row(row)?.status;
    }

    /** Original-side text of a changed cell in git compare mode, when resident. */
    get_compare_base(
        row: number,
        col: number,
        show_formatting = false,
    ): string | undefined {
        const base = this.compare_row(row)?.bases?.get(col);
        return show_formatting ? base?.formatted : base?.raw;
    }

    private compare_row(row: number): CompareRowDiff | undefined {
        const location = this.locate(row);
        return location?.page.compare_rows?.[location.offset];
    }

    /**
     * Resolve any bulk-copy waiters whose range is now fully resident. Runs after
     * `evict()` — which still sees the waiter, so the just-loaded pages are kept.
     * Once serialization finishes, the caller explicitly invokes {@link trim}.
     * Answers whether any load completed.
     */
    private settle_load_waiters(): boolean {
        const outstanding = this.load_waiters.length;
        if (outstanding === 0) return false;
        this.load_waiters = this.load_waiters.filter((waiter) => {
            if (!this.range_resident(waiter.start, waiter.end)) return true;
            waiter.resolve(true);
            return false;
        });
        return this.load_waiters.length < outstanding;
    }

    /**
     * Up to `max` resident rows drawn across all cached pages, for sampling
     * (column auto-fit measures loaded rows only — it never forces a fetch),
     * each with its canonical source row so an unsaved edit or recalculated
     * result there can be measured as painted. Rows past `row_count` in a
     * partial final page are excluded.
     */
    sample_loaded_rows(max: number): LoadedRowSample[] {
        const out: LoadedRowSample[] = [];
        for (const [start, page] of this.pages) {
            for (let i = 0; i < page.rows.length; i++) {
                if (out.length >= max) return out;
                const abs = start + i;
                if (this.row_count > 0 && abs >= this.row_count) break;
                out.push({ cells: shown_row(page, i)!, source_row: page.source_rows[i] });
            }
        }
        return out;
    }

    /** An absolute display row, or undefined while its page is loading. */
    get_row(row: number): LoadedRow | undefined {
        const location = this.locate(row);
        return location && shown_row(location.page, location.offset);
    }

    /**
     * Whether the host answered this row without its cells, withheld for its
     * weight. A workbook's one-row page comes back empty, so its page is
     * resident but stops short of the row; a Parquet or .dta sheet's comes
     * back as a blank stand-in marked `withheld`, which keeps the row's
     * source row. Either reads as empty, but its text is not known. A row
     * not yet loaded is not withheld.
     */
    is_row_withheld(row: number): boolean {
        if (row < 0 || row >= this.row_count) return false;
        const location = this.locate(row);
        return location !== undefined
            && (location.offset >= location.page.rows.length || location.page.withheld === true);
    }

    /** Canonical source-row identity for an absolute display row, when resident. */
    get_source_row(row: number): number | undefined {
        const location = this.locate(row);
        return location?.page.source_rows[location.offset];
    }

    /**
     * A cell's raw text addressed by **canonical source row**, mirroring
     * `get_cell_raw`'s contract exactly (see `GetCellRaw` in
     * edit-session-store.ts): a resident-but-blank cell yields `''`, and a source
     * row whose page is not resident — evicted, not yet fetched, or filtered out
     * of the current view — yields `undefined`. Conflict detection depends on that
     * distinction: `undefined` means "unknown", never "changed".
     */
    get_cell_raw_for_source(source_row: number, col: number): string | undefined {
        const cell = this.get_cell_for_source(source_row, col);
        if (cell === undefined) return undefined;
        return cell ? String(cell.raw ?? '') : '';
    }

    /**
     * The full loaded cell addressed by **canonical source row**, with the same
     * residency contract as {@link get_cell_raw_for_source}: `null` for a
     * resident-but-blank cell, `undefined` for a non-resident source row. The
     * markdown edit path reads this to build edit text and conflict bases from
     * the cell's effective rich content, not just its raw string.
     */
    get_cell_for_source(source_row: number, col: number): RenderedCell | null | undefined {
        const claim = this.source_to_page.get(source_row);
        if (claim === undefined) return undefined;
        const page = this.pages.get(claim.start);
        if (page === undefined) return undefined;
        const row = shown_row(page, claim.offset);
        if (row === undefined) return undefined;
        return row.cell(col) ?? null;
    }

    /** Whether a canonical source row is currently resident on some cached page. */
    has_source_row(source_row: number): boolean {
        return this.source_to_page.has(source_row);
    }

    /** Display position of a resident canonical source row. */
    get_display_row_for_source(source_row: number): number | undefined {
        const claim = this.source_to_page.get(source_row);
        if (claim === undefined || !this.pages.has(claim.start)) return undefined;
        return claim.start + claim.offset;
    }

    /**
     * Show the cells a Save wrote in place of the resident ones, on every page
     * of this generation, and on every page of it that arrives later, until
     * {@link restore_saved_cells} or a {@link clear} (a reload's adoption, a
     * sheet switch). Every reader sees them: the canvas, Copy, Find, the
     * tooltip, auto-fit, and the editor's initial value. A second call replaces
     * the first.
     */
    present_saved_cells(patches: SavedCellPatches): void {
        this.saved_cells = patches;
        for (const page of this.pages.values()) this.patch_page(page, patches);
        this.notify();
    }

    /** The saved cells shown, if any; see {@link present_saved_cells}. */
    get shown_saved_cells(): SavedCellPatches | undefined {
        return this.saved_cells;
    }

    /** Whether saved cells are shown. */
    get saved_cells_active(): boolean {
        return this.saved_cells !== undefined;
    }

    /**
     * Put back the cells the saved ones replaced, keeping every page resident,
     * and stop showing saved cells. Returns whether any were shown.
     */
    restore_saved_cells(): boolean {
        if (this.saved_cells === undefined) return false;
        for (const page of this.pages.values()) page.saved_rows = undefined;
        this.saved_cells = undefined;
        this.notify();
        return true;
    }

    private patch_page(page: CachedPage, patches: SavedCellPatches): void {
        page.saved_rows = undefined;
        for (let offset = 0; offset < page.source_rows.length; offset++) {
            const columns = patches.get(page.source_rows[offset]);
            if (columns === undefined) continue;
            const row = page.rows[offset];
            const cells = new Map<number, RenderedCell | null>();
            for (const [column, patch] of columns) cells.set(column, patch(row.cell(column) ?? null));
            page.saved_rows ??= new Map();
            page.saved_rows.set(offset, row_with_cells(row, cells));
        }
    }

    clear(): void {
        this.change_deferred = false;
        this.saved_cells = undefined;
        this.anchors.reset(this.page_size, this.row_count);
        this.pages.clear();
        this.rows_in_view = new Set();
        this.source_to_page.clear();
        this.pending.clear();
        // Drop every pin. The pages they protected are gone, so keeping them would
        // protect nothing while permanently shrinking the effective LRU cap if the
        // pin holder's release never arrives (a sheet switch can unmount the editor
        // without a close callback). The holder's own release is still safe —
        // unpin_rows ignores unknown tokens.
        this.pins.clear();
        // Abandon any in-flight bulk copy: the cache it was accumulating is gone,
        // so let the awaiting copy proceed with whatever is left (it will report
        // the usual clip warning) rather than hang forever.
        const waiters = this.load_waiters;
        this.load_waiters = [];
        for (const waiter of waiters) waiter.resolve(false);
    }

    /** Have the rows in view keep the cells they build, and the others let go of theirs. */
    private keep_cells_in_view(): void {
        const rows = new Set<PackedRow>();
        for (const { start, end } of this.viewport) {
            for (const page_start of get_needed_page_starts(start, end, this.page_size)) {
                for (const row of this.pages.get(page_start)?.rows.slice(
                    Math.max(0, start - page_start), Math.max(0, end + 1 - page_start),
                ) ?? []) rows.add(row);
            }
        }
        // While their pages are here, these are painted from them.
        for (const row of this.anchors.rows()) {
            const location = this.locate(row);
            const anchor = location?.page.rows[location.offset];
            if (anchor !== undefined) rows.add(anchor);
        }
        for (const row of this.rows_in_view) if (!rows.has(row)) row.keep_cells(false);
        for (const row of rows) row.keep_cells(true);
        this.rows_in_view = rows;
    }

    /** Claim every source row this page carries (last ingest wins). */
    private index_page(start: number, page: CachedPage): void {
        for (let offset = 0; offset < page.source_rows.length; offset++) {
            this.source_to_page.set(page.source_rows[offset], { start, offset });
        }
    }

    /**
     * Retract this page's claims. Only entries that still point at `start` are
     * removed: a later page may already have taken a duplicated source row over,
     * and dropping the newer claim would strand a resident row as unreadable.
     */
    private unindex_page(start: number, page: CachedPage): void {
        for (let offset = 0; offset < page.source_rows.length; offset++) {
            const claim = this.source_to_page.get(page.source_rows[offset]);
            if (claim?.start === start) this.source_to_page.delete(page.source_rows[offset]);
        }
    }

    private locate(row: number): { page: CachedPage; offset: number } | undefined {
        const start = Math.floor(row / this.page_size) * this.page_size;
        const page = this.pages.get(start);
        if (page === undefined) return undefined;
        return { page, offset: row - start };
    }

    private touch(start: number): void {
        const page = this.pages.get(start);
        if (page === undefined) return;
        this.pages.delete(start);
        this.pages.set(start, page);
    }

    private capture_anchors(start: number, page: CachedPage): void {
        if (!this.anchors.needs(start)) return;
        this.anchors.capture(start, page.request_id, page.withheld ? [] : page.source_rows,
            (offset, column) => page.rows[offset].cell(column) ?? null, page.compare_rows);
    }

    private protected_pages(): Set<number> {
        const protect = new Set(this.viewport.flatMap((interval) =>
            get_needed_page_starts(interval.start, interval.end, this.page_size)));
        // Each outstanding bulk copy load may hold far more than the cap
        // resident; never evict the pages any of them is still assembling.
        // Protecting per waiter (rather than one merged envelope) keeps the gap
        // between disjoint loads evictable and shrinks protection as each settles.
        for (const waiter of this.load_waiters) {
            for (const start of get_needed_page_starts(
                waiter.start, waiter.end, this.page_size,
            )) {
                protect.add(start);
            }
        }
        // Explicit holds (an open cell editor's row) — see pin_rows. Same shape as
        // the waiter loop above: per pin, so releasing one stops protecting only
        // its own range.
        for (const pin of this.pins.values()) {
            for (const start of get_needed_page_starts(
                pin.start, pin.end, this.page_size,
            )) {
                protect.add(start);
            }
        }
        return protect;
    }

    /**
     * The pages the cache keeps resident before it evicts, after its cell and
     * byte caps; outstanding bulk loads and pins may hold more for a while.
     */
    get max_resident_pages(): number {
        const page_cells = this.page_size * this.column_count;
        return Math.min(
            this.max_pages,
            Math.max(1, Math.floor(this.max_cached_cells / page_cells)),
            this.row_bytes > 0
                ? Math.max(1, Math.floor(
                    this.max_cached_source_bytes
                    / (this.page_size * this.row_bytes),
                ))
                : this.max_pages,
        );
    }

    private evict(): void {
        const effective_max_pages = this.max_resident_pages;
        if (this.pages.size <= effective_max_pages) return;
        const protect = this.protected_pages();
        while (this.pages.size > effective_max_pages) {
            let removed = false;
            for (const key of this.pages.keys()) {
                if (protect.has(key)) continue;
                const page = this.pages.get(key)!;
                this.capture_anchors(key, page);
                this.pages.delete(key);
                this.unindex_page(key, page);
                removed = true;
                break;
            }
            if (!removed) break; // everything left is protected by the viewport
        }
        this.keep_cells_in_view(); // of merge anchors, whose pages may have gone
    }
}
