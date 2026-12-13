import * as v8 from 'node:v8';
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
        let posted: { type: string; estimatedRowBytes?: number; rows?: { raw: string }[][] }[] = [];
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
        expect(posted[1].type === 'rowData' && posted[1].rows![19][0].raw === values[19]).toBe(true);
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
});
