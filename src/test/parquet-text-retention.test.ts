import * as v8 from 'node:v8';
import { page_cells } from './helpers/row-page';
import * as vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { writeParquet } from 'dta-parser-1.1';
import { CsvDataSource } from '../data-source/csv-source';
import { ParquetDataSource } from '../data-source/parquet-source';
import { page_rows_for_row_bytes } from '../data-source/row-text-weight';
import { find_cells } from '../find-cells';
import { ViewerPanelCore } from '../panel-core';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
/** Memory in use after full collections: what is still reachable. */
const used = () => {
    gc();
    gc();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
};

describe('a Parquet sheet paged down for heavy rows', () => {
    it('caches windows whose cells keep only their own text, not the whole read', async () => {
        // 300 distinct 100,000-character values: a 100-row page is 40 MB, so
        // the sheet is paged down; one read decodes 30 MB of text.
        const values = Array.from({ length: 300 }, (_, i) => `${i}:`.padEnd(100_000, String.fromCharCode(97 + (i % 26))));
        let source: ParquetDataSource | undefined = await ParquetDataSource.create(writeParquet({
            variables: [{ name: 'doc', type: 'string', values }],
        }));
        let posted: { type: string; estimatedRowBytes?: number; rows?: unknown }[] = [];
        let core: ViewerPanelCore | undefined = new ViewerPanelCore({
            webview: { postMessage: async (message: never) => { posted.push(message); return true; } },
        } as never, source);
        const request = (count: number) => core!.handle_message({
            type: 'requestRows', sheetIndex: 0, startRow: 0, count, requestId: `r${count}`, generation: core!.generation,
        });
        await request(100);
        const page = page_rows_for_row_bytes(posted[0].estimatedRowBytes!);
        expect(page).toBe(20);
        await request(page);
        // Booleans, so no assertion keeps a reference to the text.
        expect(posted[1].type === 'rowData' && page_cells(posted[1].rows)[19][0]?.raw === values[19]).toBe(true);
        posted = [];
        values.length = 0;
        source.close();
        source = undefined;
        // Only the core's cached window still holds the rows.
        const held = used();
        core = undefined;
        const released = used();
        // Twenty cells of 100,000 characters are 2 MB; the read was 30 MB.
        expect(held - released).toBeLessThan(6_000_000);
    });

    it('is searched without keeping the text of one read while the next is made', async () => {
        const count = 600;
        const source = await ParquetDataSource.create(writeParquet({
            variables: [{
                name: 'doc', type: 'string',
                values: Array.from({ length: count }, (_, i) => `${i}:`.padEnd(50_000 + i, 'x')),
            }],
        }, { rowGroupSize: 100 }));
        const read_rows = source.read_rows.bind(source);
        const kept: number[] = [];
        source.read_rows = (sheet, start, rows) => {
            kept.push(used());
            return read_rows(sheet, start, rows);
        };
        const answer = await find_cells(source, undefined, {
            sheetIndex: 0, query: 'zz', locale: 'en-US', formatted: true, columns: [0], rowRuns: [0, 0, count],
            changed: [], pageRows: 20, from: { row: 0, column: 0 }, to: { row: count - 1, column: 0 }, direction: 1,
        }, () => false);
        expect(answer!.cells).toEqual([]);
        expect(kept.length).toBeGreaterThan(5);
        // All of the text is 30 MB; one read, of 200 rows at most, is 10.
        expect(Math.max(...kept) - kept[0]!).toBeLessThan(15_000_000);
    });

    it('answers a search of changed cells without the text of the rows they are in', async () => {
        const count = 600;
        const row = Buffer.from(`first-column-text,needle,${'x'.repeat(50_000)}\n`);
        const source = new CsvDataSource(Buffer.alloc(count * row.length).fill(row), ',', count);
        const before = used();
        // Answered at once, however long it takes.
        const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
        const answer = await find_cells(source, undefined, {
            sheetIndex: 0, query: 'zz', locale: 'en-US', formatted: true, columns: [0, 1, 2], rowRuns: [0, 0, count],
            // The first cell of every row has an unsaved edit.
            changed: [0, 0, count - 1], pageRows: 20,
            from: { row: 0, column: 0 }, to: { row: count - 1, column: 2 }, direction: 1,
        }, () => false);
        clock.mockRestore();
        expect(answer!.cells).toHaveLength(count);
        expect(used() - before).toBeLessThan(3_000_000);
        source.close();
    });

    it('weighs the changed cells it answers with without keeping the text of the rows they are in', async () => {
        const count = 1_000;
        // Every first cell is as long as no other, and long enough for its weight to be remembered.
        const row = (i: number) => `${'a'.repeat(300 + i)},${'x'.repeat(50_000)}\n`;
        const source = new CsvDataSource(Buffer.from(Array.from({ length: count }, (_, i) => row(i)).join('')), ',', count);
        const read_rows = source.read_rows.bind(source);
        const kept: number[] = [];
        source.read_rows = (sheet, start, rows) => {
            kept.push(used());
            return read_rows(sheet, start, rows);
        };
        // Answered at once, however long it takes.
        const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
        const answer = await find_cells(source, undefined, {
            sheetIndex: 0, query: 'zz', locale: 'en-US', formatted: true, columns: [0, 1], rowRuns: [0, 0, count],
            changed: [0, 0, count - 1], pageRows: 20,
            from: { row: 0, column: 0 }, to: { row: count - 1, column: 1 }, direction: 1,
        }, () => false);
        clock.mockRestore();
        expect(answer!.cells).toHaveLength(count);
        expect(kept.length).toBeGreaterThan(5);
        // The rows hold 50 MB of text; the last read before this one, 10 at most.
        expect(Math.max(...kept) - kept[0]!).toBeLessThan(15_000_000);
        source.close();
    });

    it('gives a one-row page that raises the row weight cells of their own, before any floor is set', async () => {
        // A source whose cells are pieces of a 30 MB string, as pqparser's are
        // of a decoded read, and which keeps nothing itself. Its first request
        // is already a one-row page heavier than a page: a raise, no floor yet.
        const source = {
            meta: () => ({
                hasFormatting: false,
                sheets: [{
                    name: 'Sheet1', rowCount: 4, sourceRowCount: 4, columnCount: 1, estimatedRowBytes: 9_000_000,
                    pagedByMeasuredText: true as const, merges: [], hasFormatting: false,
                }],
            }),
            read_rows: (_sheet: number, start: number, count: number) => {
                // Decoded as one flat string, as TextDecoder gives pqparser its read.
                const read = new TextDecoder().decode(new Uint8Array(30_000_000).fill(0x72));
                return {
                    startRow: start,
                    rows: Array.from({ length: Math.min(count, 4 - start) }, () => {
                        const text = read.slice(0, 9_000_000);
                        return [{ raw: text, formatted: text, bold: false, italic: false }];
                    }),
                };
            },
            close: () => {},
        };
        let posted: { type: string }[] = [];
        let core: ViewerPanelCore | undefined = new ViewerPanelCore({
            webview: { postMessage: async (message: never) => { posted.push(message); return true; } },
        } as never, source as never);
        await core.handle_message({
            type: 'requestRows', sheetIndex: 0, startRow: 0, count: 1, requestId: 'r', generation: core.generation,
        });
        // A string, not toEqual on the messages: that kept them reachable.
        expect(posted.map((message) => message.type).join(',')).toBe('rowPageSize,rowData');
        posted = [];
        const held = used();
        core = undefined;
        const released = used();
        // The cached cell's own 9 MB, not the 30 MB it was cut from.
        expect(held - released).toBeLessThan(20_000_000);
    });
});
