import { describe, expect, it, vi } from 'vitest';
import { pack_row_page } from '../row-page-codec';
import type { RenderedCell } from '../data-source/interface';
import { format_number_value } from '../spreadsheet-format';
import type { HostMessage, WebviewMessage } from '../types';
import { AnchorRequests } from '../webview/merge-anchor-cache';
import { RowLoader } from '../webview/row-loader';

type Request = Extract<WebviewMessage, { type: 'requestRows' }>;
const cell = (text: string): RenderedCell => ({ raw: text, formatted: text, bold: false, italic: false });
const view = [{ start: 500, end: 502 }];
const anchors = [{ row: 1, column: 0 }, { row: 1, column: 1 }, { row: 2, column: 0 }];

function setup(budget = new AnchorRequests(), sheet = 0, generation = 1) {
    const requests: Request[] = [];
    const change = vi.fn();
    const loader = new RowLoader(msg => requests.push(msg as Request), change, 1, undefined, undefined, budget);
    loader.configure(sheet, 1000, generation);
    const unsubscribe = loader.subscribe_anchor_requests();
    const answer = (request: Request, rows: (RenderedCell | null)[][] = [[]]) => loader.on_row_data({
        ...request, type: 'rowData', rows: pack_row_page(rows), sourceRows: rows.map((_, offset) => request.startRow + offset + 10),
    });
    return { loader, requests, answer, change, unsubscribe };
}

function diff(request: Request): Extract<HostMessage, { type: 'compareDiff' }> {
    return {
        ...request, type: 'compareDiff', rowStatus: ['same', 'moved'],
        changedCells: [{ row: 1, col: 1, base: 'old', formattedBase: 'OLD' }],
    };
}

