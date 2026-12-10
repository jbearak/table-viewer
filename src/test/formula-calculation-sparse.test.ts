import { describe, expect, it, vi } from 'vitest';
import { ExcelHeaderDataSource } from '../data-source/excel-header-source';
import type { ColumnWindow, DataSource, RenderedCell, WorkbookMeta } from '../data-source/interface';
import { XlsxDataSource } from '../data-source/xlsx-source';
import {
    calculate_workbook_formulas,
    calculate_workbook_formulas_bounded,
    own_formula_calculation_layouts,
    type FormulaCalculationRequest,
    type FormulaCalculationResult,
} from '../formula-calculation';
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
    const before = cells();
    await core.handle_message({
        type: 'requestFormulaCalculation',
        requestId: 'sum',
        sourceGeneration: core.source_generation,
        edits: [],
        targets: [{ sheetIndex: 1, row: 0, column: 0 }],
    });
    const answer = posted.find((message) => message.type === 'formulaCalculation');
    return { cells: cells() - before, results: answer?.results };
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
    it('never reads the blank rows between nearby populated rows', () => {
        // 151 values 150 rows apart in A1:Z22501: as one read each, the gaps
        // were read too, and the whole area overran the save-time budget.
        const cells: Record<string, RenderedCell> = { '0:27': pending_formula('=SUM(A1:Z22501)') };
        for (let k = 0; k <= 150; k += 1) cells[`${k * 150}:0`] = number_cell('1');
        const source = grid(22_501, 28, cells, { sparse: true });
        const cells_read = count_cells(source);
        expect(calculate_workbook_formulas_bounded(source, { edits: [], targets: [{ sheetIndex: 0, row: 0, column: 27 }] }))
            .toEqual([{ sheetIndex: 0, row: 0, column: 27, value: '151' }]);
        expect(cells_read()).toBeLessThanOrEqual(152 * 28);
    });

    it('takes the populated-rows walk when the sheet is full elsewhere but the range is sparse', () => {
        const cells: Record<string, RenderedCell> = { '0:27': pending_formula('=SUM(A2:Z20001)'), '5000:0': number_cell('2') };
        for (let row = 20_001; row < 60_000; row += 1) cells[`${row}:1`] = number_cell('1');
        const source = grid(60_000, 28, cells, { sparse: true });
        const cells_read = count_cells(source);
        expect(calculate_workbook_formulas_bounded(source, { edits: [], targets: [{ sheetIndex: 0, row: 0, column: 27 }] }))
            .toEqual([{ sheetIndex: 0, row: 0, column: 27, value: '2' }]);
        expect(cells_read()).toBeLessThan(26 * 8);
    });

    it('chooses that walk by the rows in range under a layout too', () => {
        // An identity layout: source rows stay put, so the same SUM reads the
        // same few cells. Comparing the whole sheet's count read the area.
        const cells: Record<string, RenderedCell> = { '0:27': pending_formula('=SUM(A2:Z20001)'), '5000:0': number_cell('2') };
        for (let row = 20_001; row < 60_000; row += 1) cells[`${row}:1`] = number_cell('1');
        const source = grid(60_000, 28, cells, { sparse: true });
        const layouts = own_formula_calculation_layouts([{
            bodyStart: 1,
            rowLayout: { runs: [{ kind: 'source', start: 1, count: 59_999 }], removedSourceRows: [], discardedPendingRows: [] },
            band: ['b1'],
        }], [{ sourceRowCount: 60_000, columnCount: 28 }]);
        expect(layouts).toBeDefined();
        const cells_read = count_cells(source);
        expect(calculate_workbook_formulas_bounded(source, { edits: [], targets: [{ sheetIndex: 0, row: 0, column: 27 }], layouts }))
            .toEqual([{ sheetIndex: 0, row: 0, column: 27, value: '2' }]);
        expect(cells_read()).toBeLessThan(26 * 8);
    });
});

// --- Differential: the populated-rows walk against the area walk ---------------

function number_cell(raw: string): RenderedCell {
    return { raw, formatted: raw, bold: false, italic: false, rawType: 'number' };
}

function text_cell(raw: string): RenderedCell {
    return { raw, formatted: raw, bold: false, italic: false, rawType: 'string' };
}

