import { describe, expect, it, vi } from 'vitest';
import { pack_row_page } from '../row-page-codec';
import { row_cells } from './helpers/row-page';
import type { RenderedCell } from '../data-source/interface';
import { MAX_SOURCE_BYTES_PER_PAGE } from '../data-source/row-text-weight';
import type { HostMessage, WebviewMessage } from '../types';
import { RowLoader } from '../webview/row-loader';

type RequestRows = Extract<WebviewMessage, { type: 'requestRows' }>;
type RowData = Extract<HostMessage, { type: 'rowData' }>;

const cell = (s: string): RenderedCell => ({ raw: s, formatted: s, bold: false, italic: false });
/** The row weight whose pages hold `rows` rows. */
const weight_for = (rows: number) => Math.floor(MAX_SOURCE_BYTES_PER_PAGE / rows);

function harness(row_count = 1000, row_bytes = 1) {
    const requests: RequestRows[] = [];
    const on_change = vi.fn();
    const loader = new RowLoader((message) => requests.push(message as RequestRows), on_change);
    loader.configure(0, row_count, 1, true, 2, row_bytes);
    const reply = (request: RequestRows, rows = Math.min(request.count, row_count - request.startRow)): RowData => ({
        type: 'rowData',
        sheetIndex: 0,
        startRow: request.startRow,
        rows: pack_row_page(Array.from({ length: rows }, (_, i) => [cell(`r${request.startRow + i}`), cell('x')])),
        sourceRows: Array.from({ length: rows }, (_, i) => request.startRow + i),
        requestId: request.requestId,
        generation: 1,
    });
    const page_size = (request: RequestRows, rows: number) => loader.on_row_page_size({
        type: 'rowPageSize',
        sheetIndex: 0,
        estimatedRowBytes: weight_for(rows),
        requestId: request.requestId,
        generation: 1,
    });
    /** Answer every outstanding request in order, as the host would. */
    const serve = () => {
        while (requests.length > 0) loader.on_row_data(reply(requests.shift()!));
    };
    return { loader, requests, reply, page_size, serve, on_change };
}

