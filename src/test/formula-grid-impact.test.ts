import { moved_name_impact } from '../formula-move-impact';
import { describe, expect, it, vi } from 'vitest';
import * as targets from '../formula-targets';
import { defined_name_collector } from '../xlsx-defined-names';
import { LayoutFormulaGraph, layout_affected_sheets } from '../formula-layout-impact';
import { all_workbook_formula_cells_impact, compile_workbook_formula_graph, plan_workbook_cache_reset } from '../formula-dependencies';
import { grid_formula_impact, tail_link_roots } from '../webview/formula-grid-impact';

describe('grid output masks', () => {
    it('uses the same whole-workbook plan for a shorter tail or a replacement of equal length', () => {
        const sheets = [{ sourceRowCount: 3 }, { sourceRowCount: 1, formulaCells: [0, 1] }];
        const removed = [{ sheetIndex: 0, row: 2 }];
        expect(plan_workbook_cache_reset(sheets, [3, 1], [], false)).toBeUndefined();
        for (const rows of [2, 3]) {
            const plan = plan_workbook_cache_reset(sheets, [rows, 1], removed, false);
            expect(plan?.impact.forSheet(1).has(0, 1)).toBe(true);
            expect(plan?.targets).toEqual([]);
        }
    });

    it('reuses the name scan on open and resolves the print area only on the first layout', () => {
        const tabs = ['Data', 'Calc'];
        const graph = new LayoutFormulaGraph(tabs);
        const scan = vi.spyOn(targets, 'formula_targets');
        try {
            const names = defined_name_collector(Buffer.from('<workbook><definedNames>'
                + '<definedName name="_xlnm.Print_Area">Data!$A$1:$C$20</definedName>'
                + '<definedName name="Units">Data!$B$1</definedName></definedNames></workbook>'), tabs, tabs, graph);
            names.collect('=SUM(A1:B1)', 0, 0, 2, {});
            names.collect('=A1+B1', 0, 1, 2, {});
            expect(scan).not.toHaveBeenCalled();
            names.collect('=Units', 1, 0, 0, {});
            expect(scan).not.toHaveBeenCalledWith('Data!$A$1:$C$20');
            const edges = graph.edges();
            expect(layout_affected_sheets([0], edges).has(1)).toBe(true);
            expect(scan).toHaveBeenCalledWith('Data!$A$1:$C$20');
            expect(graph.edges()).toBe(edges);
        } finally {
            scan.mockRestore();
        }
    });

    it('closes worksheet reads over 3D ranges, INDIRECT and forward names without following quoted text', () => {
        const graph = new LayoutFormulaGraph(['Data', 'Alias', 'ThreeD', 'Indirect', 'Literal']);
        graph.define('Units', 'Quantity');
        graph.define('Quantity', 'Units + Data!A1');
        graph.formula(1, 'Units');
        graph.formula(2, 'SUM(Alias:Indirect!A1)');
        graph.formula(3, 'INDIRECT("A1")');
        graph.formula(4, '"INDIRECT(Data!A1)"');
        const edges = graph.edges();
        expect(layout_affected_sheets([], edges).size).toBe(0);
        const affected = layout_affected_sheets([0], edges);
        expect([0, 1, 2, 3, 4].filter(i => affected.has(i))).toEqual([0, 1, 2, 3]);
    });

    it('covers the last cell of a worksheet-sized output with only one calculation target', () => {
        const owners = all_workbook_formula_cells_impact([{ formulaCells: [0, 0] }]).forSheet(0);
        const impact = grid_formula_impact(owners, {
            onEdit: [], outputs: [{ firstRow: 0, lastRow: 1_048_575, firstColumn: 0, lastColumn: 16_383 }],
        });
        expect(impact.size).toBe(1);
        expect([...impact.keys()]).toEqual(['0:0']);
        expect([...impact.cells()]).toEqual([{ row: 0, column: 0 }]);
        expect(impact.follower?.(0, 0)).toBe(false);
        expect(impact.follower?.(1_048_575, 16_383)).toBe(true);
        expect(impact.has(1_048_576, 0)).toBe(false);
        expect(impact.has(0, 16_384)).toBe(false);
    });

    it('keeps gaps and unaffected groups out of the mask for out-of-order output records', () => {
        const outputs = [1024, 2, 1, 6, 12].map(firstRow =>
            ({ firstRow, lastRow: firstRow + 2, firstColumn: 1, lastColumn: 8 }));
        const owners = all_workbook_formula_cells_impact([{ formulaCells: [1, 1, 2, 1, 6, 1, 1024, 1] }]).forSheet(0);
        const impact = grid_formula_impact(owners, { onEdit: [], outputs });
        for (const row of [0, 1, 2, 3, 4, 5, 6, 8, 9, 12, 1023, 1024, 1026, 1027]) {
            for (const column of [0, 1, 2, 5, 8, 9]) {
                const covered = outputs.some(box => owners.has(box.firstRow, box.firstColumn)
                    && row >= box.firstRow && row <= box.lastRow && column >= box.firstColumn && column <= box.lastColumn);
                expect(impact.has(row, column)).toBe(covered);
                expect(impact.follower?.(row, column)).toBe(covered && !owners.has(row, column));
            }
        }
    });

    it('keeps singletons between separate removal runs and after a cut', () => {
        const link = { kind: 'internal' as const, location: 'Data!B1' };
        const sheets = [{ hyperlinkRanges: [{ firstRow: 0, lastRow: 6, firstColumn: 2, lastColumn: 2, link }] }];
        const removed = [4, 2, 1].map(row => ({ sheetIndex: 0, row }));
        expect(tail_link_roots(sheets, removed)).toEqual([
            { sheetIndex: 0, row: 0, column: 2 }, { sheetIndex: 0, row: 3, column: 2 },
        ]);
        expect(tail_link_roots(sheets, [], [{
            sheetIndex: 0, sourceRow: 1, sourceColumn: 2, destinationRow: 1, destinationColumn: 5,
        }])).toContainEqual({ sheetIndex: 0, row: 0, column: 2 });
    });

    it('finds single-cell link remnants on both sides of the tail without expanding ranges', () => {
        const link = { kind: 'internal' as const, location: 'Data!B1' };
        const hyperlinkRanges = [
            { firstRow: 1, lastRow: 4, firstColumn: 2, lastColumn: 2, link },
            { firstRow: 1, lastRow: 4, firstColumn: 3, lastColumn: 4, link },
            { firstRow: 0, lastRow: 1_048_575, firstColumn: 5, lastColumn: 5, link },
        ];
        expect(tail_link_roots([{ hyperlinkRanges }], [{ sheetIndex: 0, row: 3 }, { sheetIndex: 0, row: 2 }]))
            .toEqual([{ sheetIndex: 0, row: 1, column: 2 }, { sheetIndex: 0, row: 4, column: 2 }]);
    });
});