function pending_formula(text: string): RenderedCell {
    return { raw: '', formatted: '', bold: false, italic: false, rawType: 'number', formula: text, formulaResultPending: true };
}

const blank = (): RenderedCell => ({ raw: '', formatted: '', bold: false, italic: false, rawType: 'empty' });

/**
 * A one-sheet source of `rows` x `columns` holding `cells` (keyed `row:column`),
 * blank elsewhere and null under `covered`. With `sparse`, it reports its
 * populated rows the way the XLSX store does.
 */
function grid(
    rows: number,
    columns: number,
    cells: Record<string, RenderedCell>,
    options: { sparse: boolean; covered?: readonly string[] },
): DataSource {
    const covered = new Set(options.covered ?? []);
    const at = (row: number, column: number): RenderedCell | null => (
        covered.has(`${row}:${column}`) ? null : cells[`${row}:${column}`] ?? blank()
    );
    const populated = [...new Set(Object.keys(cells).map((key) => Number(key.split(':')[0])))].sort((a, b) => a - b);
    const meta: WorkbookMeta = {
        hasFormatting: false,
        sheets: [{ name: 'Data', rowCount: rows, sourceRowCount: rows, columnCount: columns, merges: [], hasFormatting: false }],
    };
    const read = (start: number, count: number, wanted: readonly number[]) => Array.from(
        { length: Math.max(0, Math.min(count, rows - start)) },
        (_, offset) => wanted.map((column) => at(start + offset, column)),
    );
    return {
        meta: () => meta,
        read_rows: (_sheet, start, count) => ({ startRow: start, rows: read(start, count, Array.from({ length: columns }, (_, c) => c)) }),
        read_columns: (_sheet, start, count, wanted): ColumnWindow => ({ startRow: start, rows: read(start, count, wanted) }),
        ...(options.sparse ? { populated_canonical_rows: () => Int32Array.from(populated) } : {}),
        close: () => {},
    };
}

/** The same request against the populated-rows walk and the area walk; both must agree. */
function both_walks(
    rows: number,
    columns: number,
    cells: Record<string, RenderedCell>,
    request: FormulaCalculationRequest,
    covered?: readonly string[],
): readonly FormulaCalculationResult[] {
    const sparse = calculate_workbook_formulas(grid(rows, columns, cells, { sparse: true, covered }), request);
    const dense = calculate_workbook_formulas(grid(rows, columns, cells, { sparse: false, covered }), request);
    expect(sparse).toEqual(dense);
    return sparse;
}

const at = (row: number, column: number) => ({ sheetIndex: 0, row, column });