describe('RowLoader pages shrunk by the host', () => {
    it('asks again at the smaller size and drops replies to the old requests', () => {
        const { loader, requests, reply, page_size, serve } = harness();
        loader.ensure_rows(0, 30);
        const first = requests.shift()!;
        expect(first.count).toBe(100);
        expect(page_size(first, 20)).toBe(true);
        expect(loader.effective_page_size).toBe(20);
        expect(loader.repage_count).toBe(1);
        // The old request's rows, had the host sent them, are not taken.
        expect(loader.on_row_data(reply(first))).toBe(false);
        expect(requests.map((request) => [request.startRow, request.count])).toEqual([[0, 20], [20, 20]]);
        serve();
        expect(loader.get_row(30)?.cell(0)?.raw).toBe('r30');
    });

    it('keeps the raise when the grid re-renders with the sheet\'s own estimate', () => {
        const { loader, requests, page_size, serve } = harness();
        loader.ensure_rows(0, 30);
        page_size(requests.shift()!, 20);
        serve();
        const pages = loader.page_count;
        loader.configure(0, 1000, 1, true, 2, 1);
        expect(loader.effective_page_size).toBe(20);
        expect(loader.row_bytes).toBe(weight_for(20));
        expect(loader.page_count).toBe(pages);
        expect(requests).toHaveLength(0);
    });

    it('forgets the raise on a reload', () => {
        const { loader, requests, page_size } = harness();
        loader.ensure_rows(0, 30);
        page_size(requests.shift()!, 20);
        loader.configure(0, 1000, 2, true, 2, 1);
        expect(loader.effective_page_size).toBe(100);
        expect(loader.row_bytes).toBe(1);
    });

    it('ignores a raise for another sheet or generation, or one no heavier', () => {
        const { loader, requests, page_size } = harness();
        loader.ensure_rows(0, 30);
        const first = requests[0];
        const base = { type: 'rowPageSize' as const, requestId: first.requestId, estimatedRowBytes: weight_for(20) };
        expect(loader.on_row_page_size({ ...base, sheetIndex: 1, generation: 1 })).toBe(false);
        expect(loader.on_row_page_size({ ...base, sheetIndex: 0, generation: 2 })).toBe(false);
        expect(loader.on_row_page_size({ ...base, sheetIndex: 0, generation: 1, estimatedRowBytes: Number.NaN })).toBe(false);
        expect(loader.effective_page_size).toBe(100);
        expect(page_size(first, 20)).toBe(true);
        expect(page_size(first, 25)).toBe(false);
        expect(loader.effective_page_size).toBe(20);
    });

    it('keeps pins, saved cells and single-row loads; abandons bulk loads', async () => {
        const { loader, requests, page_size, serve } = harness();
        loader.ensure_rows(0, 30);
        serve();
        const pin = loader.pin_rows(5, 5);
        loader.present_saved_cells(new Map([[5, new Map([[1, () => cell('saved')]])]]));
        const kept = loader.ensure_rows_loaded(700, 700);
        const abandoned = loader.ensure_rows_loaded(300, 650, 'abandon');
        const in_flight = requests.find((request) => request.startRow === 700)!;
        page_size(in_flight, 20);
        await expect(abandoned).resolves.toBe(false);
        expect(loader.pin_count).toBe(1);
        expect(loader.page_count).toBe(0);
        serve();
        await expect(kept).resolves.toBe(true);
        expect(loader.get_row(700)?.cell(0)?.raw).toBe('r700');
        // The saved cell is shown on the page that replaced the dropped one.
        expect(loader.get_row(5)?.cell(1)?.raw).toBe('saved');
        loader.unpin_rows(pin);
    });

    it('starts over, as after a raise, when the sheet itself comes to need smaller pages', async () => {
        const { loader, requests, serve } = harness(300);
        loader.ensure_rows(0, 30);
        serve();
        const copy = loader.ensure_rows_loaded(0, 299, 'abandon');
        expect(requests.map(({ startRow }) => startRow)).toEqual([100, 200]);
        requests.length = 0;
        loader.configure(0, 300, 1, true, 2, weight_for(20));
        expect(await copy).toBe(false);
        // What a copy goes by, to load the rows again in the new pages.
        expect(loader.repage_count).toBe(1);
        expect(requests[0]).toMatchObject({ startRow: 0, count: 20 });
        // Another sheet or a reload is no such start over.
        loader.configure(0, 300, 2, true, 2, weight_for(10));
        expect(loader.repage_count).toBe(1);
    });

    it('keeps its pages for a raise that leaves the page size as it is, and re-renders', () => {
        const { loader, requests, serve, on_change } = harness(1000, weight_for(1));
        loader.ensure_rows(0, 3);
        serve();
        expect(loader.page_count).toBe(4);
        on_change.mockClear();
        expect(loader.on_row_page_size({
            type: 'rowPageSize',
            sheetIndex: 0,
            estimatedRowBytes: 30 * 1024 * 1024,
            requestId: 'none',
            generation: 1,
        })).toBe(true);
        expect(on_change).toHaveBeenCalled();
        expect(loader.row_bytes).toBe(30 * 1024 * 1024);
        expect(loader.repage_count).toBe(0);
        // The viewport's pages stay; the cache now holds two such rows at most.
        expect(loader.page_count).toBe(4);
        expect(requests).toHaveLength(0);
    });

    it('holds a withheld row\'s blank placeholder as a loaded row with its source row', () => {
        const { loader, requests } = harness(1000, weight_for(1));
        loader.ensure_rows(7, 7);
        const request = requests.shift()!;
        expect(request.count).toBe(1);
        expect(loader.on_row_data({
            type: 'rowData',
            sheetIndex: 0,
            startRow: 7,
            rows: pack_row_page([[null, null]]),
            sourceRows: [7],
            requestId: request.requestId,
            generation: 1,
        })).toBe(true);
        // Go to, Find and Auto-fit Rows read it as loaded and empty.
        expect(row_cells(loader.get_row(7)!)).toEqual([null, null]);
        expect(loader.get_source_row(7)).toBe(7);
        expect(loader.has_source_row(7)).toBe(true);
        // Not known to be withheld: the reply did not say so.
        expect(loader.is_row_withheld(7)).toBe(false);
    });

    it('knows a withheld row\'s stand-in from an empty row', () => {
        const { loader, requests } = harness(1000, weight_for(1));
        loader.ensure_rows(7, 8);
        for (const request of requests.splice(0)) {
            loader.on_row_data({
                type: 'rowData',
                sheetIndex: 0,
                startRow: request.startRow,
                rows: pack_row_page([[null, null]]),
                sourceRows: [request.startRow],
                ...(request.startRow === 7 ? { withheld: true as const } : {}),
                requestId: request.requestId,
                generation: 1,
            });
        }
        expect(loader.is_row_withheld(7)).toBe(true);
        expect(loader.is_row_withheld(8)).toBe(false);
        expect(loader.is_row_withheld(9)).toBe(false);
    });
});

