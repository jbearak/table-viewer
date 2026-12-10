import { describe, expect, it, vi } from 'vitest';
import { ExcelHeaderDataSource } from '../data-source/excel-header-source';
import type { DataSource } from '../data-source/interface';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { calculate_workbook_formulas_bounded } from '../formula-calculation';
import { ViewerPanelCore } from '../panel-core';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';

/**
 * A two-cell sheet stretched to `rows` x A:Z (real cells at A1 and Z<rows>),
 * and a pending `SUM` over the whole of it on a second sheet.
 */
function stretched_workbook(rows: number): Uint8Array {
    return build_fixture_xlsx({
        sheets: [
            {
                name: 'Data',
                body: `<dimension ref="A1:Z${rows}"/><sheetData>${
                    row(1, [cell('A1', 1)])}${row(rows, [cell(`Z${rows}`, 2)])}</sheetData>`,
            },
            {
                name: 'Calc',
                body: `<sheetData>${row(1, [cell('A1', { f: 'SUM(Data!A1:XFD1048576)' })])}</sheetData>`,
            },
        ],
    });
}

/** Count every cell the source hands out, whichever read path asks. */
function count_cells(source: DataSource): () => number {
    let cells = 0;
    const tally = (rows: readonly (readonly unknown[])[]): void => {
        for (const cells_in_row of rows) cells += cells_in_row.length;
    };
    for (const method of ['read_rows', 'read_rows_indexed', 'read_columns', 'read_canonical_columns'] as const) {
        const original = source[method] as ((...args: unknown[]) => { rows: unknown[][] }) | undefined;
        if (original === undefined) continue;
        const methods = source as unknown as Record<string, (...args: unknown[]) => unknown>;
        vi.spyOn(methods, method).mockImplementation((...args: unknown[]) => {
            const window = original.apply(source, args);
            tally(window.rows);
            return window;
        });
    }
    return () => cells;
}

/** Calculate `Calc!A1` through the live (in-viewer) path; the cells read and the posted result. */
async function live_sum(rows: number): Promise<{ cells: number; results: unknown }> {
    const base = await XlsxDataSource.create(stretched_workbook(rows));
    const cells = count_cells(base);
    const posted: { type: string; results?: unknown }[] = [];
    const panel = { webview: { postMessage: (message: never) => { posted.push(message); return Promise.resolve(true); } } };
    const core = new ViewerPanelCore(panel as never, new ExcelHeaderDataSource(base));
    await core.handle_message({
        type: 'requestFormulaCalculation',
        requestId: 'sum',
        sourceGeneration: core.source_generation,
        edits: [],
        targets: [{ sheetIndex: 1, row: 0, column: 0 }],
    });
    const answer = posted.find((message) => message.type === 'formulaCalculation');
    return { cells: cells(), results: answer?.results };
}

describe('range aggregation over a stretched, sparse sheet', () => {
    it('reads cells in proportion to the populated rows, not the range area', async () => {
        const small = await live_sum(2_000);
        const large = await live_sum(20_000);
        expect(small.results).toEqual([{ sheetIndex: 1, row: 0, column: 0, value: '3' }]);
        expect(large.results).toEqual([{ sheetIndex: 1, row: 0, column: 0, value: '3' }]);
        // Two populated rows, 26 columns wide; the formula cell itself is
        // read too. Before, this was the whole 20,000 x 26 area.
        expect(large.cells).toBeLessThanOrEqual(small.cells * 2);
        expect(large.cells).toBeLessThan(26 * 8);
    });

    it('fits the save-time work budget when only the populated rows count', async () => {
        // 30,000 x 26 = 780,000 coordinates: over the 262,144 budget as an area.
        const source = await XlsxDataSource.create(stretched_workbook(30_000));
        expect(calculate_workbook_formulas_bounded(source, {
            edits: [],
            targets: [{ sheetIndex: 1, row: 0, column: 0 }],
        })).toEqual([{ sheetIndex: 1, row: 0, column: 0, value: '3' }]);
    });
});
