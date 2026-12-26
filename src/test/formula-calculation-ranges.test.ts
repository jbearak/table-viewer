// Columns of running totals, averages so far and shares of a total: formulas
// whose ranges overlap share what they read, and nothing else about their
// results changes. Work is counted in cells read, never in time.
import { describe, expect, it } from 'vitest';
import type { ColumnWindow, DataSource, RenderedCell, WorkbookMeta } from '../data-source/interface';
import { build_source_from_buffer } from '../data-source/from-buffer';
import {
    calculate_workbook_formula_steps,
    calculate_workbook_formulas,
    calculate_workbook_formulas_bounded,
    output_visit_budget,
    type FormulaCalculationAddress,
    type FormulaCalculationRequest,
    type FormulaCalculationResult,
} from '../formula-calculation';
import { FormulaRangeMemo } from '../formula-range-memo';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';

type Cell = number | string | null;

/** Cells in A1 order: a number, a formula or text, `#N/A`, or nothing. */
function rendered(value: Cell | undefined): RenderedCell | null {
    if (value === null || value === undefined) return null;
    const shared = { raw: String(value), formatted: String(value), bold: false, italic: false };
    if (typeof value === 'number') return { ...shared, rawType: 'number', numericRaw: value };
    if (value === '#N/A') return { ...shared, rawType: 'error' };
    if (!value.startsWith('=')) return { ...shared, rawType: 'string' };
    return { ...shared, raw: '0', formatted: '0', rawType: 'number', formula: value, formulaResultPending: true };
}

function workbook(...sheets: readonly (readonly (readonly Cell[])[])[]): { source: DataSource; cells_read: () => number } {
    let cells = 0;
    const meta: WorkbookMeta = {
        hasFormatting: false,
        sheets: sheets.map((rows, index) => ({
            name: index === 0 ? 'Data' : `Sheet${index + 1}`,
            rowCount: rows.length,
            sourceRowCount: rows.length,
            columnCount: Math.max(...rows.map((row) => row.length)),
            merges: [],
            hasFormatting: false,
        })),
    };
    return {
        cells_read: () => cells,
        source: {
            meta: () => meta,
            read_rows: () => { throw new Error('formula calculation used display rows'); },
            read_columns: (sheet, start, count, columns): ColumnWindow => {
                const rows = sheets[sheet].slice(start, start + count);
                cells += rows.length * columns.length;
                return { startRow: start, rows: rows.map((row) => columns.map((column) => rendered(row[column]))) };
            },
            populated_canonical_rows: (sheet) => sheets[sheet].flatMap((row, index) =>
                row.some((value) => value !== null) ? [index] : []),
            close: () => {},
        },
    };
}

const target = (row: number, column: number, sheetIndex = 0): FormulaCalculationAddress => ({ sheetIndex, row, column });

const column_name = (column: number): string =>
    (column >= 26 ? String.fromCharCode(64 + Math.floor(column / 26)) : '') + String.fromCharCode(65 + column % 26);

const values = (results: readonly FormulaCalculationResult[]) => results.map((result) => result.value ?? result.error);

function with_budget(source: DataSource, request: FormulaCalculationRequest, max_work: number) {
    const steps = calculate_workbook_formula_steps(source, request, max_work);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return values(step.value);
}

/** Decimals whose sum depends on the order they are added in. */
const amount = (row: number): number => [0.1, 1e15, -3.3, 7 / 3, -1e15, 0.7][row % 6] + row / 7;

/** What Excel shows of a sum, average or quotient. */
const shown = (value: number): string => String(Number(value.toPrecision(15)));

const ROWS = 1_500;
const last = ROWS + 1;