describe('visible merge anchors past the protected page limit', () => {
    it('keeps just the requested cells, accepting a late compare reply once the page is gone', () => {
        const { loader, requests, answer, change } = setup();
        loader.ensure_row_intervals(view, anchors);
        expect(requests.map(r => r.startRow)).toEqual([500]);
        answer(requests[0]);
        const request = requests[1];
        expect(request).toMatchObject({ startRow: 0, mergeAnchor: true });
        answer(request, [[], [cell('A'), cell('B'), cell('C')], [cell('D')]]);
        expect(loader.get_row(1)).toBeUndefined();
        expect(loader.get_source_row(1)).toBeUndefined();
        expect(loader.has_source_row(11)).toBe(false);
        expect(loader.get_merge_anchor(1, 0)?.cell?.raw).toBe('A');
        expect(loader.get_merge_anchor(2, 0)?.cell?.raw).toBe('D');
        expect(loader.get_merge_anchor(1, 2)).toBeUndefined();
        change.mockClear();
        expect(loader.on_compare_diff({ ...diff(request), requestId: 'old' })).toBe(false);
        expect(loader.on_compare_diff(diff(request))).toBe(true);
        expect(change).toHaveBeenCalledTimes(1);
        expect(loader.get_merge_anchor(1, 1)).toMatchObject({
            status: 'moved', base: { raw: 'old', formatted: 'OLD' },
        });
        loader.ensure_row_intervals(view, [anchors[0]]);
        expect(loader.get_merge_anchor(1, 1)).toBeUndefined();
        expect(requests).toHaveLength(2);
    });

    it('captures an already loaded page at eviction, keeping unpatched originals and compare state', () => {
        const { loader, requests, answer } = setup();
        loader.ensure_rows(0, 1);
        const original = cell('A');
        answer(requests[0], [[], [original, null]]);
        loader.on_compare_diff(diff(requests[0]));
        const append = (c: RenderedCell | null) => cell((c?.raw ?? '') + '!');
        loader.present_saved_cells(new Map([[11, new Map([[0, append], [1, append]])]]));
        loader.ensure_row_intervals(view, anchors);
        answer(requests[1]);
        expect(loader.get_merge_anchor(1, 0)?.cell?.raw).toBe('A!');
        expect(loader.get_merge_anchor(1, 1)?.cell?.raw).toBe('!');
        expect(loader.get_merge_anchor(1, 1)?.base?.raw).toBe('old');
        loader.restore_saved_cells();
        expect(loader.get_merge_anchor(1, 0)?.cell).toEqual(original);
        expect(loader.get_merge_anchor(1, 0)?.cell).not.toBe(original);
        expect(loader.get_merge_anchor(1, 1)?.cell).toBeNull();
        expect(requests).toHaveLength(2);
    });

    it('bounds large run arrays while retaining format inputs for a later save', () => {
        const { loader, requests, answer } = setup();
        loader.ensure_row_intervals(view, anchors);
        answer(requests[0]);
        const large = {
            ...cell('x'.repeat(32_767)), numberFormat: { code: '0.00' },
            richText: { runs: Array.from({ length: 32_767 }, () => ({ text: 'x' })) },
        };
        answer(requests[1], [[], [large]]);
        expect(loader.get_merge_anchor(1, 0)?.cell?.richText).toBeUndefined();
        expect(loader.get_merge_anchor(1, 0)?.cell?.raw).toBe(large.raw);
        loader.present_saved_cells(new Map([[11, new Map([[0, (original: RenderedCell | null) =>
            cell(format_number_value(12.5, original!.numberFormat!))]])]]));
        expect(loader.get_merge_anchor(1, 0)?.cell?.raw).toBe('12.50');
    });

    it('does not retry short pages or retain replies for an obsolete view', () => {
        const { loader, requests, answer } = setup();
        loader.ensure_row_intervals(view, [...anchors, { row: 101, column: 1 }]);
        answer(requests[0]);
        answer(requests[1], []);
        loader.ensure_row_intervals(view, anchors);
        answer(requests[2], [[], [null, cell('stale')]]);
        expect(loader.get_row(101)).toBeUndefined();
        expect(loader.get_merge_anchor(101, 1)).toBeUndefined();
        expect(requests).toHaveLength(3);
    });

    it('retires a request completed without data and lets Copy fetch the page normally', async () => {
        const budget = new AnchorRequests();
        const { loader, requests, answer } = setup(budget);
        loader.ensure_row_intervals(view, anchors);
        answer(requests[0]);
        budget.complete(requests[1].requestId);
        expect(requests).toHaveLength(2); // no immediate retry loop
        const copy = loader.ensure_rows_loaded(1, 2);
        expect(requests).toHaveLength(3);
        expect(requests[2].mergeAnchor).toBeUndefined();
        expect(answer(requests[1])).toBe(false);
        answer(requests[2], [[], [cell('A')], []]);
        await expect(copy).resolves.toBe(true);
    });

    it('bounds individual fields even when the full cell weighs less than 128 KiB', () => {
        const { loader, requests, answer } = setup();
        loader.ensure_row_intervals(view, anchors);
        answer(requests[0]);
        answer(requests[1], [[], [
            { ...cell('A'), formula: '=' + '1'.repeat(9_000), numberFormat: { code: 'x'.repeat(40_000) } },
            { ...cell('B'), formatted: 'x'.repeat(40_000) },
        ]]);
        expect(loader.get_merge_anchor(1, 0)?.cell?.formula).toHaveLength(8193);
        expect(loader.get_merge_anchor(1, 0)?.cell?.numberFormat).toBeUndefined();
        expect(loader.get_merge_anchor(1, 1)?.cell?.formatted).toHaveLength(32_767);
    });

    it('skips coordinates past the last row even if the page starts inside the sheet', () => {
        const { loader, requests, answer } = setup();
        loader.configure(0, 150, 1);
        loader.ensure_row_intervals([{ start: 0, end: 1 }], [{ row: 199, column: 0 }]);
        answer(requests[0]);
        expect(requests).toHaveLength(1);
    });

    it('retries a missing reply on the next scroll, but keeps a real empty reply', () => {
        const budget = new AnchorRequests();
        const { loader, requests, answer } = setup(budget);
        const demand = [...anchors, { row: 101, column: 0 }];
        loader.ensure_row_intervals(view, demand);
        answer(requests[0]);
        budget.complete(requests[1].requestId);
        answer(requests[2], []);
        budget.complete(requests[2].requestId);
        expect(requests).toHaveLength(3);
        loader.ensure_row_intervals([{ start: 501, end: 503 }], demand);
        expect(requests.map(r => r.startRow)).toEqual([500, 0, 100, 0]);
        answer(requests[3], [[], [cell('retry')]]);
        expect(loader.get_merge_anchor(1, 0)?.cell?.raw).toBe('retry');
    });

    it('regroups the same demand after a temporary shrink and a subsequent growth', () => {
        const { loader, requests, answer } = setup();
        loader.configure(0, 250, 1);
        loader.ensure_row_intervals([{ start: 0, end: 1 }], [{ row: 199, column: 0 }]);
        loader.configure(0, 150, 2);
        answer(requests[1]);
        expect(requests.map(r => r.startRow)).toEqual([0, 0]);
        loader.configure(0, 250, 2);
        expect(requests[2]).toMatchObject({ startRow: 100, mergeAnchor: true, generation: 2 });
    });

    it('holds two slots across sheet and generation changes without blocking a real viewport', () => {
        const budget = new AnchorRequests();
        const many = [1, 101, 201].map(row => ({ row, column: 0 }));
        const a = setup(budget);
        a.loader.ensure_row_intervals(view, many);
        a.answer(a.requests[0]);
        a.answer(a.requests[1]);
        a.answer(a.requests[2]);
        expect(a.requests.map(r => r.startRow)).toEqual([500, 0, 100]);
        a.unsubscribe();
        a.loader.clear();
        const b = setup(budget, 1);
        b.loader.ensure_row_intervals(view, many);
        b.answer(b.requests[0]);
        b.loader.ensure_rows(101, 102);
        expect(b.requests.map(r => r.startRow)).toEqual([500, 100]);
        expect(b.requests[1].mergeAnchor).toBeUndefined();
        b.unsubscribe();
        const fresh = setup(budget, 0, 2);
        fresh.loader.ensure_row_intervals(view, many);
        fresh.answer(fresh.requests[0]);
        expect(fresh.requests).toHaveLength(1);
        budget.complete(a.requests[1].requestId);
        budget.complete(a.requests[1].requestId);
        expect(fresh.requests.map(r => r.startRow)).toEqual([500, 0]);
        expect(b.requests).toHaveLength(2);
    });
});