describe('the populated-rows walk agrees with the area walk', () => {
    it('averages over blanks, text, and booleans across column reads', () => {
        const cells = {
            '0:0': pending_formula('=AVERAGE(A2:KN400)'),
            '0:1': pending_formula('=SUM(A2:KN400,5)'),
            '3:2': number_cell('4'),
            '3:3': text_cell('words'),
            '7:7': { raw: 'TRUE', formatted: 'TRUE', bold: false, italic: false, rawType: 'boolean' as const },
            '150:290': number_cell('8'),
            '399:299': number_cell('0.5'),
        };
        expect(both_walks(400, 300, cells, { edits: [], targets: [at(0, 0), at(0, 1)] })).toEqual([
            { ...at(0, 0), value: '4.16666666666667' },
            { ...at(0, 1), value: '17.5' },
        ]);
    });

    it('stops at the first unknown cell in read order, across 256-column chunks', () => {
        const cells = {
            '0:0': pending_formula('=SUM(A2:KN400)'),
            '300:280': pending_formula('=FOO()'),
            '350:10': pending_formula('=A1:B2'),
            '20:5': number_cell('1'),
        };
        const [result] = both_walks(400, 300, cells, { edits: [], targets: [at(0, 0)] });
        // Column chunk A:IV is read first, so the row-350 error wins over row 300's.
        expect(result.error).toBe('range cannot be displayed');
    });

    it('counts an edit on an unpopulated row and a blank target in range', () => {
        const cells = { '0:0': pending_formula('=SUM(A2:Z1000)'), '5:5': number_cell('2') };
        expect(both_walks(1000, 26, cells, {
            edits: [{ ...at(700, 3), value: '40', writesFormula: false }],
            targets: [at(0, 0)],
        })).toEqual([{ ...at(0, 0), value: '42' }]);
        // A blank target inside the range has no formula text: the aggregate is opaque.
        expect(both_walks(1000, 26, cells, { edits: [], targets: [at(0, 0), at(900, 1)] })[0])
            .toEqual({ ...at(0, 0), error: 'unsupported function' });
    });

    it('honours merges, removed rows, and prospective rows past the source', () => {
        const cells = {
            '0:0': pending_formula('=SUM(A2:Z1200)'),
            '10:1': number_cell('3'),
            '11:1': number_cell('1000'),
            '600:2': number_cell('7'),
        };
        expect(both_walks(1000, 26, cells, {
            edits: [{ ...at(1100, 4), value: '20', writesFormula: false }],
            targets: [at(0, 0)],
            removedRows: [{ sheetIndex: 0, row: 11 }],
            prospectiveRowCounts: [1200],
        }, ['600:2'])).toEqual([{ ...at(0, 0), value: '23' }]);
    });

    it('maps populated source rows through reordered and pending rows', () => {
        const cells: Record<string, RenderedCell> = { '0:0': pending_formula('=SUM(A2:KN20)') };
        for (let row = 1; row < 50; row += 7) cells[`${row}:${(row * 37) % 300}`] = number_cell(String(row));
        const layouts = own_formula_calculation_layouts([{
            bodyStart: 1,
            rowLayout: {
                runs: [
                    { kind: 'source', start: 30, count: 20 },
                    { kind: 'pending', ids: ['p1'] },
                    { kind: 'source', start: 1, count: 29 },
                ],
                removedSourceRows: [{ start: 43, count: 1 }],
                discardedPendingRows: [],
            },
            band: ['b1'],
        }], [{ sourceRowCount: 50, columnCount: 300 }]);
        expect(layouts).toBeDefined();
        // The formula renders from implicit anchors: its top follows source
        // row 1, now prospective row 21, so the range runs from there to the
        // end. In it: source rows 1, 8, 15, 22, 29 (43 is removed). Source row
        // 36 (prospective 7) and the edit (prospective 19) sit above it.
        expect(both_walks(50, 300, cells, {
            edits: [
                { ...at(0, 0), value: '=SUM(A2:KN1048576)', writesFormula: true },
                { ...at(19, 7), value: '1000', writesFormula: false },
            ],
            targets: [at(0, 0)],
            layouts,
        })).toEqual([{ ...at(0, 0), value: '75' }]);
    });

    it('evaluates a pending formula alone in a far row of an XLSX sheet', async () => {
        const source = await XlsxDataSource.create(build_fixture_xlsx({
            sheets: [{
                name: 'Data',
                body: `<sheetData>${row(1, [cell('A1', { f: 'SUM(A2:Z40000)' })])}${
                    row(30_000, [cell('C30000', 4), cell('D30000', { f: 'C30000*10' })])}</sheetData>`,
            }],
        }));
        expect(source.populated_canonical_rows(0)).toEqual(Int32Array.from([0, 29_999]));
        expect(calculate_workbook_formulas(source, { edits: [], targets: [at(0, 0)] }))
            .toEqual([{ ...at(0, 0), value: '44' }]);
    });

    it('never walks the row list of a sheet with as many populated rows as the range spans', () => {
        // A 1M-row sheet populated throughout: SUM(A2:J1000) crosses one read
        // but must not walk the sheet's row list.
        let touched = 0;
        const populated = new Proxy({ length: 1_000_000 } as ArrayLike<number>, {
            get: (target, key) => {
                if (key === 'length') return target.length;
                touched += 1;
                return Number(key);
            },
        });
        const cells = { '0:0': pending_formula('=SUM(A2:J1000)'), '4:4': number_cell('6') };
        const source = { ...grid(1_000_000, 10, cells, { sparse: false }), populated_canonical_rows: () => populated };
        expect(calculate_workbook_formulas(source, { edits: [], targets: [at(0, 0)] }))
            .toEqual([{ ...at(0, 0), value: '6' }]);
        // Two binary searches count the rows in range; nothing walks the list.
        expect(touched).toBeLessThan(64);
    });
});