describe('formulas whose ranges overlap', () => {
    const totals = (from: number, to: number, of = amount): number => {
        let total = 0;
        for (let row = from; row <= to; row += 1) total += of(row);
        return total;
    };
    // Row 1 is a header, amounts are in A2:A1501, twice as much in B.
    it.each<[string, (row: number) => string, (row: number) => number]>([
        ['running totals', (row) => `=SUM($A$2:A${row})`, (row) => totals(2, row)],
        ['shares of a total', (row) => `=A${row}/SUM($A$2:$A$${last})`, (row) => amount(row) / totals(2, last)],
        ['averages so far', (row) => `=AVERAGE(A$2:A${row})`, (row) => totals(2, row) / (row - 1)],
        ['running shares', (row) => `=SUM($A$2:A${row})/SUM($A$2:$A$${last})`, (row) => totals(2, row) / totals(2, last)],
        ['totals still to come', (row) => `=SUM(A${row}:A$${last})`, (row) => totals(row, last)],
        ['running totals begun with a number', (row) => `=SUM(0.1,A$2:A${row})`, (row) => {
            let total = 0.1;
            for (let index = 2; index <= row; index += 1) total += amount(index);
            return total;
        }],
        ['running totals of two columns', (row) => `=SUM($A$2:B${row})`, (row) => {
            // Added row by row, not column by column.
            let total = 0;
            for (let index = 2; index <= row; index += 1) {
                total += amount(index);
                total += amount(index) * 2;
            }
            return total;
        }],
        ['running totals of another worksheet', (row) => `=SUM(Sheet2!$A$2:A${row})`, (row) => totals(2, row)],
    ])('reads each cell once for a column of %s', (_name, formula, expected) => {
        const rows: Cell[][] = [['Amount', 'Twice', 'Result']];
        for (let row = 2; row <= last; row += 1) rows.push([amount(row), amount(row) * 2, formula(row)]);
        const { source, cells_read } = workbook(rows, rows);
        const targets = Array.from({ length: ROWS }, (_, index) => target(index + 1, 2));
        const results = calculate_workbook_formulas(source, { edits: [], targets });
        expect(values(results)).toEqual(targets.map(({ row }) => shown(expected(row + 1))));
        // The amounts, the formulas, and a few short ranges read on their own.
        // Reading every range afresh was over a million cells.
        expect(cells_read()).toBeLessThan(ROWS * 6);
    });

    it('reads each cell once for ranges over formulas, and for ranges with blank rows between', () => {
        // B: running totals of A. C: running totals of B, itself calculated.
        // Rows 5,000 to 9,000 are blank, so ranges past them skip rows.
        const rows: Cell[][] = Array.from({ length: 10_000 }, (_, index) => index >= 5_000 && index < 9_000
            ? [null, null, null]
            : [index % 9 - 3.5, `=SUM(A$1:A${index + 1})/1000`, `=SUM(B$1:B${index + 1})`]);
        const { source, cells_read } = workbook(rows);
        const targets = rows.flatMap((row, index) => row[0] === null ? [] : [target(index, 2)]);
        const results = calculate_workbook_formulas(source, { edits: [], targets });
        let b = 0;
        let c = 0;
        expect(values(results)).toEqual(targets.map(({ row }) => {
            b += rows[row][0] as number;
            c += b / 1000;
            return shown(c);
        }));
        expect(cells_read()).toBeLessThan(6_000 * 6);
    });

    it('gives each formula the same result whatever was calculated before it', () => {
        const rows: Cell[][] = Array.from({ length: 300 }, (_, index) => [
            index % 7 === 3 ? 'text' : index % 11 === 5 ? null : amount(index),
            index % 2 === 0 ? `=SUM(A$1:A${index + 1})` : `=AVERAGE(A${index + 1}:A$300)`,
        ]);
        const targets = rows.map((_, index) => target(index, 1));
        const alone = targets.flatMap((one) => values(calculate_workbook_formulas(workbook(rows).source, { edits: [], targets: [one] })));
        const together = (order: readonly FormulaCalculationAddress[]) => {
            const results = calculate_workbook_formulas(workbook(rows).source, { edits: [], targets: order });
            return values([...results].sort((a, b) => a.row - b.row));
        };
        expect(together(targets)).toEqual(alone);
        expect(together([...targets].reverse())).toEqual(alone);
        expect(together([...targets].sort((a, b) => a.row * 97 % 300 - b.row * 97 % 300))).toEqual(alone);
    });

    it('adds a shared range to what a sum already holds', () => {
        const rows: Cell[][] = Array.from({ length: 50 }, (_, index) => [1, index === 0 ? '=SUM(A1:A50)' : index === 1 ? '=SUM(5,A1:A50)' : null]);
        const results = calculate_workbook_formulas(workbook(rows).source, { edits: [], targets: [target(0, 1), target(1, 1)] });
        expect(values(results)).toEqual(['50', '55']);
    });

    it('uses edited cells, and stops every range at the first error it reaches', () => {
        const rows: Cell[][] = Array.from({ length: 200 }, (_, index) => [index === 120 ? '#N/A' : 1, `=SUM(A$1:A${index + 1})`]);
        const { source, cells_read } = workbook(rows);
        const results = calculate_workbook_formulas(source, {
            edits: [{ ...target(4, 0), value: '10', writesFormula: false }, { ...target(150, 0), value: '=1/0', writesFormula: true }],
            targets: rows.map((_, index) => target(index, 1)),
        });
        expect(values(results)).toEqual(rows.map((_, index) => index >= 120 ? 'numeric error' : String(index + (index >= 4 ? 10 : 1))));
        expect(cells_read()).toBeLessThan(200 * 6);
    });

    it('adds up to the error before deciding which failure a sum shows', () => {
        // Overflowing before the error ends the formula early, which reads as
        // a parse error; otherwise the sum shows the error it stopped at. The
        // second sum takes both the part before the error and the error itself
        // from the first.
        const failures = (big: number) => {
            const rows: Cell[][] = Array.from({ length: 80 }, (_, index) => [
                index < 40 ? big : index === 60 ? '#N/A' : 1,
                index < 2 ? '=SUM(A$1:A80)' : null,
            ]);
            return values(calculate_workbook_formulas(workbook(rows).source, { edits: [], targets: [target(0, 1), target(1, 1)] }));
        };
        expect(failures(1e308)).toEqual(['parse error', 'parse error']);
        expect(failures(1)).toEqual(['numeric error', 'numeric error']);
    });

    it("doesn't take a cell still being followed for one in a cycle", () => {
        // A40 fails by itself, but on the way there A41 sums a range holding
        // A40 and finds a cycle. A later sum over A40 shows A40's own error.
        const rows: Cell[][] = Array.from({ length: 80 }, (_, index) => [index, null]);
        rows[39][0] = '=1/0+A41';
        rows[40][0] = '=SUM(A1:A40)';
        rows[0][1] = '=SUM(A1:A79)';
        const results = calculate_workbook_formulas(workbook(rows).source, {
            edits: [], targets: [target(39, 0), target(40, 0), target(0, 1)],
        });
        expect(values(results)).toEqual(['numeric error', 'cycle', 'numeric error']);
    });

    it('charges a shared cell like one read again, so a save stops at the same formula', () => {
        const rows: Cell[][] = Array.from({ length: 1_000 }, (_, index) => [1, `=SUM(A$1:A${index + 1})`]);
        const request = { edits: [], targets: rows.map((_, index) => target(index, 1)) };
        let charged = 0;
        const affordable = rows.findIndex((row, index) => {
            charged += 1 + String(row[1]).length + index + 1;
            return charged > 262_144;
        });
        const { source, cells_read } = workbook(rows);
        expect(calculate_workbook_formulas_bounded(source, request)).toHaveLength(affordable);
        expect(affordable).toBeLessThan(1_000);
        expect(cells_read()).toBeLessThan(affordable * 6);
    });

    it('can be stopped every 8,192 cells while it adds up cells it already has', () => {
        const rows: Cell[][] = Array.from({ length: 100_000 }, (_, index) => [1, index < 2 ? `=SUM(A${index + 1}:A100000)` : null]);
        const steps = (count: number): number => {
            const run = calculate_workbook_formula_steps(workbook(rows).source, {
                edits: [], targets: [target(0, 1), target(1, 1)].slice(0, count),
            });
            let taken = 0;
            while (!run.next().done) taken += 1;
            return taken;
        };
        expect(steps(2) - steps(1)).toBeGreaterThanOrEqual(100_000 / 8_192);
    });
});

