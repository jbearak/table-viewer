import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { writeParquet } from 'dta-parser-1.1';
import { ParquetDataSource } from '../data-source/parquet-source';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
/** Memory in use after full collections: what is still reachable. */
const used = () => {
    gc();
    gc();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
};

describe('Parquet text cells', () => {
    it('keep only their own text, not the whole read they were decoded from', async () => {
        // 300 distinct 50,000-character values: one read decodes 15 MB of text.
        const values = Array.from({ length: 300 }, (_, i) => `${i}:`.padEnd(50_000, String.fromCharCode(97 + (i % 26))));
        let source: ParquetDataSource | undefined = await ParquetDataSource.create(writeParquet({
            variables: [{ name: 'doc', type: 'string', values }],
        }));
        let window: ReturnType<ParquetDataSource['read_rows']> | undefined = source.read_rows(0, 0, 1);
        // A boolean, so the assertion keeps no reference to the text.
        expect(window.rows[0][0]!.raw === values[0]).toBe(true);
        // The source and its caches go; only the rendered row is still held.
        source.close();
        source = undefined;
        values.length = 0;
        const held = used();
        window = undefined;
        const released = used();
        // One cell's text is ~100 KB (raw and formatted share it); the read was 15 MB.
        expect(held - released).toBeLessThan(2_000_000);
    });
});
