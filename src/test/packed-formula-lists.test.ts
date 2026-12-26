// A snapshot carries the workbook's formula lists as Int32Arrays, converted
// once per source: delivering one costs the same however many formulas there
// are, and everything that reads the lists gets the same answers from them.
import { describe, expect, it, vi } from 'vitest';
import { build_source_from_buffer } from '../data-source/from-buffer';
import type { DataSource, SheetMeta, WorkbookMeta } from '../data-source/interface';
import {
    all_workbook_formula_cells_impact,
    assert_safe_workbook_formula_edits,
    compile_workbook_formula_graph,
    pending_workbook_formula_targets,
    plan_workbook_formula_recalculation,
    type WorkbookFormulaImpact,
} from '../formula-dependencies';
import { formula_calculation_workbook, type FormulaCalculationLayout } from '../formula-calculation';
import { plan_formula_move } from '../formula-move-impact';
import { with_packed_formula_lists } from '../packed-formula-lists';
import { ViewerPanelCore } from '../panel-core';
import { layout_affected_formula_cells } from '../webview/formula-anchor-model';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';

/** A workbook that fills every packed list the reader can produce. */
async function every_list(): Promise<DataSource> {
    return build_source_from_buffer(build_fixture_xlsx({
        definedNames: '<definedName name="Rate">Data!$B$2</definedName><definedName name="Twice">Rate*2</definedName>'
            + '<definedName name="Loose">OFFSET(Data!$A$1,1,0)</definedName>',
        sheets: [{
            name: 'Data',
            body: `<sheetData>${[
                row(1, ['Amount', 'Rate', 'Result'].map((text, column) => cell(`${'ABC'[column]}1`, text))),
                row(2, [cell('A2', 5), cell('B2', 2), cell('C2', { f: 'A2*Rate', v: 10 }), cell('D2', { f: 'SUMIF(A2:A3,1,B2:B4)', v: 1 })]),
                row(3, [cell('A3', 6), cell('B3', 3), cell('C3', { f: 'SUM(A$2:A3)*Twice' }), cell('D3', { f: 'TODAY()', v: 1 })]),
                row(4, [cell('A4', 7), cell('C4', { f: 'SUM([Amount])', v: 1 }), cell('D4', { f: 'Loose+INDIRECT("A2")', v: 1 })]),
            ].join('')}</sheetData>`,
        }, {
            name: 'Other',
            body: `<sheetData>${[
                row(1, [cell('A1', { f: 'SUM(Data:Other!B2)', v: 2 }), cell('B1', { f: 'Data!A2+1', v: 6 })]),
                row(3, [cell('A3', 1), '<c r="B3"><f t="dataTable" ref="B3:B4" dt2D="0" dtr="0" r1="A1"/><v>1</v></c>']),
                row(4, [cell('A4', 2), cell('B4', 2)]),
            ].join('')}</sheetData>`,
        }],
    }), 'lists.xlsx');
}

/** `count` rows of `=B*2`, with a list entry for every formula and reference. */
function many_formulas(count: number): DataSource {
    const formulaCells: number[] = [];
    const formulaDependencies: number[] = [];
    for (let at = 0; at < count; at += 1) {
        formulaCells.push(at, 2);
        formulaDependencies.push(at, 2, 0, at, 1, at, 1);
    }
    const meta: WorkbookMeta = { hasFormatting: false, sheets: [{
        name: 'Data', rowCount: count, sourceRowCount: count, columnCount: 3, merges: [], hasFormatting: false,
        formulaCells, formulaDependencies,
    }] };
    return { meta: () => meta, read_rows: (_sheet, startRow) => ({ startRow, rows: [] }), close: () => {} };
}

const core_of = (source: DataSource) => new ViewerPanelCore({ webview: { postMessage: () => true } }, source);
const delivered = (core: ViewerPanelCore): SheetMeta[] => core.snapshot_material().core.meta.sheets;

/** The same value with every typed array as a plain one. */
function unpacked(value: unknown): unknown {
    if (value instanceof Int32Array) return Array.from(value);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(unpacked);
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, unpacked(entry)]));
}

const cells_of = (impact: WorkbookFormulaImpact, sheets: number) =>
    [impact.clearOnly, Array.from({ length: sheets }, (_, sheet) => [...impact.forSheet(sheet).keys()].sort())];