describe('long chains of formulas', () => {
    const chain = (length: number, last_formula = '=1'): Cell[][] =>
        Array.from({ length }, (_, index) => [index === length - 1 ? last_formula : `=A${index + 2}+1`]);

    it('calculates a chain from its far end, evaluating each formula once', () => {
        const rows = chain(30_000);
        const { source, cells_read } = workbook(rows);
        const results = calculate_workbook_formulas(source, { edits: [], targets: rows.map((_, index) => target(index, 0)) });
        expect(values(results)).toEqual(rows.map((_, index) => String(30_000 - index)));
        // The outer formulas are dropped to save memory, and run a second time.
        expect(cells_read()).toBeLessThan(30_000 * 3);
    });

    it('finds a long cycle at the same formula as a short one', () => {
        // Each names the next and the last names the first. The middle one
        // has an error of its own to its left, which it passes on instead.
        const ring = (length: number): string[] => {
            const rows = chain(length, '=A1');
            rows[length / 2] = [`=1/0+A${length / 2 + 2}`];
            return values(calculate_workbook_formulas(workbook(rows).source, {
                edits: [], targets: rows.map((_, index) => target(index, 0)),
            }));
        };
        for (const length of [20, 400, 5_000]) {
            expect(ring(length)).toEqual(Array.from({ length }, (_, index) => index <= length / 2 ? 'numeric error' : 'cycle'));
        }
    });

    it('charges a chain for each formula once, however deep it is', () => {
        // The outer formulas of the longer one are run a second time.
        for (const length of [400, 20_000]) {
            const rows = chain(length);
            const { source } = workbook(rows);
            const request = { edits: [], targets: [target(0, 0)] };
            const charge = rows.reduce((sum, [formula]) => sum + 1 + String(formula).length, 0);
            expect(with_budget(source, request, charge)).toEqual([String(length)]);
            expect(with_budget(source, request, charge - 1)).toEqual([]);
        }
    });

    /** Rows whose cells each add one to the cell on their left, and a first worksheet that totals the last column. */
    const wide_model = (row_count: number, width: number) => {
        const rows = Array.from({ length: row_count }, (_, row): Cell[] => Array.from({ length: width }, (_, column) =>
            column === 0 ? row : `=${column_name(column - 1)}${row + 1}+1`));
        const targets = rows.flatMap((_, row) => Array.from({ length: width - 1 }, (_, column) => target(row, column + 1, 1)));
        const total = `=SUM(Sheet2!${column_name(width - 1)}1:${column_name(width - 1)}${row_count})`;
        return {
            ...workbook([[total]], rows),
            request: { edits: [], targets: [target(0, 0), ...targets] },
            expected: [
                String(row_count * (row_count - 1) / 2 + row_count * (width - 1)),
                ...targets.map(({ row, column }) => String(row + column)),
            ],
        };
    };

    it('finishes a total of wide rows within the budget of a save', () => {
        const { source, request, expected } = wide_model(400, 72);
        expect(expected).toHaveLength(28_401);
        expect(values(calculate_workbook_formulas_bounded(source, request))).toEqual(expected);
    });

    it('evaluates each formula of a wide model once, however many rows it has', () => {
        // Each row nests deeper than one stack holds, inside the total's range.
        const { source, request, expected, cells_read } = wide_model(1_000, 140);
        expect(values(calculate_workbook_formulas(source, request))).toEqual(expected);
        expect(cells_read()).toBeLessThan(1_000 * 140 * 1.5);
    });

    it('calculates the rest of a save after a chain too long for its budget', () => {
        const rows = chain(40_000).map((row, index): Cell[] => [...row, index < 200 ? '=2*3' : null]);
        const rest = [...Array.from({ length: 60 }, (_, index) => target(index, 1)), target(39_990, 0)];
        const results = calculate_workbook_formulas_bounded(workbook(rows).source, { edits: [], targets: [target(0, 0), ...rest] });
        expect(values(results)).toEqual([...rest.slice(1).map(() => '6'), '10']);
        const over = chain(28_000);
        const charge = over.reduce((sum, [formula]) => sum + 1 + String(formula).length, 0);
        expect(with_budget(workbook(over).source, { edits: [], targets: [target(0, 0), target(27_990, 0)] }, charge - 30)).toEqual(['10']);
    });

    it('calculates every other formula of a save, though a deep one before them uses up its budget', () => {
        const length = 200;
        const rows = Array.from({ length: 3_000 }, (_, index): Cell[] => [
            index < length ? `=A${index + 2}+1` : index === length ? '=SUM(C1:C3000)' : null,
            index < 100 ? '=2*3' : null, 1,
        ]);
        const others = Array.from({ length: 100 }, (_, index) => target(index, 1));
        const results = with_budget(workbook(rows).source, { edits: [], targets: [target(0, 0), ...others] }, 4_000);
        expect(results).toEqual(others.map(() => '6'));
    });

    it('keeps the error a loop showed before the budget ran out', () => {
        // The chain enters the loop at B2, where B1 closes it. Without the chain it would be entered at B1.
        const rows = Array.from({ length: 3_000 }, (_, index): Cell[] => [
            index < 299 ? `=A${index + 2}+1` : index === 299 ? '=B2+1' : null,
            ['=B2', '=D1+B1', '=B1', '=SUM(C1:C2400)', '=B1', '=SUM(C1:C3000)'][index] ?? null, 1, index === 0 ? '=#REF!' : null,
        ]);
        const steps = calculate_workbook_formula_steps(workbook(rows).source, {
            edits: [], targets: [target(0, 0), ...Array.from({ length: 6 }, (_, row) => target(row, 1))],
        }, 4_000);
        let step = steps.next();
        while (!step.done) step = steps.next();
        // It ran out at the first sum, and in the last pass, without the chain, at the second one.
        expect(step.value.map(({ row, column, value, error }) => [row, column, value ?? error])).toEqual([
            [0, 0, 'invalid reference'], [0, 1, 'cycle'], [1, 1, 'invalid reference'], [2, 1, 'cycle'], [3, 1, '2400'], [4, 1, 'cycle'],
        ]);
    });

    it('keeps the other results when a deep formula of a loop uses up the budget', () => {
        // B1 reads itself, and then a chain that overflows the native stack: plain recursion skips it, and A1 with it.
        const others = Array.from({ length: 200 }, (_, index) => target(index, 3));
        const rows = Array.from({ length: 20_000 }, (_, index): Cell[] => [
            index === 0 ? '=B1+SUM(E1:E20000)' : null, index === 0 ? '=B1+C1' : null,
            index < 5_000 ? `=C${index + 2}+1` : null, index < others.length ? '=E1*3' : null, 2,
        ]);
        const results = with_budget(workbook(rows).source, { edits: [], targets: [target(0, 0), ...others] }, 50_000);
        expect(results).toEqual(others.map(() => '6'));
    });

    it.each([
        ['fits the native stack', 300, 200, 9_000, 10_000, 30],
        ['overflows it', 20_000, 1, 20_000, 200_000, 300],
    ])('keeps the other results when a deep formula uses up the budget and its chain %s', (_, length, chain_targets, summed, budget, others_deep) => {
        const others = Array.from({ length: 200 }, (_, index) => target(index + 1, 1));
        const rows = Array.from({ length: Math.max(length, summed) }, (_, index): Cell[] => [
            index < length ? `=A${index + 2}+1` : null,
            index === 0 ? `=A1+SUM(C1:C${summed})` : index <= others.length ? `=A${length - others_deep + 1}` : null, 1,
        ]);
        const chain = Array.from({ length: chain_targets }, (_, index) => target(index, 0));
        const results = with_budget(workbook(rows).source, { edits: [], targets: [target(0, 1), ...chain, ...others] }, budget);
        // The total takes more than the budget. What was finished for it is kept.
        expect(results).toEqual([...chain.map(({ row }) => String(length - row)), ...others.map(() => String(others_deep))]);
    });

    it('calculates a chain through parentheses, which take stack too', () => {
        const rows = chain(3_000).map(([formula]) => [`=${'('.repeat(20)}${String(formula).slice(1)}${')'.repeat(20)}`]);
        const results = calculate_workbook_formulas(workbook(rows).source, { edits: [], targets: [target(0, 0)] });
        expect(values(results)).toEqual(['3000']);
    });
});

