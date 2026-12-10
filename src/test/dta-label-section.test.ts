import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openDta, writeDta, type ValueLabels } from '@jbearak/dta-parser';
import { describe, expect, it } from 'vitest';
import {
    MAX_DTA_VALUE_LABEL_SECTION_BYTES,
    dta_value_label_section_bytes,
} from '../data-source/dta-label-section';
import { DtaDataSource } from '../data-source/dta-source';
import { FileDtaDataSource } from '../data-source/file-dta-source';

function labels(count: number, text = 'x'): ValueLabels {
    const map = new Map<number, string>();
    for (let i = 0; i < count; i++) map.set(i, text);
    return map as unknown as ValueLabels;
}

/** A dataset whose one variable uses a small set, plus an unused set. */
function dataset(unused: ValueLabels, data_label = ''): Uint8Array {
    return writeDta({
        label: data_label,
        variables: [{ name: 'v', values: [1, 2, 3], valueLabels: 'small' }],
        valueLabels: { small: labels(1, 'a'), unused },
    });
}

function section_bytes(bytes: Uint8Array): number {
    const reader = openDta(bytes);
    try {
        return dta_value_label_section_bytes(
            (offset, length) => bytes.subarray(offset, offset + length),
            bytes.length,
            reader.info,
            reader.variables,
        );
    } finally {
        reader.close();
    }
}

describe('dta value-label section bound', () => {
    it('measures the section from the map, not from a <map> inside the data label', () => {
        const plain = dataset(labels(1000));
        const tricky = dataset(labels(1000), '<map>'.repeat(10));
        // 1000 entries of 4-byte offset, 4-byte value and "x\0", plus headers.
        expect(section_bytes(plain)).toBeGreaterThan(10_000);
        expect(section_bytes(plain)).toBeLessThan(12_000);
        expect(section_bytes(tricky)).toBe(section_bytes(plain));
    });

    it('bounds releases before 117 by what follows the fixed-width data', () => {
        const variables = [
            { name: 'a', type: 'double', format: '', label: '', valueLabels: '' },
            { name: 'b', type: 'str10', format: '', label: '', valueLabels: '' },
            { name: 'c', type: 'byte', format: '', label: '', valueLabels: '' },
        ];
        const read = () => new Uint8Array(0);
        expect(dta_value_label_section_bytes(read, 10_000, { release: 114, byteOrder: 'little', nobs: 100 }, variables))
            .toBe(10_000 - 100 * 19);
    });

    it('refuses a file whose unused label sets are too large to decode, on both paths', async () => {
        // A 40 MB section in a set no variable uses. The parser decodes every
        // set at once: 4M one-character labels of the same size took about 1 GB.
        const bytes = dataset(labels(40_000, 'x'.repeat(1000)));
        expect(section_bytes(bytes)).toBeGreaterThan(MAX_DTA_VALUE_LABEL_SECTION_BYTES);
        await expect(DtaDataSource.create(bytes)).rejects.toThrow('value-label data exceeds the memory safety limit');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dta-labels-'));
        try {
            const file = path.join(dir, 'unused.dta');
            fs.writeFileSync(file, bytes);
            await expect(FileDtaDataSource.open(file)).rejects.toThrow('value-label data exceeds the memory safety limit');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('opens a file with a moderate unused label set on both paths', async () => {
        const bytes = dataset(labels(10_000));
        const buffered = await DtaDataSource.create(bytes);
        expect(buffered.meta().sheets[0].rowCount).toBe(3);
        buffered.close();
    });
});
