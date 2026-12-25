import { describe, expect, it, vi } from 'vitest';
import { collect_formula_output, type FormulaCacheDependencies } from '../xlsx-formula-cache';
import {
    calculate_workbook_formula_steps,
    calculate_workbook_formulas,
    calculate_workbook_formulas_bounded,
    calculate_workbook_formulas_cooperatively,
    displayed_formula_result,
    type FormulaCalculationAddress,
} from '../formula-calculation';
import type {
    ColumnWindow,
    DataSource,
    RenderedCell,
    WorkbookMeta,
} from '../data-source/interface';

function cell(
    raw: string,
    options: Partial<RenderedCell> = {},
): RenderedCell {
    return {
        raw,
        formatted: raw,
        bold: false,
        italic: false,
        rawType: raw === '' ? 'empty' : 'number',
        ...options,
    };
}

function workbook(
    sheets: readonly {
        name: string;
        rows: (RenderedCell | null)[][];
        headerRow?: number;
        columnNames?: string[];
    }[],
): DataSource {
    const meta: WorkbookMeta = {
        hasFormatting: false,
        sheets: sheets.map((sheet) => ({
            name: sheet.name,
            rowCount: sheet.rows.length,
            sourceRowCount: sheet.rows.length,
            columnCount: Math.max(0, ...sheet.rows.map((row) => row.length)),
            merges: [],
            hasFormatting: false,
            ...(sheet.columnNames ? {
                columnNames: sheet.columnNames,
                excelFirstRowHeader: {
                    mode: 'on' as const,
                    detected: false,
                    active: true,
                    available: true,
                    sourceRow: sheet.headerRow ?? 0,
                },
            } : {}),
        })),
    };
    return {
        meta: () => meta,
        read_rows: (sheet, start, count) => ({
            startRow: start,
            rows: sheets[sheet].rows.slice(start, start + count),
        }),
        read_columns: (sheet, start, count, columns): ColumnWindow => ({
            startRow: start,
            rows: sheets[sheet].rows.slice(start, start + count)
                .map((row) => columns.map((column) => row[column] ?? null)),
        }),
        close: () => {},
    };
}

const target = (sheetIndex: number, row: number, column: number): FormulaCalculationAddress => ({
    sheetIndex, row, column,
});