describe('formulas too deep for the native stack', () => {
    it('follows a chain to one that cannot be calculated once, however many formulas wait for it', () => {
        const length = 10_000;
        const rows = Array.from({ length }, (_, index): Cell[] => [
            index === length - 1 ? `=${'('.repeat(4_000)}1${')'.repeat(4_000)}` : `=A${index + 2}+1`, index === 0 ? '=2*3' : null,
        ]);
        const { source, cells_read } = workbook(rows);
        const results = calculate_workbook_formulas(source, {
            edits: [], targets: [...Array.from({ length: 200 }, (_, index) => target(index, 0)), target(0, 1), target(length - 1, 0)],
        });
        expect(results).toEqual([{ ...target(0, 1), value: '6' }]);
        // Its outer formulas are run a second time, as any long chain's are.
        expect(cells_read()).toBeLessThan(length * 3);
    });

    it('calculates a formula that fits a stack of its own, though it overflowed one it shared', () => {
        let shown = 0;
        for (const levels of [500, 550, 600, 650, 700]) {
            const deep = `=${'('.repeat(levels)}1${')'.repeat(levels)}`;
            const readers = Array.from({ length: 300 }, (_, index) => target(index, 1));
            const calculated = (first: readonly FormulaCalculationAddress[], chain: (index: number) => Cell) => {
                const rows = readers.map((_, index): Cell[] => [index === 127 ? deep : index < 127 ? chain(index) : null, '=A128+1']);
                return values(calculate_workbook_formulas_bounded(workbook(rows).source, { edits: [], targets: [...first, ...readers] }));
            };
            const alone = calculated([], () => null);
            // How deep fits depends on the machine, and grows as the calculator is compiled.
            if (alone.length < readers.length) continue;
            shown += 1;
            // 127 formulas before it leave it less stack.
            expect(calculated([target(0, 0)], (index) => `=A${index + 2}+1`)).toEqual(['128', ...alone]);
        }
        expect(shown).toBeGreaterThan(0);
    });

    it("leaves what a deep chain used of a caller's budget used", async () => {
        const remaining = async (length: number): Promise<number> => {
            // Reading the amounts asks which array formulas write beside them, which the budget pays for.
            const source = await build_source_from_buffer(build_fixture_xlsx({ sheets: [{
                name: 'Data',
                body: `<sheetData>${Array.from({ length }, (_, index) => row(index + 1, [
                    cell(`A${index + 1}`, { f: index === length - 1 ? 'SUM(D1:D100)' : `A${index + 2}+SUM(D1:D100)` }),
                    ...(index === 0 ? ['<c r="C1"><f t="array" ref="C1:C100">D1:D100*2</f><v>2</v></c>'] : []),
                    ...(index < 100 ? [cell(`D${index + 1}`, 1)] : []),
                    ...(index === 0 ? ['<c r="E1"><f t="array" ref="E1:E100">D1:D100*3</f><v>3</v></c>'] : []),
                ])).join('')}</sheetData>`,
            }] }), 'budget.xlsx');
            const budget = output_visit_budget();
            const steps = calculate_workbook_formula_steps(source, { edits: [], targets: [target(0, 0)] }, undefined, budget);
            let step = steps.next();
            while (!step.done) step = steps.next();
            expect(values(step.value)).toEqual([String(length * 100)]);
            return budget.remaining;
        };
        const start = output_visit_budget().remaining;
        const shallow = start - await remaining(100);
        expect(shallow).toBeGreaterThan(0);
        // 150 formulas need a second stack; each one more costs the same.
        expect((start - await remaining(150)) / 150).toBeCloseTo(shallow / 100, 0);
    });
});