describe('formula lists in a snapshot', () => {
    it('carries every list with the numbers the source has', async () => {
        const source = await every_list();
        const [data, other] = delivered(core_of(source));
        expect({
            cells: data.formulaCells, pending: data.pendingFormulaCells, dependencies: data.formulaDependencies,
            threeD: other.optionalFormulaDependencies, header: data.structuredFormulaReferences?.references,
            onEdit: data.formulaCache?.onEdit, superseded: data.formulaCache?.superseded, ranges: data.formulaCache?.ranges,
            group: other.formulaCache?.groupInputs, layout: data.formulaCache?.layout?.readers,
            sources: data.formulaCache?.names?.sources, aliases: data.formulaCache?.names?.aliases,
            readers: data.formulaCache?.names?.readers, names: data.formulaCache?.names?.onEdit,
        }).toEqual(Object.fromEntries([
            'cells', 'pending', 'dependencies', 'threeD', 'header', 'onEdit', 'superseded', 'ranges', 'group',
            'layout', 'sources', 'aliases', 'readers', 'names',
        ].map((list) => [list, expect.any(Int32Array)])));
        expect(unpacked([data, other])).toEqual(source.meta().sheets);
    });

    it('costs the same for 20 formulas and 20,000', () => {
        const visits = (formulas: number): number => {
            const core = core_of(many_formulas(formulas));
            core.snapshot_material();
            const reads = vi.spyOn(Reflect, 'get');
            const from = vi.spyOn(Int32Array, 'from');
            core.snapshot_material();
            const counted = reads.mock.calls.length + from.mock.calls.length;
            reads.mockRestore();
            from.mockRestore();
            return counted;
        };
        expect(visits(20_000)).toBe(visits(20));
    });

    it('converts the lists of a source once', () => {
        const source = many_formulas(3);
        source.meta().sheets[0].pendingFormulaCells = [0, 0.5];
        const [first] = with_packed_formula_lists(source.meta()).sheets;
        const [again] = with_packed_formula_lists({ ...source.meta() }).sheets;
        expect(first.formulaCells).toBeInstanceOf(Int32Array);
        expect(again.formulaCells).toBe(first.formulaCells);
        expect(again.formulaDependencies).toBe(first.formulaDependencies);
    });

    it('sends one buffer however many worksheets there are, some of them new', () => {
        const buffers = (value: unknown, found = new Set<unknown>()): Set<unknown> => {
            if (ArrayBuffer.isView(value)) found.add(value.buffer);
            else if (value !== null && typeof value === 'object') for (const entry of Object.values(value)) buffers(entry, found);
            return found;
        };
        const sheets = Array.from({ length: 64 }, (_, index) => many_formulas(index + 1).meta().sheets[0]);
        // Two of them were delivered before, each in a buffer of its own.
        for (const sheet of sheets.slice(0, 2)) with_packed_formula_lists({ hasFormatting: false, sheets: [sheet] });
        const meta: WorkbookMeta = { hasFormatting: false, sheets };
        const core = core_of({ meta: () => meta, read_rows: (_sheet, startRow) => ({ startRow, rows: [] }), close: () => {} });
        expect(buffers(core.snapshot_material()).size).toBe(1);
        expect(unpacked(delivered(core))).toEqual(sheets);
    });

    it('gives each delivery lists of its own', () => {
        const source = many_formulas(3);
        const core = core_of(source);
        const [first] = delivered(core);
        (first.formulaCells as Int32Array)[0] = 99;
        expect([...delivered(core)[0].formulaCells!]).toEqual([0, 2, 1, 2, 2, 2]);
        expect(source.meta().sheets[0].formulaCells).toEqual([0, 2, 1, 2, 2, 2]);
    });

    it('leaves a list that is not all whole numbers for its reader to refuse', () => {
        const source = many_formulas(2);
        source.meta().sheets[0].formulaCells = [0, 2, 1.5, 2];
        const [sheet] = with_packed_formula_lists(source.meta()).sheets;
        expect(sheet.formulaCells).toEqual([0, 2, 1.5, 2]);
        expect(() => compile_workbook_formula_graph([sheet])).toThrow('Malformed packed formula cells');
    });

    it('gives every reader of the lists the same answers as the source', async () => {
        const source = await every_list();
        const plain = source.meta().sheets;
        const packed = delivered(core_of(source));
        const both = (read: (sheets: SheetMeta[]) => unknown) => {
            const expected = read(plain);
            expect(read(packed)).toEqual(expected);
            return expected;
        };
        both((sheets) => pending_workbook_formula_targets(sheets));
        both((sheets) => cells_of(all_workbook_formula_cells_impact(sheets), 2));
        both((sheets) => assert_safe_workbook_formula_edits(sheets, [{ sheetIndex: 0, values: { '1:2': '=A2+1', '1:3': '7' } }]));
        // Edit every cell in turn, and an active Header Row beside an inactive one.
        for (const active of [false, true]) {
            const headed = (sheets: SheetMeta[]) => sheets.map((sheet, index) => index === 0
                ? { ...sheet, columnNames: ['Amount', 'Rate', 'Result', ''], excelFirstRowHeader: { ...sheet.excelFirstRowHeader!, active, sourceRow: 0 } }
                : sheet);
            for (let index = 0; index < 32; index += 1) {
                const edit = { sheetIndex: index >> 4, row: (index >> 2) & 3, column: index & 3, value: '3', writesFormula: false };
                both((sheets) => {
                    const plan = plan_workbook_formula_recalculation(headed(sheets), [edit], { includePending: true });
                    return [cells_of(plan.impact, 2), plan.targets, plan.includesGroups, plan.includesDefinedNames];
                });
            }
        }
        // A moved cell that a name refers to, and a deleted row on each worksheet.
        const move = { sheetIndex: 0, sourceRow: 1, sourceColumn: 1, destinationRow: 6, destinationColumn: 1 };
        expect(both((sheets) => cells_of(plan_formula_move(sheets, [], [move]).impact, 2))).not.toEqual([undefined, [[], []]]);
        for (const deleted of [0, 1]) {
            const layouts: FormulaCalculationLayout[] = plain.map((sheet, index) => index !== deleted
                ? { bodyStart: 0, band: [] }
                : { bodyStart: 0, band: [], rowLayout: {
                    runs: [{ kind: 'source', start: 0, count: sheet.sourceRowCount - 1 }],
                    removedSourceRows: [{ start: sheet.sourceRowCount - 1, count: 1 }],
                    discardedPendingRows: [],
                } });
            const workbook = formula_calculation_workbook(plain, layouts);
            expect(both((sheets) => layout_affected_formula_cells(workbook, sheets))).not.toEqual([]);
        }
    });
});