describe('calculate_workbook_formulas', () => {
    it('skips disjoint grouped outputs on the first save, even with a small work budget', () => {
        const source = workbook([{ name: 'Data', rows: [[cell('3'), cell('6', { formula: '=A1*2' })]] }]);
        const cache: FormulaCacheDependencies = { onEdit: [], outputs: [] };
        // Read the bounds in reverse worksheet order.
        for (let i = 65536; i > 0; i--) collect_formula_output(cache, 'array', `D${i}:E${i}`, i - 1, 3);
        expect(cache.outputBounds).toEqual({ firstRow: 0, lastRow: 65535, firstColumn: 3, lastColumn: 4 });
        let reads = 0;
        source.meta().sheets[0].formulaCache = { ...cache, outputs: new Proxy(cache.outputs, {
            get(items, key) {
                if (key !== 'length') reads++;
                return Reflect.get(items, key);
            },
        }) };
        const steps = calculate_workbook_formula_steps(source, {
            edits: [{ ...target(0, 0, 0), value: '4', writesFormula: false }],
            targets: [target(0, 0, 1)],
        }, 32);
        let step = steps.next();
        while (!step.done) step = steps.next();
        expect(step.value).toEqual([{ ...target(0, 0, 1), value: '8' }]);
        expect(reads).toBe(0);
    });

    it('finds the edges and gaps of an odd number of out-of-order grouped outputs', () => {
        const source = workbook([{ name: 'Data', rows: [['=B6', '=SUM(A3:B4)', '=D1', '=1', '=SUM(B2:C4)'].map(
            formula => cell('0', { formula }),
        )] }]);
        const cache: FormulaCacheDependencies = { onEdit: [], outputs: [] };
        collect_formula_output(cache, 'array', 'A6:B6', 5, 0);
        collect_formula_output(cache, 'array', 'A2:A3', 1, 0);
        collect_formula_output(cache, 'array', 'D1:D2', 0, 3);
        source.meta().sheets[0].formulaCache = cache;
        const results = calculate_workbook_formulas(source, {
            edits: [], targets: [0, 1, 2, 4].map(column => target(0, 0, column)),
        });
        expect(results.slice(0, 3).map(result => result.error)).toEqual(Array(3).fill('unsupported function'));
        expect(results[3].value).toBe('0');
    });

    it('builds the grouped-output index once per snapshot and charges each visited node', () => {
        const source = workbook([{ name: 'Data', rows: [[null, cell('0', { formula: '=1' })]] }]);
        const request = { edits: [], targets: [target(0, 0, 1)] };
        const limited = () => {
            const steps = calculate_workbook_formula_steps(source, request, 8);
            let step = steps.next();
            while (!step.done) step = steps.next();
            return step.value;
        };
        const expected = [{ ...target(0, 0, 1), value: '1' }];
        expect(limited()).toEqual(expected);
        let reads = 0;
        // B1 lies between two narrow arrays. Proving it clear must visit
        // more than eight nodes, even after the index has been built.
        const outputs = Array.from({ length: 1024 }, (_, i) => ({
            firstRow: 0, lastRow: 1, get firstColumn() { reads++; return i * 2; }, lastColumn: i * 2,
        }));
        source.meta().sheets[0].formulaCache = { onEdit: [], outputs };
        // A cold build must fit in the budget before it touches the list.
        expect(limited()).toEqual([]);
        expect(reads).toBe(0);
        expect(calculate_workbook_formulas_bounded(source, request)).toEqual(expected);
        expect(reads).toBeGreaterThanOrEqual(outputs.length);
        expect(reads).toBeLessThan(outputs.length + 32);
        reads = 0;
        expect(calculate_workbook_formulas_bounded(source, request)).toEqual(expected);
        expect(reads).toBeLessThan(32);
        expect(limited()).toEqual([]);
        source.meta().sheets[0].formulaCache = { onEdit: [], outputs: [
            { firstRow: 0, lastRow: 1, firstColumn: 1, lastColumn: 1 },
        ] };
        expect(limited()[0]?.error).toBe('unsupported function');
    });

    it('leaves formulas too deep for the stack uncalculated and calculates the rest', async () => {
        // Evaluating a parenthesis takes native stack, and A1 needs ten cells'
        // worth of them at once. That used to fail the whole save; now only A1
        // goes without a result (Save leaves its cache for Excel), and B1
        // after it still calculates.
        const nested = (inner: string) => `=${'('.repeat(4_000)}${inner}${')'.repeat(4_000)}`;
        const length = 10;
        const source = workbook([{ name: 'Data', rows: Array.from({ length }, (_, row) => [
            cell('0', { formula: nested(row === length - 1 ? '1' : `A${row + 2}`), formulaResultPending: true }),
            ...(row === 0 ? [cell('0', { formula: '=2', formulaResultPending: true })] : []),
        ]) }]);
        const request = { edits: [], targets: [target(0, 0, 0), target(0, 0, 1)] };
        const expected = [{ ...target(0, 0, 1), value: '2' }];
        expect(calculate_workbook_formulas(source, request)).toEqual(expected);
        expect(calculate_workbook_formulas_bounded(source, request)).toEqual(expected);
        await expect(calculate_workbook_formulas_cooperatively(source, request, {
            isCancelled: () => false,
            yieldControl: async () => {},
        })).resolves.toEqual(expected);
        // With layouts, formulas render first, and an overflow inside the
        // renderer is still the target's, not a parse error in some cell.
        expect(calculate_workbook_formulas(source, { ...request, layouts: [{ bodyStart: 0, band: [] }] }))
            .toEqual(expected);
    });

    it('calculates a chain of formulas longer than the stack is deep', async () => {
        // Each cell in A refers to the next one down.
        const length = 20_000;
        const source = workbook([{ name: 'Data', rows: Array.from({ length }, (_, row) => [
            cell('0', { formula: row === length - 1 ? '=1' : `=A${row + 2}+1`, formulaResultPending: true }),
            ...(row === 0 ? [cell('0', { formula: '=2', formulaResultPending: true })] : []),
        ]) }]);
        const request = { edits: [], targets: [target(0, 0, 0), target(0, 0, 1)] };
        const expected = [{ ...target(0, 0, 0), value: '20000' }, { ...target(0, 0, 1), value: '2' }];
        expect(calculate_workbook_formulas(source, request)).toEqual(expected);
        expect(calculate_workbook_formulas_bounded(source, request)).toEqual(expected);
        await expect(calculate_workbook_formulas_cooperatively(source, request, {
            isCancelled: () => false,
            yieldControl: async () => {},
        })).resolves.toEqual(expected);
        expect(calculate_workbook_formulas(source, { ...request, layouts: [{ bodyStart: 0, band: [] }] }))
            .toEqual(expected);
    });

    it('calculates Header Row column ranges and row intersections', () => {
        const source = workbook([{ name: 'Data', columnNames: ['Revenue', 'Units'], rows: [
            [cell('Revenue', { rawType: 'string' }), cell('Units', { rawType: 'string' })],
            [cell('10'), cell('2'), cell('0', { formula: '=SUM([Revenue])+[@Units]' })],
            [cell('20'), cell('3')],
        ] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 1, 2)],
        })).toEqual([{ ...target(0, 1, 2), value: '32' }]);
    });

    it('resolves qualified worksheet columns and the target physical row', () => {
        const source = workbook([
            { name: 'Output', rows: [[], [cell('0', { formula: "='Sales Q1'![@Revenue]" })]] },
            { name: 'Sales Q1', columnNames: ['Revenue'], rows: [
                [cell('Revenue', { rawType: 'string' })], [cell('7')],
            ] },
        ]);

        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 1, 0)],
        })).toEqual([{ ...target(0, 1, 0), value: '7' }]);
    });

    it('resolves a qualifier only to the sheet with the same name key', () => {
        const source = workbook([
            { name: 'Output', rows: [[], [
                cell('0', { formula: "='Ｄata'![@Revenue]" }),
                cell('0', { formula: '=DATA![@Revenue]' }),
                cell('0', { formula: "='STRAßE'!A1" }),
                cell('0', { formula: "='STRASSE'!A1" }),
            ]] },
            { name: 'Data', columnNames: ['Revenue'], rows: [[cell('Revenue', { rawType: 'string' })], [cell('1')]] },
            { name: 'Ｄata', columnNames: ['Revenue'], rows: [[cell('Revenue', { rawType: 'string' })], [cell('2')]] },
            { name: 'Straße', rows: [[cell('5')]] },
        ]);
        const values = calculate_workbook_formulas(source, {
            edits: [],
            targets: [0, 1, 2, 3].map((column) => target(0, 1, column)),
        }).map((result) => result.value);
        expect(values.slice(0, 3)).toEqual(['2', '1', '5']);
        expect(values[3]).not.toBe('5');
    });

    it('matches Header Row names across Unicode normalization and case', () => {
        // `[@Café]` typed with a combining accent names the composed header.
        const source = workbook([{ name: 'Data', columnNames: ['Caf\u00e9'], rows: [
            [cell('Caf\u00e9', { rawType: 'string' })],
            [cell('4'), cell('0', { formula: '=[@Cafe\u0301]' }), cell('0', { formula: '=[@CAF\u00c9]' })],
        ] }]);
        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 1, 1), target(0, 1, 2)],
        }).map((result) => result.value)).toEqual(['4', '4']);
    });

    it('resolves both old and pending names during an unsaved column rename', () => {
        const source = workbook([{ name: 'Data', columnNames: ['Revenue', 'Formula'], rows: [
            [cell('Revenue', { rawType: 'string' }), cell('Formula', { rawType: 'string' })],
            [cell('5'), cell('0', { formula: '=SUM([Revenue])+SUM([Net Revenue])' })],
        ] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [{
                ...target(0, 0, 0),
                value: 'Net Revenue',
                writesFormula: false,
            }],
            targets: [target(0, 1, 1)],
        })).toEqual([{ ...target(0, 1, 1), value: '10' }]);
    });

    it('reports precise Header Row reference failures', () => {
        const source = workbook([{ name: 'Data', columnNames: ['Revenue', 'Revenue'], rows: [
            [cell('Revenue'), cell('Revenue'), cell('0', { formula: '=[Revenue]' })],
            [cell('1'), cell('2')],
        ] }]);
        expect(calculate_workbook_formulas(source, {
            edits: [
                { ...target(0, 0, 2), value: '=[Missing]', writesFormula: true },
                { ...target(0, 1, 0), value: '=[Revenue]', writesFormula: true },
            ],
            targets: [target(0, 0, 2), target(0, 1, 0)],
        })).toEqual([
            { ...target(0, 0, 2), error: 'unknown column' },
            { ...target(0, 1, 0), error: 'ambiguous column' },
        ]);
    });

    it('calculates arithmetic with precedence, unary operators, powers, and percentages', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('2'),
            cell('3'),
            cell('0', { formula: '=-(A1+B1*2)^2+10%' }),
        ]] }]);
        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 2)],
        })).toEqual([{ ...target(0, 0, 2), value: '64.1' }]);
    });

    it('evaluates chained powers left to right like Excel', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('0', { formula: '=2^3^2' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 0)],
        })).toEqual([{ ...target(0, 0, 0), value: '64' }]);
    });

    it('streams SUM and AVERAGE ranges and ignores blank and text cells', () => {
        const rows = Array.from({ length: 9_000 }, (_, row) => [
            row === 2 ? cell('', { rawType: 'empty' })
                : row === 3 ? cell('word', { rawType: 'string' })
                : cell('1'),
        ]);
        rows[0].push(cell('0', { formula: '=SUM(A1:A9000)' }));
        rows[1].push(cell('0', { formula: '=AVERAGE(A1:A9000)' }));
        const source = workbook([{ name: 'Sheet1', rows }]);
        const read_columns = vi.spyOn(source, 'read_columns');
        const results = calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 1), target(0, 1, 1)],
        });
        expect(results).toEqual([
            { ...target(0, 0, 1), value: '8998' },
            { ...target(0, 1, 1), value: '1' },
        ]);
        expect(read_columns.mock.calls.every(([, , count, columns]) =>
            count * columns.length <= 8_192)).toBe(true);
    });

    it('calculates an unqualified whole-row range that starts with a digit', () => {
        const source = workbook([{ name: 'Sheet1', rows: [
            [cell('0', { formula: '=SUM(2:2)' })],
            [cell('2'), cell('3')],
        ] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 0)],
        })).toEqual([{ ...target(0, 0, 0), value: '5' }]);
    });

    it('does not retain ordinary point values across a broad calculation', () => {
        const row_count = 4_096;
        let first_literal_reads = 0;
        const meta: WorkbookMeta = {
            hasFormatting: false,
            sheets: [{
                name: 'Sheet1',
                rowCount: row_count,
                sourceRowCount: row_count,
                columnCount: 2,
                merges: [],
                hasFormatting: false,
            }],
        };
        const source: DataSource = {
            meta: () => meta,
            read_rows: () => { throw new Error('formula calculation used display rows'); },
            read_columns: (_sheet, start, count, columns) => ({
                startRow: start,
                rows: Array.from({ length: count }, (_, row_offset) => {
                    const row = start + row_offset;
                    return columns.map((column) => {
                        if (column === 0) {
                            if (row === 0) first_literal_reads += 1;
                            return cell(String(row + 1));
                        }
                        return cell('0', {
                            formula: row === row_count - 1 ? '=A1' : `=A${row + 1}`,
                        });
                    });
                }),
            }),
            close: () => {},
        };

        const results = calculate_workbook_formulas(source, {
            edits: [],
            targets: Array.from({ length: row_count }, (_, row) => target(0, row, 1)),
        });

        expect(results).toHaveLength(row_count);
        expect(results.at(-1)).toEqual({ ...target(0, row_count - 1, 1), value: '1' });
        // A1 is read for the first and last target. If ordinary point values
        // leaked into the request-long formula memo, the second read would hit it.
        expect(first_literal_reads).toBe(2);
    });

    it('bounds synchronous fallback work and returns only completed results', () => {
        const row_count = 1_000_000;
        const meta: WorkbookMeta = {
            hasFormatting: false,
            sheets: [{
                name: 'Sheet1',
                rowCount: row_count,
                sourceRowCount: row_count,
                columnCount: 2,
                merges: [],
                hasFormatting: false,
            }],
        };
        const read_columns: NonNullable<DataSource['read_columns']> = vi.fn((
            _sheet: number,
            start: number,
            count: number,
            columns: readonly number[],
        ): ColumnWindow => ({
            startRow: start,
            rows: Array.from({ length: count }, (_, row_offset) => columns.map((column) => {
                const row = start + row_offset;
                if (column === 1 && row === 0) return cell('0', { formula: '=1' });
                if (column === 1 && row === 1) {
                    return cell('0', { formula: '=SUM(A1:A1000000)' });
                }
                return cell('1');
            })),
        }));
        const source: DataSource = {
            meta: () => meta,
            read_rows: () => { throw new Error('formula calculation used display rows'); },
            read_columns,
            close: () => {},
        };

        expect(calculate_workbook_formulas_bounded(source, {
            edits: [],
            targets: [target(0, 0, 1), target(0, 1, 1)],
        })).toEqual([{ ...target(0, 0, 1), value: '1' }]);

        const source_cells_read = vi.mocked(read_columns).mock.calls.reduce(
            (total, [, , count, columns]) => total + count * columns.length,
            0,
        );
        expect(source_cells_read).toBeLessThanOrEqual(262_144);
    });

    it('cancels stale range work between bounded source reads', async () => {
        const rows = Array.from({ length: 50_000 }, () => [cell('1')]);
        rows[0].push(cell('0', { formula: '=SUM(A1:A50000)' }));
        const source = workbook([{ name: 'Sheet1', rows }]);
        const read_columns = vi.spyOn(source, 'read_columns');
        let cancelled = false;

        const result = await calculate_workbook_formulas_cooperatively(source, {
            edits: [],
            targets: [target(0, 0, 1)],
        }, {
            isCancelled: () => cancelled,
            workSliceMs: 0,
            yieldControl: async () => { cancelled = true; },
        });

        expect(result).toBeUndefined();
        expect(read_columns.mock.calls.length).toBe(2);
        expect(read_columns.mock.calls[1][2] * read_columns.mock.calls[1][3].length)
            .toBeLessThanOrEqual(8_192);
    });

    it('propagates worksheet errors through arithmetic and aggregate ranges', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('#DIV/0!', { rawType: 'error' as any }),
            cell('1'),
            cell('0', { formula: '=SUM(A1:B1)' }),
            cell('0', { formula: '=AVERAGE(A1:B1)' }),
            cell('0', { formula: '=A1+1' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 2), target(0, 0, 3), target(0, 0, 4)],
        })).toEqual([
            { ...target(0, 0, 2), error: 'numeric error' },
            { ...target(0, 0, 3), error: 'numeric error' },
            { ...target(0, 0, 4), error: 'numeric error' },
        ]);
    });

    it('coerces numeric text for arithmetic but not aggregate references', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('2', { rawType: 'string' }),
            cell('0', { formula: '=A1+1' }),
            cell('0', { formula: '=SUM(A1)' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 1), target(0, 0, 2)],
        })).toEqual([
            { ...target(0, 0, 1), value: '3' },
            { ...target(0, 0, 2), value: '0' },
        ]);
    });

    it('uses the underlying numeric serial for displayed date cells', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('2024-01-15T00:00:00.000Z', {
                rawType: 'date',
                numericRaw: 45_306,
            } as any),
            cell('0', { formula: '=A1+1' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 1)],
        })).toEqual([{ ...target(0, 0, 1), value: '45307' }]);
    });

    it('coerces leading-zero numeric text in references and literals', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('0012', { rawType: 'string' }),
            cell('0', { formula: '=A1+1' }),
            cell('0', { formula: '=0012+1' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 1), target(0, 0, 2)],
        })).toEqual([
            { ...target(0, 0, 1), value: '13' },
            { ...target(0, 0, 2), value: '13' },
        ]);
    });

    it('keeps dirty leading-zero text out of aggregate references', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('', { rawType: 'string' }),
            cell('0', { formula: '=A1+1' }),
            cell('0', { formula: '=SUM(A1)' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [{ ...target(0, 0, 0), value: '0012', writesFormula: false }],
            targets: [target(0, 0, 1), target(0, 0, 2)],
        })).toEqual([
            { ...target(0, 0, 1), value: '13' },
            { ...target(0, 0, 2), value: '0' },
        ]);
    });

    it('counts a typed 16-digit integer as the number Save writes', () => {
        // 1000000000000000 has one significant digit, so Save writes a number
        // and SUM counts it. 1234567890123456 would lose a digit, so Save keeps
        // it as text and SUM skips it.
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('', { rawType: 'string' }),
            cell('', { rawType: 'string' }),
            cell('0', { formula: '=SUM(A1)' }),
            cell('0', { formula: '=SUM(B1)' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [
                { ...target(0, 0, 0), value: '1000000000000000', writesFormula: false },
                { ...target(0, 0, 1), value: '1234567890123456', writesFormula: false },
            ],
            targets: [target(0, 0, 2), target(0, 0, 3)],
        })).toEqual([
            { ...target(0, 0, 2), value: '1000000000000000' },
            { ...target(0, 0, 3), value: '0' },
        ]);
    });

    it('counts an unrounded copied number in SUM and skips digits copied as text', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('0'), cell('0'), cell('0'), cell('0', { formula: '=SUM(A1:C1)' }),
        ]] }]);
        const value = '0.3333333333333333';
        // Results are presented to the calculator's usual 15 digits.
        expect(calculate_workbook_formulas(source, {
            edits: [
                { ...target(0, 0, 0), value, valueKind: 'n', writesFormula: false },
                { ...target(0, 0, 1), value, writesFormula: false },
                { ...target(0, 0, 2), value: '1.2345', valueKind: 't', writesFormula: false },
            ],
            targets: [target(0, 0, 3)],
        })).toEqual([{ ...target(0, 0, 3), value: '0.333333333333333' }]);
    });

    it('treats a rich numeric edit as text when the writer will use inlineStr', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('12', { rawType: 'number' }),
            cell('12', { formula: '=SUM(A1)' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [{
                ...target(0, 0, 0),
                value: '12',
                writesFormula: false,
                runs: [{ text: '12', style: { bold: true } }],
            }],
            targets: [target(0, 0, 1)],
        })).toEqual([{ ...target(0, 0, 1), value: '0' }]);
    });

    it('treats formula-shaped rich text as text for recursive dependents', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('old', { rawType: 'string' }),
            cell('0', { formula: '=SUM(A1)' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [{
                ...target(0, 0, 0),
                value: '=1+1',
                writesFormula: false,
                runs: [{ text: '=1+1', style: { bold: true } }],
            }],
            targets: [target(0, 0, 1)],
        })).toEqual([{ ...target(0, 0, 1), value: '0' }]);
    });

    it('uses the saved serial semantics for dirty ISO date values', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('2024-01-15T00:00:00.000Z', {
                rawType: 'date',
                numericRaw: 45_306,
                numberFormat: { code: 'm/d/yyyy' },
            }),
            cell('0', { formula: '=A1+1' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [{ ...target(0, 0, 0), value: '2024-01-16', writesFormula: false }],
            targets: [target(0, 0, 1)],
        })).toEqual([{ ...target(0, 0, 1), value: '45308' }]);
    });

    it('reads a number typed into a Text-formatted cell as text, as the saved file will hold it', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('X', { rawType: 'string', numberFormat: { code: '@' } }),
            cell('0', { formula: '=SUM(A1:A1)' }),
        ]] }]);
        expect(calculate_workbook_formulas(source, {
            edits: [{ ...target(0, 0, 0), value: '5', writesFormula: false }],
            targets: [target(0, 0, 1)],
        })).toEqual([{ ...target(0, 0, 1), value: '0' }]);
    });

    it('fills the day a date format leaves out from the edited cell\'s date', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('2023-06-15T00:00:00.000Z', {
                rawType: 'date',
                numericRaw: 45_092,
                numberFormat: { code: 'mmm-yy' },
            }),
            cell('0', { formula: '=A1' }),
        ]] }]);
        const result = (value: string) => calculate_workbook_formulas(source, {
            edits: [{ ...target(0, 0, 0), value, writesFormula: false }],
            targets: [target(0, 0, 1)],
        });

        expect(result('Jun-23')).toEqual([{ ...target(0, 0, 1), value: '45092' }]);
        expect(result('Jul-23')).toEqual([{ ...target(0, 0, 1), value: '45122' }]);
    });

    it('infers the 1904 epoch for dirty native ISO date cells without a style', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('2024-01-15T00:00:00.000Z', {
                rawType: 'date',
                numericRaw: 43_844,
                xlsxIsoDate: true,
            }),
            cell('0', { formula: '=A1+1' }),
        ]] }]);

        expect(calculate_workbook_formulas(source, {
            edits: [{ ...target(0, 0, 0), value: '2024-01-16', writesFormula: false }],
            targets: [target(0, 0, 1)],
        })).toEqual([{ ...target(0, 0, 1), value: '43846' }]);
    });

    it('uses dirty values and recalculates recursively across quoted sheets', () => {
        const source = workbook([
            { name: "People's data", rows: [[cell('2')], [cell('4')]] },
            { name: 'Inventory', rows: [[
                cell('6', { formula: "=SUM('People''s data'!A1:A2)" }),
                cell('9', { formula: "=AVERAGE('People''s data'!A1:A2)+A1" }),
            ]] },
        ]);
        expect(calculate_workbook_formulas(source, {
            edits: [{ ...target(0, 0, 0), value: '5', writesFormula: false }],
            targets: [target(1, 0, 0), target(1, 0, 1)],
        })).toEqual([
            { ...target(1, 0, 0), value: '9' },
            { ...target(1, 0, 1), value: '13.5' },
        ]);
    });

    it('calculates a newly entered formula', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[cell('4'), cell('literal', {
            rawType: 'string',
        })]] }]);
        expect(calculate_workbook_formulas(source, {
            edits: [{ ...target(0, 0, 1), value: '=A1/2', writesFormula: true }],
            targets: [target(0, 0, 1)],
        })).toEqual([{ ...target(0, 0, 1), value: '2' }]);
    });

    it('reads formula coordinates through the canonical row capability', () => {
        const source = workbook([{ name: 'Sheet1', rows: [
            [cell('2')],
            [cell('0'), cell('6', { formula: '=A1*3' })],
        ] }]);
        source.read_canonical_columns = source.read_columns;
        source.read_columns = (_sheet, start, count, columns) => ({
            startRow: start,
            rows: Array.from({ length: count }, () => columns.map(() => cell('99'))),
        });
        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 1, 1)],
        })).toEqual([{ ...target(0, 1, 1), value: '6' }]);
    });

    it('ignores header, sort, filter, and hidden-view projections when resolving A1 rows', () => {
        const source = workbook([{ name: 'Sheet1', rows: [
            [cell('Header', { rawType: 'string' })],
            [cell('10'), cell('100', { formula: '=SUM(A2:A5)' })],
            [cell('20')],
            [cell('30')],
            [cell('40')],
        ] }]);
        const canonical_read = source.read_columns!.bind(source);
        source.read_canonical_columns = canonical_read;
        source.read_columns = vi.fn(() => {
            throw new Error('formula calculation entered display-row space');
        });
        Object.assign(source.meta().sheets[0], {
            // The displayed view has promoted row 1, filtered out two rows, and
            // sorted the survivors. Formula coordinates still span all five
            // physical rows; hidden columns are likewise absent only from the UI.
            rowCount: 2,
            excelFirstRowHeader: {
                mode: 'on',
                detected: false,
                active: true,
                available: true,
                sourceRow: 0,
            },
        });

        expect(calculate_workbook_formulas(source, {
            // Excel row 3 is not in the displayed projection, but A3 still
            // resolves to it and sees its canonical dirty value.
            edits: [{ ...target(0, 2, 0), value: '200', writesFormula: false }],
            targets: [target(0, 1, 1)],
        })).toEqual([{ ...target(0, 1, 1), value: '280' }]);
        expect(source.read_columns).not.toHaveBeenCalled();
    });

    it.each([
        ['=MEDIAN(A1:A2)', 'unsupported function'],
        ['=SUM(A1:A2', 'parse error'],
        ['=1/0', 'numeric error'],
        // Excel gives #NUM! for 0^0 where JavaScript gives 1.
        ['=0^0', 'numeric error'],
        ['=(A1-1)^(A1-1)', 'numeric error'],
        // What a formula becomes when a row or column it named is deleted.
        ['=#REF!*A1', 'invalid reference'],
        ['=SUM(Sheet1!#REF!)', 'invalid reference'],
        ['=MEDIAN(#REF!)', 'invalid reference'],
    ] as const)('reports %s as a %s', (formula, error) => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('1'),
            cell('0', { formula }),
        ]] }]);
        const [result] = calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 1)],
        });
        expect(result).toEqual({ ...target(0, 0, 1), error });
        expect(displayed_formula_result(result)).toBe(`?? (${error})`);
    });

    it('reports cycles and carries the reason into dependents', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('0', { formula: '=B1+1' }),
            cell('0', { formula: '=A1+1' }),
            cell('0', { formula: '=A1+2' }),
        ]] }]);
        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 0), target(0, 0, 1), target(0, 0, 2)],
        })).toEqual([
            { ...target(0, 0, 0), error: 'cycle' },
            { ...target(0, 0, 1), error: 'cycle' },
            { ...target(0, 0, 2), error: 'cycle' },
        ]);
    });

    it('carries an unsupported-function reason into recursive dependents', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('0', { formula: '=MEDIAN(D1:D2)' }),
            cell('0', { formula: '=A1+1' }),
            cell('0', { formula: '=B1+1' }),
            cell('1'),
        ], [cell(''), cell(''), cell(''), cell('2')]] }]);
        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 0), target(0, 0, 1), target(0, 0, 2)],
        })).toEqual([
            { ...target(0, 0, 0), error: 'unsupported function' },
            { ...target(0, 0, 1), error: 'unsupported function' },
            { ...target(0, 0, 2), error: 'unsupported function' },
        ]);
    });

    it('calculates a referenced formula whose cached result is missing', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('', { formula: '=2+3', formulaResultPending: true }),
            cell('', { formula: '=A1*4', formulaResultPending: true }),
        ]] }]);
        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 1)],
        })).toEqual([{ ...target(0, 0, 1), value: '20' }]);
    });

    it('treats valid references beyond the used worksheet rectangle as blank', () => {
        const source = workbook([{ name: 'Sheet1', rows: [[
            cell('0', { formula: '=Z100+1' }),
            cell('0', { formula: '=SUM(Y90:Z100)' }),
            cell('0', { formula: '=AVERAGE(Y90:Z100)' }),
        ]] }]);
        expect(calculate_workbook_formulas(source, {
            edits: [],
            targets: [target(0, 0, 0), target(0, 0, 1), target(0, 0, 2)],
        })).toEqual([
            { ...target(0, 0, 0), value: '1' },
            { ...target(0, 0, 1), value: '0' },
            { ...target(0, 0, 2), error: 'numeric error' },
        ]);
    });

    it('calculates formulas in provisional appended rows against the prospective extent', () => {
        const source = workbook([{ name: 'Data', columnNames: ['Value', 'Total'], rows: [
            [cell('Value', { rawType: 'string' }), cell('Total', { rawType: 'string' })],
            [cell('7')],
        ] }]);
        expect(calculate_workbook_formulas(source, {
            prospectiveRowCounts: [3],
            edits: [
                { ...target(0, 2, 0), value: '5', writesFormula: false },
                { ...target(0, 2, 1), value: '=SUM([Value])', writesFormula: true },
            ],
            targets: [target(0, 2, 1)],
        })).toEqual([{ ...target(0, 2, 1), value: '12' }]);
    });

    it('reads a removed physical suffix as blank when a provisional row replaces it', () => {
        const source = workbook([{ name: 'Data', columnNames: ['Value', 'Total'], rows: [
            [cell('Value', { rawType: 'string' }), cell('Total', { rawType: 'string' })],
            [cell('7')],
            [cell('100')],
        ] }]);
        expect(calculate_workbook_formulas(source, {
            prospectiveRowCounts: [3],
            removedRows: [{ sheetIndex: 0, row: 2 }],
            edits: [
                { ...target(0, 2, 1), value: '=SUM([Value])', writesFormula: true },
            ],
            targets: [target(0, 2, 1)],
        })).toEqual([{ ...target(0, 2, 1), value: '7' }]);
    });
});
