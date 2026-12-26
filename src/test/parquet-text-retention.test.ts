import * as v8 from 'node:v8';
import { page_cells } from './helpers/row-page';
import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { writeParquet } from 'dta-parser-1.1';
import { ParquetDataSource } from '../data-source/parquet-source';
import { page_rows_for_row_bytes } from '../data-source/row-text-weight';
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
