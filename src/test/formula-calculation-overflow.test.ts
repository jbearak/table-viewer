// A native stack overflow belongs to the target being calculated, wherever in
// the recursion it lands: the renderer's own error handling must not turn it
// into a parse error memoized for one cell.
import { expect, it, vi } from 'vitest';
import type { DataSource, RenderedCell, WorkbookMeta } from '../data-source/interface';
// vi.mock is hoisted above this import, so the calculator sees the mock.
import { calculate_workbook_formula_steps, calculate_workbook_formulas } from '../formula-calculation';

/** How often `=…+10` still overflows as it is parsed. */
const overflows = vi.hoisted(() => ({ left: 0 }));
vi.mock('../xlsx-formula', async (original) => {
    const actual = await original<typeof import('../xlsx-formula')>();
    return {
        ...actual,
        formula_ref_error_count: (formula: string) => {
            if (formula.endsWith('+10') && overflows.left-- > 0) throw new RangeError('Maximum call stack size exceeded');
            return actual.formula_ref_error_count(formula);
        },
    };
});

vi.mock('../formula-anchors', async (original) => {
    const actual = await original<typeof import('../formula-anchors')>();
    return {
        ...actual,
        render_formula: (...args: Parameters<typeof actual.render_formula>) => {
            if (args[0] === '=A2+1') throw new RangeError('Maximum call stack size exceeded');
            if (args[0] === '=A2+2') {
                throw new SyntaxError('Invalid regular expression: /^[0-9]+/: Maximum call stack size exceeded');
            }
            if (args[0] === '=A2+3') throw new SyntaxError('Invalid regular expression: /^[0-9]+/: Stack overflow');
            return actual.render_formula(...args);
        },
    };
});

const cell = (formula: string): RenderedCell => ({
    raw: '0', formatted: '0', bold: false, italic: false, rawType: 'number', formula, formulaResultPending: true,
});

function workbook(rows: readonly (readonly RenderedCell[])[]): DataSource {
    const meta: WorkbookMeta = { hasFormatting: false, sheets: [{
        name: 'Data', rowCount: rows.length, sourceRowCount: rows.length, columnCount: rows[0].length, merges: [], hasFormatting: false,
    }] };
    return {
        meta: () => meta,
        read_rows: (_sheet, start, count) => ({ startRow: start, rows: rows.slice(start, start + count).map((row) => [...row]) }),
        read_columns: (_sheet, start, count, columns) => ({
            startRow: start,
            rows: rows.slice(start, start + count).map((row) => columns.map((column) => row[column] ?? null)),
        }),
        close: () => {},
    };
}

it('leaves a target uncalculated when the stack overflows inside the formula renderer', () => {
    // A1, B1 and C1 each overflow while rendering: as a RangeError, and as
    // both SyntaxErrors V8 raises for a regular expression compiled at that depth.
    const source = workbook([[cell('=A2+1'), cell('=A2+2'), cell('=A2+3'), cell('=2')], [cell('=1')]]);
    expect(calculate_workbook_formulas(source, {
        edits: [],
        targets: [0, 1, 2, 3].map((column) => ({ sheetIndex: 0, row: 0, column })),
        layouts: [{ bodyStart: 0, band: [] }],
    })).toEqual([{ sheetIndex: 0, row: 0, column: 3, value: '2' }]);
});

it('calculates what waited for a formula that overflowed, once that one fits', () => {
    // Twice: on the stack it shares with what waits for it, and on one of its own.
    overflows.left = 2;
    const targets = [0, 1, 2].map((row) => ({ sheetIndex: 0, row, column: 0 }));
    expect(calculate_workbook_formulas(workbook([[cell('=A2+1.5')], [cell('=A3+1.5')], [cell('=1+10')]]), {
        edits: [], targets, layouts: [{ bodyStart: 0, band: [] }],
    })).toEqual([{ ...targets[1], value: '12.5' }, { ...targets[2], value: '11' }]);
});

it('charges what comes after a loop through a formula that overflowed', () => {
    overflows.left = 2;
    const rows = [[cell('=A2+1.5')], [cell('=A1+10')], ...Array.from({ length: 1_000 }, () => [cell('=2*3')])];
    const targets = rows.map((_, row) => ({ sheetIndex: 0, row, column: 0 }));
    const steps = calculate_workbook_formula_steps(workbook(rows), {
        edits: [], targets, layouts: [{ bodyStart: 0, band: [] }],
    }, 1_000);
    let step = steps.next();
    while (!step.done) step = steps.next();
    expect(step.value.length).toBeLessThan(400);
});