it('consumes a failed quoted qualifier once and resumes at the next operand', () => {
    const text = "'".repeat(65_536) + "+Data!A1+'O''Brien'!B2+Units";
    let reads = 0;
    const counted = new Proxy(new String(text), { get(target, key) {
        if (++reads > 3 * text.length) throw new Error('repeated quote scan');
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    const result = targets.formula_targets(counted as unknown as string);
    expect([...result.sheets]).toEqual(['data', "o'brien"]);
    expect([...result.identifiers]).toEqual(['units']);
    expect(result.unqualified).toBe(false);
});

it('stops dense alias walks at the reference budget and still invalidates every reader', () => {
    const graph = new LayoutFormulaGraph(['Data', 'Calc']);
    // Use the same set for every definition to count the walk independently
    // of the cost of lexing one million tokens in the test.
    const identifiers = new Set(Array.from({ length: 1000 }, (_, i) => '_name' + i));
    for (let i = 0; i < 2000; i++) graph.define('_name' + i, 'aliases');
    const scan = vi.spyOn(targets, 'formula_targets').mockReturnValue({
        sheets: new Set(), everySheet: false, unqualified: false, identifiers,
    });
    try {
        expect(layout_affected_sheets([0], graph.edges())).toEqual(new Set([0, 1]));
        expect(scan.mock.calls.length).toBeLessThanOrEqual(1001);
        scan.mockClear();
        const sheets = [{ formulaCells: [] }, { formulaCells: [7, 2] }];
        const impact = moved_name_impact(graph.inputs, new Set(['_name0']), [], sheets,
            compile_workbook_formula_graph(sheets), { remaining: 8_000_000 });
        expect(impact.forSheet(1).has(7, 2)).toBe(true);
        expect(scan.mock.calls.length).toBeLessThanOrEqual(1001);
    } finally {
        scan.mockRestore();
    }
});