describe('FormulaRangeMemo', () => {
    const column = { sheetIndex: 0, firstColumn: 0, lastColumn: 0 };

    it('holds at most two million cells, then starts over', () => {
        const memo = new FormulaRangeMemo<string>();
        for (let block = 0; block < 2_048; block += 1) memo.keep(0, block * 1_024, 0, block);
        const sum = { total: 0, count: 0 };
        expect(memo.add(column, 0, 1, sum)).toBe(1);
        memo.keep(0, 2_048 * 1_024, 0, 7);
        expect(memo.add(column, 0, 1, sum)).toBe(0);
        expect(memo.add(column, 2_048 * 1_024, 2_048 * 1_024 + 1, sum)).toBe(2_048 * 1_024 + 1);
        expect(sum).toEqual({ total: 7, count: 2 });
    });

    it('adds a row whole or not at all, and up to the cell that stops it', () => {
        const memo = new FormulaRangeMemo<string>();
        const wide = { sheetIndex: 0, firstColumn: 0, lastColumn: 2 };
        [1, undefined, 2].forEach((value, index) => memo.keep(0, 0, index, value));
        [10, 20].forEach((value, index) => memo.keep(0, 1, index, value));
        [100, 'stopped'].forEach((value, index) => memo.keep(0, 2, index, value));
        const sum = { total: 0, count: 0 };
        expect(memo.add(wide, 0, 3, sum)).toBe(1);
        expect(sum).toEqual({ total: 3, count: 2 });
        expect(memo.next_kept_row(wide, 1, 3)).toBe(2);
        expect(memo.add(wide, 2, 3, sum)).toBe('stopped');
        expect(sum).toEqual({ total: 103, count: 3 });
    });

    it('keeps a running total and a grand total with the same start apart', () => {
        const memo = new FormulaRangeMemo<string>();
        const finished = (lastRow: number) => ({ lastRow, lastRead: 0, total: lastRow, count: lastRow });
        memo.finish('A1', undefined, finished(100));
        memo.finish('A1', memo.longest_finished('A1', 5), finished(5));
        for (let row = 6; row < 50; row += 1) memo.finish('A1', memo.longest_finished('A1', row), finished(row));
        expect(memo.longest_finished('A1', 50)?.lastRow).toBe(49);
        expect(memo.longest_finished('A1', 100)?.lastRow).toBe(100);
        expect(memo.longest_finished('A1', 4)).toBeUndefined();
    });
});