describe('RowLoader replies for a source whose file changed', () => {
    it('stores no page, fails the bulk load, and asks again only under a new generation', async () => {
        const { loader, requests, reply } = harness();
        const loaded = loader.ensure_rows_loaded(0, 150);
        const first = requests.shift()!;
        requests.length = 0;
        expect(loader.on_row_data({ ...reply(first, 0), unavailable: true })).toBe(true);
        await expect(loaded).resolves.toBe(false);
        expect(loader.get_row(0)).toBeUndefined();
        // Not asked again while the file is reloaded: the same answer would come back.
        loader.ensure_rows(0, 30);
        expect(requests).toHaveLength(0);
        loader.configure(0, 1000, 2, true, 2, 1);
        expect(requests.map((request) => [request.startRow, request.generation])).toEqual([[0, 2]]);
    });
});

describe('RowLoader rows already resident when the file changed', () => {
    it('reports a bulk load of resident rows unloaded once a reply was unavailable, and paints them still', async () => {
        const { loader, requests, reply } = harness();
        const resident = loader.ensure_rows_loaded(0, 10);
        loader.on_row_data(reply(requests.shift()!));
        await expect(resident).resolves.toBe(true);
        // Resident, and the file has not changed: served as before.
        await expect(loader.ensure_rows_loaded(0, 10)).resolves.toBe(true);
        requests.length = 0;

        const elsewhere = loader.ensure_rows_loaded(600, 610);
        expect(loader.on_row_data({ ...reply(requests.shift()!, 0), unavailable: true })).toBe(true);
        await expect(elsewhere).resolves.toBe(false);
        expect(loader.source_unavailable).toBe(true);

        // The kept rows are outdated: Find, Copy Sheet and the rest stop on them.
        await expect(loader.ensure_rows_loaded(0, 10)).resolves.toBe(false);
        // Painting them until the reload lands is fine.
        expect(loader.get_row(0)?.cell(0)?.raw).toBe('r0');

        // The reload's generation loads and serves again.
        loader.configure(0, 1000, 2, true, 2, 1);
        requests.length = 0;
        const reloaded = loader.ensure_rows_loaded(0, 10);
        loader.on_row_data({ ...reply(requests.shift()!), generation: 2 });
        await expect(reloaded).resolves.toBe(true);
    });
});

describe('RowLoader change notifications during a bulk load', () => {
    it('re-renders once for a load of pages out of view, when it completes', async () => {
        const { loader, requests, reply, serve, on_change } = harness();
        loader.ensure_rows(0, 40);
        serve();
        expect(on_change).toHaveBeenCalledTimes(1);

        const loaded = loader.ensure_rows_loaded(200, 599);
        const pages = requests.splice(0);
        expect(pages.length).toBeGreaterThan(2);
        for (const page of pages.slice(0, -1)) loader.on_row_data(reply(page));
        expect(on_change).toHaveBeenCalledTimes(1);
        // Resident already, for a reader that asks the loader.
        expect(loader.get_source_row(200)).toBe(200);

        loader.on_row_data(reply(pages.at(-1)!));
        expect(on_change).toHaveBeenCalledTimes(2);
        await expect(loaded).resolves.toBe(true);
    });

    it('re-renders at once for a page in view, whatever else is loading', () => {
        const { loader, requests, reply, on_change } = harness();
        void loader.ensure_rows_loaded(200, 599);
        loader.ensure_rows(0, 40);
        const in_view = requests.find((request) => request.startRow === 0)!;
        loader.on_row_data(reply(in_view));
        expect(on_change).toHaveBeenCalledTimes(1);
    });

    it('re-renders when the view reaches a page that landed unannounced', () => {
        const { loader, requests, reply, on_change } = harness();
        loader.ensure_rows(0, 40);
        loader.on_row_data(reply(requests.shift()!));
        void loader.ensure_rows_loaded(200, 599);
        loader.on_row_data(reply(requests.shift()!));
        expect(on_change).toHaveBeenCalledTimes(1);

        loader.ensure_rows(200, 240);
        expect(on_change).toHaveBeenCalledTimes(2);
        loader.ensure_rows(200, 241);
        expect(on_change).toHaveBeenCalledTimes(2);
    });

    it('does not announce again pages a later re-render already showed', () => {
        const { loader, requests, reply, page_size, on_change } = harness();
        loader.ensure_rows(0, 40);
        loader.on_row_data(reply(requests.shift()!));
        void loader.ensure_rows_loaded(200, 599, 'abandon');
        loader.on_row_data(reply(requests.shift()!));
        expect(on_change).toHaveBeenCalledTimes(1);
        // Smaller pages re-render the grid, and so show what had landed.
        page_size(requests.shift()!, 20);
        expect(on_change).toHaveBeenCalledTimes(2);
        loader.ensure_rows(0, 41);
        expect(on_change).toHaveBeenCalledTimes(2);
    });
});
