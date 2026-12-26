import { describe, expect, it } from 'vitest';
import { pack_row_page } from '../row-page-codec';
import { page_cells } from './helpers/row-page';
import { writeParquet } from 'dta-parser-1.1';
import type { DataSource, RenderedCell } from '../data-source/interface';
import { ParquetDataSource } from '../data-source/parquet-source';
import {
    MAX_SOURCE_BYTES_PER_PAGE,
    page_rows_for_row_bytes,
    rendered_cell_weight,
    withheld_rows_warning,
    WithheldRowNotices,
} from '../data-source/row-text-weight';
import { CompareDataSource } from '../diff-compare/compare-session';
import { ViewerPanelCore } from '../panel-core';
import type { HostMessage } from '../types';
import { FixtureSource, type FixtureSheet } from './helpers/fixture-source';

type Posted = Extract<HostMessage, { type: 'rowData' | 'rowPageSize' }>;

/** A core over `source` that records what it posts and the rows it withholds. */
function serve(source: DataSource) {
    const posted: Posted[] = [];
    const withheld: [number, number][] = [];
    const core = new ViewerPanelCore({
        webview: { postMessage: async (message: unknown) => { posted.push(message as Posted); return true; } },
    } as never, source, { onRowWithheld: (sheet, row) => withheld.push([sheet, row]) });
    let seq = 0;
    const request = async (start: number, count: number, sheet = 0): Promise<Posted[]> => {
        await core.handle_message({
            type: 'requestRows',
            sheetIndex: sheet,
            startRow: start,
            count,
            requestId: `r${++seq}`,
            generation: core.generation,
        });
        return posted.splice(0);
    };
    return { request, withheld };
}

/** Counts the rows a source decodes, to show a reply that decodes nothing. */
class CountingSource extends FixtureSource {
    decoded = 0;
    override read_rows(sheet_index: number, start_row: number, count: number) {
        const window = super.read_rows(sheet_index, start_row, count);
        this.decoded += window.rows.length;
        return window;
    }
}

const page_bytes = (rows: (RenderedCell | null)[][]) =>
    rows.reduce((total, row) => total + row.reduce((sum, cell) => sum + rendered_cell_weight(cell), 0), 0);

const heavy_sheet = (rows: string[][], extra: Partial<FixtureSheet> = {}): FixtureSheet => ({
    name: 'Sheet1',
    unnamedSingleSheet: true,
    estimatedRowBytes: 1,
    pagedByMeasuredText: true,
    rows,
    ...extra,
});

