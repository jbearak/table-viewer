import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    COLUMN_SCAN_BYTE_LIMIT,
    acquire_column_analysis,
} from '../column-analysis';
import type { DataSource } from '../data-source/interface';
import { FileParquetDataSource } from '../data-source/file-parquet-source';
import { ParquetDataSource } from '../data-source/parquet-source';
import { CompareDataSource } from '../diff-compare/compare-session';

// hyparquet_default stores `unique` PLAIN and `word` in a dictionary, whose
// rows share their strings, so `word`'s stored bytes are far fewer.
const FIXTURE = path.join(__dirname, 'fixtures', 'parquet', 'hyparquet_default.parquet');
/** Under `unique`'s figure (29,982), over `word`'s (11,832). */
const SMALL_LIMIT = 20_000;
const REFUSAL = /^This column holds too much text to sort or filter \(over .+\)\.$/;

function column_of(source: DataSource, name: string): number {
    const column = source.meta().sheets[0].columnNames!.indexOf(name);
    expect(column).toBeGreaterThanOrEqual(0);
    return column;
}

function analyze(source: DataSource, column: number, limit?: number) {
    return acquire_column_analysis(
        source,
        0,
        column,
        source.meta().sheets[0].rowCount,
        'complete',
        undefined,
        () => false,
        undefined,
        limit,
    );
}

describe('column scan byte limit', () => {
    it('is 1 GiB of text, counted two bytes a character', () => {
        expect(COLUMN_SCAN_BYTE_LIMIT).toBe(2 * 1024 ** 3);
    });

    const opens: [string, () => Promise<DataSource>][] = [
        ['buffered', () => ParquetDataSource.create(fs.readFileSync(FIXTURE))],
        ['file-backed', () => FileParquetDataSource.open(FIXTURE)],
    ];

    for (const [kind, open] of opens) {
        it(`refuses a ${kind} Parquet PLAIN text column whose footer passes the limit, before reading`, async () => {
            const source = await open();
            try {
                const unique = column_of(source, 'unique');
                const bytes = source.column_scan_bytes?.(0, unique);
                expect(bytes).toBeGreaterThan(SMALL_LIMIT);
                let reads = 0;
                const counted: DataSource = Object.create(source, {
                    read_raw_columns_async: {
                        value: (...args: Parameters<NonNullable<DataSource['read_raw_columns_async']>>) => {
                            reads += 1;
                            return source.read_raw_columns_async!(...args);
                        },
                    },
                });
                await expect(analyze(counted, unique, SMALL_LIMIT)).rejects.toThrow(REFUSAL);
                expect(reads).toBe(0);
                // Under the default limit the same column analyzes.
                const analysis = await analyze(source, unique);
                expect(analysis.values).toHaveLength(source.meta().sheets[0].rowCount);
            } finally {
                source.close();
            }
        });

        it(`counts a ${kind} dictionary-encoded text column by its stored bytes, so a small one passes`, async () => {
            const source = await open();
            try {
                const word = column_of(source, 'word');
                const bytes = source.column_scan_bytes?.(0, word);
                expect(bytes).toBeGreaterThan(source.meta().sheets[0].rowCount * 16);
                expect(bytes).toBeLessThan(SMALL_LIMIT);
                const analysis = await analyze(source, word, SMALL_LIMIT);
                expect(analysis.values).toHaveLength(source.meta().sheets[0].rowCount);
            } finally {
                source.close();
            }
        });
    }

    it('gives no figure for columns other than text', async () => {
        const source = await ParquetDataSource.create(fs.readFileSync(FIXTURE));
        try {
            // A binary value is held as a short preview; numbers are not text.
            for (const name of ['uid', 'dec']) {
                expect(source.column_scan_bytes(0, column_of(source, name))).toBeUndefined();
            }
        } finally {
            source.close();
        }
    });

    it('refuses through a compare view, by the modified side', async () => {
        const modified = await ParquetDataSource.create(fs.readFileSync(FIXTURE));
        const original = await ParquetDataSource.create(fs.readFileSync(FIXTURE));
        const compare = new CompareDataSource(modified, original);
        try {
            const unique = column_of(compare, 'unique');
            expect(compare.column_scan_bytes(0, unique))
                .toBe(modified.column_scan_bytes(0, unique));
            await expect(analyze(compare, unique, SMALL_LIMIT)).rejects.toThrow(REFUSAL);
        } finally {
            compare.close();
        }
    });
});
