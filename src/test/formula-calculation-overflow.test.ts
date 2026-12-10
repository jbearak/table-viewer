// A native stack overflow belongs to the target being calculated, wherever in
// the recursion it lands: the renderer's own error handling must not turn it
// into a parse error memoized for one cell.
import { expect, it, vi } from 'vitest';
import type { DataSource, RenderedCell, WorkbookMeta } from '../data-source/interface';
// vi.mock is hoisted above this import, so the calculator sees the mock.
import { calculate_workbook_formulas } from '../formula-calculation';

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

it('leaves a target uncalculated when the stack overflows inside the formula renderer', () => {
    // A1, B1 and C1 each overflow while rendering: as a RangeError, and as
    // both SyntaxErrors V8 raises for a regular expression compiled at that depth.
    const rows = [[cell('=A2+1'), cell('=A2+2'), cell('=A2+3'), cell('=2')], [cell('=1')]];
    const meta: WorkbookMeta = { hasFormatting: false, sheets: [{
        name: 'Data', rowCount: 2, sourceRowCount: 2, columnCount: 4, merges: [], hasFormatting: false,
    }] };
    const source: DataSource = {
        meta: () => meta,
        read_rows: (_sheet, start, count) => ({ startRow: start, rows: rows.slice(start, start + count) }),
        read_columns: (_sheet, start, count, columns) => ({
            startRow: start,
            rows: rows.slice(start, start + count).map((row) => columns.map((column) => row[column] ?? null)),
        }),
        close: () => {},
    };
    expect(calculate_workbook_formulas(source, {
        edits: [],
        targets: [0, 1, 2, 3].map((column) => ({ sheetIndex: 0, row: 0, column })),
        layouts: [{ bodyStart: 0, band: [] }],
    })).toEqual([{ sheetIndex: 0, row: 0, column: 3, value: '2' }]);
});