describe('pages of a sheet paged by measured text', () => {
    it('sizes the next page so the page fits, for every page size the grid can ask for', () => {
        for (let rows = 1; rows <= 100; rows++) {
            expect(page_rows_for_row_bytes(Math.floor(MAX_SOURCE_BYTES_PER_PAGE / rows))).toBe(rows);
        }
    });

    it('asks a real Parquet sheet for smaller pages and never posts more than a page of text', async () => {
        const doc = 'x'.repeat(250_000);
        const source = await ParquetDataSource.create(writeParquet({
            variables: [
                { name: 'id', type: 'long', values: Array.from({ length: 30 }, (_, i) => i) },
                { name: 'doc', type: 'string', values: Array.from({ length: 30 }, () => doc) },
            ],
        }));
        try {
            expect(source.meta().sheets[0].pagedByMeasuredText).toBe(true);
            const { request } = serve(source);
            const [control] = await request(0, 100);
            expect(control.type).toBe('rowPageSize');
            const page = page_rows_for_row_bytes((control as Extract<Posted, { type: 'rowPageSize' }>).estimatedRowBytes);
            // About 1,000,000 bytes a row (raw and formatted, 2 bytes a
            // character): 30 MB, over the gate, in pages of 8 MiB.
            expect(page).toBe(8);
            const [data] = await request(0, page);
            expect(data.type).toBe('rowData');
            const rows = page_cells((data as Extract<Posted, { type: 'rowData' }>).rows);
            expect(rows).toHaveLength(8);
            expect(page_bytes(rows)).toBeLessThanOrEqual(MAX_SOURCE_BYTES_PER_PAGE);
            // The text arrives whole.
            expect(rows[7][1]!.raw).toBe(doc);
        } finally {
            source.close();
        }
    });

    it('asks any sheet for smaller pages when one holds more text than a string can', async () => {
        // A value label repeated through a Stata sheet, which says nothing of its rows' weight.
        const label = 'x'.repeat(1_500_000);
        const source = new CountingSource([{
            name: 'Sheet1', unnamedSingleSheet: true, rows: Array.from({ length: 100 }, () => [label, label, label, label]),
        }]);
        const { request, withheld } = serve(source);
        const [control] = await request(0, 100);
        expect(control.type).toBe('rowPageSize');
        const page = page_rows_for_row_bytes((control as Extract<Posted, { type: 'rowPageSize' }>).estimatedRowBytes);
        expect(page).toBe(1);
        const [data] = await request(7, page);
        const [row] = page_cells((data as Extract<Posted, { type: 'rowData' }>).rows);
        // A boolean, so a failure prints no text.
        expect(row.map((cell) => cell!.raw === label)).toEqual([true, true, true, true]);
        expect(withheld).toEqual([]);
        const { decoded } = source;
        expect((await request(0, 100)).map(({ type }) => type)).toEqual(['rowPageSize']);
        expect(source.decoded).toBe(decoded);
    });

    it('answers a request at the old page size without decoding it', async () => {
        const doc = 'y'.repeat(200_000);
        const source = new CountingSource([heavy_sheet(Array.from({ length: 300 }, (_, i) => [String(i), doc]))]);
        const { request } = serve(source);
        const [first] = await request(0, 100);
        expect(first.type).toBe('rowPageSize');
        const decoded = source.decoded;
        // In flight when the grid's pages shrank, or a remounted grid.
        const [late] = await request(100, 100);
        expect(late).toEqual(expect.objectContaining({
            type: 'rowPageSize',
            estimatedRowBytes: (first as Extract<Posted, { type: 'rowPageSize' }>).estimatedRowBytes,
        }));
        expect(source.decoded).toBe(decoded);
    });

    it('gives a heavy last row a one-row page, then posts a blank row in its place and names it', async () => {
        const huge = 'z'.repeat(11_000_000);
        const rows = Array.from({ length: 101 }, (_, i) => [String(i), i === 100 ? huge : 'short']);
        const { request, withheld } = serve(new FixtureSource([heavy_sheet(rows)]));
        // The grid's last page holds the one heavy row.
        const [control] = await request(100, 100);
        expect(control.type).toBe('rowPageSize');
        const row_bytes = (control as Extract<Posted, { type: 'rowPageSize' }>).estimatedRowBytes;
        expect(page_rows_for_row_bytes(row_bytes)).toBe(1);
        // A withheld row needs one-row pages, not limits of its own size.
        expect(row_bytes).toBe(MAX_SOURCE_BYTES_PER_PAGE + 1);
        const [data] = await request(100, 1);
        expect(data).toEqual(expect.objectContaining({ type: 'rowData', rows: pack_row_page([[null, null]]), sourceRows: [100] }));
        expect(withheld).toEqual([[0, 100]]);
    });

    it('gives a Parquet row it could not read a one-row page and names it, and posts its neighbours', async () => {
        // One text over the 16 MiB a value may show, in row 222 of 400.
        const huge = 'h'.repeat(16 * 1024 * 1024);
        const source = await ParquetDataSource.create(writeParquet({
            variables: [
                { name: 'id', type: 'long', values: Array.from({ length: 400 }, (_, i) => i) },
                { name: 'text', type: 'strL', values: Array.from({ length: 400 }, (_, i) => i === 222 ? huge : 'ok') },
            ],
        }, { compression: 'zstd' }));
        try {
            const { request, withheld } = serve(source);
            const [control] = await request(200, 100);
            expect(control.type).toBe('rowPageSize');
            expect(page_rows_for_row_bytes((control as Extract<Posted, { type: 'rowPageSize' }>).estimatedRowBytes)).toBe(1);
            const [blank] = await request(222, 1);
            expect(blank).toEqual(expect.objectContaining({
                type: 'rowData', rows: pack_row_page([[null, null]]), sourceRows: [222], withheld: true,
            }));
            expect(withheld).toEqual([[0, 222]]);
            const [next] = await request(223, 1);
            expect(page_cells((next as Extract<Posted, { type: 'rowData' }>).rows)[0].map((cell) => cell?.raw)).toEqual(['223', 'ok']);
        } finally {
            source.close();
        }
    });

    it('raises the row weight for a one-row page heavier than a page, then posts it', async () => {
        const big = 'w'.repeat(3_500_000);
        const bigger = 'w'.repeat(4_000_000);
        const { request } = serve(new FixtureSource([heavy_sheet([['a', big], ['b', big], ['c', bigger]])]));
        const [control] = await request(0, 2);
        // Two 14 MB rows (96 bytes a cell, 4 a character): one-row pages.
        expect(control).toEqual(expect.objectContaining({ type: 'rowPageSize', estimatedRowBytes: 14_000_196 }));
        expect((await request(0, 1)).map((reply) => reply.type)).toEqual(['rowData']);
        const replies = await request(2, 1);
        expect(replies.map((reply) => reply.type)).toEqual(['rowPageSize', 'rowData']);
        expect((replies[0] as Extract<Posted, { type: 'rowPageSize' }>).estimatedRowBytes).toBe(16_000_196);
        expect(page_cells((replies[1] as Extract<Posted, { type: 'rowData' }>).rows)[0][1]!.raw).toBe(bigger);
    });

    it('posts no page read before a file change found while its raise was posted', async () => {
        const big = 'w'.repeat(3_500_000);
        const bigger = 'w'.repeat(4_000_000);
        class ChangingSource extends FixtureSource {
            changed = false;
            file_changed(): boolean {
                return this.changed;
            }
        }
        const source = new ChangingSource([heavy_sheet([['a', big], ['b', big], ['c', bigger]])]);
        const posted: Posted[] = [];
        const reloads: number[] = [];
        const core = new ViewerPanelCore({
            webview: {
                postMessage: async (message: unknown) => {
                    posted.push(message as Posted);
                    // Another read finds the file changed while the raise is posted.
                    if ((message as Posted).type === 'rowPageSize' && posted.length > 2) source.changed = true;
                    return true;
                },
            },
        } as never, source, { onSourceChanged: (generation) => reloads.push(generation) });
        const request = async (start: number, count: number, id: string) => {
            await core.handle_message({
                type: 'requestRows', sheetIndex: 0, startRow: start, count, requestId: id, generation: core.generation,
            });
        };
        await request(0, 2, 'first');
        await request(0, 1, 'second');
        await request(2, 1, 'raised');
        const replies = posted.filter((message) => message.requestId === 'raised');
        expect(replies.map((reply) => reply.type)).toEqual(['rowPageSize', 'rowData']);
        expect(replies[1]).toMatchObject({ rows: pack_row_page([]), unavailable: true });
        expect(reloads).toEqual([core.source_generation]);
    });

    it('posts ordinary pages whole: a wide page, and 100 rows of 50 KB text', async () => {
        const rows = Array.from({ length: 65 }, () => Array.from({ length: 1000 }, () => 'abcdefghij'));
        const { request } = serve(new FixtureSource([heavy_sheet(rows)]));
        const [data] = await request(0, 65);
        expect(data.type).toBe('rowData');
        expect(page_cells((data as Extract<Posted, { type: 'rowData' }>).rows)).toHaveLength(65);
        // About 20 MB, under the gate.
        const corpus = Array.from({ length: 100 }, (_, i) => [String(i), `${i}`.padEnd(50_000, 'c')]);
        const [page] = await serve(new FixtureSource([heavy_sheet(corpus)])).request(0, 100);
        expect(page.type).toBe('rowData');
        expect(page_cells((page as Extract<Posted, { type: 'rowData' }>).rows)).toHaveLength(100);
    });

    it('leaves sheets without the flag, Compare, and unknown sheets as they were', async () => {
        const doc = 'v'.repeat(200_000);
        const rows = Array.from({ length: 100 }, (_, i) => [String(i), doc]);
        const plain = serve(new FixtureSource([{ name: 'S', rows }]));
        const [data] = await plain.request(0, 100);
        expect(data.type).toBe('rowData');
        expect(page_cells((data as Extract<Posted, { type: 'rowData' }>).rows)).toHaveLength(100);

        const compare = new CompareDataSource(
            new FixtureSource([heavy_sheet(rows)]),
            new FixtureSource([heavy_sheet(rows)]),
        );
        expect(compare.meta().sheets[0].pagedByMeasuredText).toBeUndefined();
        const [compared] = await serve(compare).request(0, 100);
        expect(compared.type).toBe('rowData');
        expect(page_cells((compared as Extract<Posted, { type: 'rowData' }>).rows)).toHaveLength(100);

        const [unknown] = await serve(new FixtureSource([heavy_sheet(rows)])).request(0, 100, 5);
        expect(unknown).toEqual(expect.objectContaining({ type: 'rowData', rows: pack_row_page([]) }));
    });

    it('names withheld rows and says what is lost', () => {
        expect(withheld_rows_warning({ name: 'Sheet1', unnamedSingleSheet: true }, [99])).toBe(
            'Row 100 is too large to display; it shows empty, Find cannot match it and Copy copies it blank.',
        );
        expect(withheld_rows_warning({ name: 'Data' }, [9, 2, 4, 7])).toBe(
            'Sheet "Data": rows 3, 5, 8 and 1 more are too large to display; they show empty, Find cannot match them and Copy copies them blank.',
        );
        expect(withheld_rows_warning({ name: 'Data' }, [2, 4])).toBe(
            'Sheet "Data": rows 3 and 5 are too large to display; they show empty, Find cannot match them and Copy copies them blank.',
        );
    });

    it('warns for withheld rows at 1, 10, 100... rows per source and sheet', () => {
        const notices = new WithheldRowNotices();
        const source = new FixtureSource([heavy_sheet([['a']])]);
        expect(notices.note(source, 0, 4)).toBe('Row 5 is too large to display; it shows empty, Find cannot match it and Copy copies it blank.');
        expect(notices.note(source, 0, 4)).toBeUndefined();
        // A sheet of heavy rows warns at 1, 10, 100... rows, not once a row.
        const shown: string[] = [];
        for (let row = 10; row < 120; row++) {
            const warning = notices.note(source, 0, row);
            if (warning !== undefined) shown.push(warning);
        }
        expect(shown).toEqual([
            'Rows 5, 11, 12 and 7 more are too large to display; they show empty, Find cannot match them and Copy copies them blank.',
            'Rows 5, 11, 12 and 97 more are too large to display; they show empty, Find cannot match them and Copy copies them blank.',
        ]);
        // A reload is a new source: its rows are named again.
        expect(notices.note(new FixtureSource([heavy_sheet([['a']])]), 0, 4)).toMatch(/^Row 5 /);
    });

    it('charges a window once when a second request for it arrives while the first waits', async () => {
        // Sol's review probe: a one-row page heavier than a page waits on its raise.
        const source = new FixtureSource([heavy_sheet([['k'.repeat(9_000_000)]])]);
        let resume!: (ok: boolean) => void;
        const waiting = new Promise<boolean>((resolve) => { resume = resolve; });
        const core = new ViewerPanelCore({
            webview: { postMessage: (out: { type: string }) => (out.type === 'rowPageSize' ? waiting : true) },
        } as never, source);
        const request = (requestId: string) => core.handle_message({
            type: 'requestRows', sheetIndex: 0, startRow: 0, count: 1, requestId, generation: core.generation,
        });
        const first = request('first');
        await request('overlapping');
        resume(true);
        await first;
        const internals = core as unknown as { cache: Map<string, unknown>; cached_row_bytes: number };
        expect(internals.cache.size).toBe(1);
        expect(internals.cached_row_bytes).toBe(36_000_096);
    });

    it('marks the blank stand-in for a withheld row, also when served from the cache', async () => {
        const huge = 'z'.repeat(11_000_000);
        const { request } = serve(new FixtureSource([heavy_sheet([['a'], [huge]])]));
        for (let i = 0; i < 2; i++) {
            const [data] = await request(1, 1);
            expect(data).toEqual(expect.objectContaining({ type: 'rowData', rows: pack_row_page([[null]]), sourceRows: [1], withheld: true }));
        }
        const [ordinary] = await request(0, 1);
        expect(ordinary).not.toHaveProperty('withheld');
    });
});
