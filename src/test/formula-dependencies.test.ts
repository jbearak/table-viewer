import { describe, expect, it } from 'vitest';
import {
    assert_safe_workbook_formula_edits,
    compile_workbook_formula_graph,
    IndexedRowIntervals,
    plan_workbook_formula_recalculation,
} from '../formula-dependencies';
import { collect_formula_dependencies, prune_optional_formula_dependencies } from '../xlsx-formula-dependencies';
import {
    MAX_WORKBOOK_FORMULAS,
    MAX_WORKBOOK_FORMULA_RANGES,
    MAX_WORKBOOK_FORMULA_REFERENCES,
    create_workbook_budget,
} from '../spreadsheet-safety';

describe('compile_workbook_formula_graph', () => {
    it('resolves Header Row column and cross-sheet intersection dependencies', () => {
        const graph = compile_workbook_formula_graph([
            {
                formulaCells: [3, 2],
                structuredFormulaReferences: {
                    names: ['Revenue'],
                    references: [3, 2, 1, 0, 0, 3, 2, 1, 1, 0],
                },
                sourceRowCount: 5,
            },
            {
                formulaCells: [],
                sourceRowCount: 5,
                columnNames: ['Revenue'],
                excelFirstRowHeader: { active: true, sourceRow: 1 },
            },
        ]);

        expect(graph.invalidatedBy([{ sheetIndex: 1, row: 2, column: 0 }])
            .forSheet(0).has(3, 2)).toBe(true);
        expect(graph.invalidatedBy([{ sheetIndex: 1, row: 3, column: 0 }])
            .forSheet(0).has(3, 2)).toBe(true);
        expect(graph.invalidatedBy([{ sheetIndex: 1, row: 1, column: 0 }]).size).toBe(0);
    });

    it('matches Header Row names across Unicode normalization and case', () => {
        const graph = compile_workbook_formula_graph([
            {
                formulaCells: [0, 0, 1, 0],
                structuredFormulaReferences: {
                    names: ['Cafe\u0301', 'CAF\u00c9'],
                    references: [0, 0, 1, 0, 0, 1, 0, 1, 1, 1],
                },
                sourceRowCount: 5,
            },
            {
                formulaCells: [],
                sourceRowCount: 5,
                columnNames: ['Caf\u00e9'],
                excelFirstRowHeader: { active: true, sourceRow: 0 },
            },
        ]);
        const invalidated = graph.invalidatedBy([{ sheetIndex: 1, row: 1, column: 0 }]).forSheet(0);
        expect(invalidated.has(0, 0)).toBe(true);
        expect(invalidated.has(1, 0)).toBe(true);
    });

    it('indexes Header Row names once instead of scanning them per reference', () => {
        let reads = 0;
        const headers = Array.from({ length: 256 }, (_, index) => `${'H'.repeat(200)}${index}`);
        const counted = new Proxy(headers, {
            get(target, property, receiver) {
                if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1;
                return Reflect.get(target, property, receiver);
            },
        });
        const references: number[] = [];
        const formula_cells: number[] = [];
        for (let row = 0; row < 200; row += 1) {
            formula_cells.push(row, 0);
            references.push(row, 0, 1, 0, row % 2);
        }
        const graph = compile_workbook_formula_graph([
            {
                formulaCells: formula_cells,
                structuredFormulaReferences: {
                    names: [headers[255].toLowerCase(), headers[3].toUpperCase()],
                    references,
                },
                sourceRowCount: 5,
            },
            {
                formulaCells: [],
                sourceRowCount: 5,
                columnNames: counted,
                excelFirstRowHeader: { active: true, sourceRow: 0 },
            },
        ]);

        // Names match case-insensitively, as Excel matches them.
        expect(graph.invalidatedBy([{ sheetIndex: 1, row: 2, column: 255 }]).forSheet(0).has(0, 0)).toBe(true);
        expect(graph.invalidatedBy([{ sheetIndex: 1, row: 2, column: 3 }]).forSheet(0).has(1, 0)).toBe(true);
        // A scan per reference read all 256 names 200 times.
        expect(reads).toBeLessThanOrEqual(2 * headers.length);
    });

    it('skips a full-column reference when the Header Row sheet has no body', () => {
        const graph = compile_workbook_formula_graph([
            {
                formulaCells: [0, 0],
                structuredFormulaReferences: {
                    names: ['Revenue'],
                    references: [0, 0, 1, 0, 0],
                },
                sourceRowCount: 1,
            },
            {
                formulaCells: [],
                sourceRowCount: 1,
                columnNames: ['Revenue'],
                excelFirstRowHeader: { active: true, sourceRow: 0 },
            },
        ]);

        expect(graph.invalidatedBy([{ sheetIndex: 1, row: 0, column: 0 }]).size).toBe(0);
    });

    it('walks exact references, ranges, and recursive cross-sheet chains', () => {
        const graph = compile_workbook_formula_graph([
            {
                formulaDependencies: [
                    0, 1, 0, 0, 0, 0, 0,
                    0, 3, 1, 4, 0, 8, 2,
                ],
            },
            { formulaDependencies: [0, 2, 0, 0, 1, 0, 1] },
        ]);

        const exact = graph.invalidatedBy([{ sheetIndex: 0, row: 0, column: 0 }]);
        expect(new Set(exact.forSheet(0).keys())).toEqual(new Set(['0:1']));
        expect(new Set(exact.forSheet(1).keys())).toEqual(new Set(['0:2']));

        const range = graph.invalidatedBy([{ sheetIndex: 1, row: 6, column: 1 }]);
        expect(new Set(range.forSheet(0).keys())).toEqual(new Set(['0:3']));
        expect(graph.invalidatedBy([{ sheetIndex: 1, row: 0, column: 8 }]).size).toBe(0);
    });

    it('terminates cycles that cross worksheets', () => {
        const graph = compile_workbook_formula_graph([
            { formulaDependencies: [0, 0, 1, 0, 1, 0, 1] },
            { formulaDependencies: [0, 1, 0, 0, 0, 0, 0] },
        ]);
        const impact = graph.invalidatedBy([{ sheetIndex: 0, row: 0, column: 0 }]);
        expect(new Set(impact.forSheet(0).keys())).toEqual(new Set(['0:0']));
        expect(new Set(impact.forSheet(1).keys())).toEqual(new Set(['0:1']));
        expect(impact.size).toBe(2);
    });

    it('keeps a large exact fan-out in one flat metadata allocation', () => {
        const formula_count = 50_000;
        const packed: number[] = [];
        for (let row = 0; row < formula_count; row += 1) {
            packed.push(row, 1, 0, 0, 0, 0, 0);
        }
        expect(packed).toHaveLength(formula_count * 7);

        const impact = compile_workbook_formula_graph([
            { formulaDependencies: packed },
        ]).invalidatedBy([{ sheetIndex: 0, row: 0, column: 0 }]);

        expect(impact.size).toBe(formula_count);
        expect(impact.forSheet(0).size).toBe(formula_count);
        expect(impact.forSheet(0).has(formula_count - 1, 1)).toBe(true);
    });

    it('does not rescan every broad range for every affected formula', () => {
        const formula_count = 16_000;
        const packed: number[] = [];
        for (let index = 0; index < formula_count; index += 1) {
            packed.push(
                100 + Math.floor(index / 256),
                index % 256,
                0,
                0,
                0,
                64,
                64,
            );
        }
        const started = performance.now();
        const impact = compile_workbook_formula_graph([
            { formulaDependencies: packed },
        ]).invalidatedBy([{ sheetIndex: 0, row: 0, column: 0 }]);
        const elapsed = performance.now() - started;

        expect(impact.size).toBe(formula_count);
        // The former flat broad-range list took about 900 ms here because it
        // performed 256 million rectangle checks. Leave ample CI headroom while
        // retaining a red signal for that quadratic traversal.
        expect(elapsed).toBeLessThan(500);
    });

    it('prunes perpendicular false-positive range bounds during a dense closure', () => {
        const formula_count = 16_000;
        const packed: number[] = [];
        for (let index = 0; index < formula_count; index += 1) {
            packed.push(
                600 + Math.floor(index / 96),
                160 + index % 96,
                0,
                0,
                0,
                0,
                0,
            );
            packed.push(
                500_100,
                201,
                0,
                ...(index % 2 === 0
                    ? [100, 99, 1_000_000, 101]
                    : [500_049, 0, 500_051, 200]),
            );
        }
        const started = performance.now();
        const impact = compile_workbook_formula_graph([
            { formulaDependencies: packed },
        ]).invalidatedBy([{ sheetIndex: 0, row: 0, column: 0 }]);
        const elapsed = performance.now() - started;

        expect(impact.size).toBe(formula_count);
        expect(elapsed).toBeLessThan(500);
    });

    it('batches deep exact chains before testing unmatched ranges', () => {
        const formula_count = 8_000;
        const packed: number[] = [];
        for (let index = 0; index < formula_count; index += 1) {
            const row = 800 + Math.floor(index / 96);
            const column = 160 + index % 96;
            const previous_row = index === 0 ? 0 : 800 + Math.floor((index - 1) / 96);
            const previous_column = index === 0 ? 0 : 160 + (index - 1) % 96;
            packed.push(
                row,
                column,
                0,
                previous_row,
                previous_column,
                previous_row,
                previous_column,
            );
            packed.push(
                500_200,
                201,
                0,
                ...(index % 2 === 0
                    ? [100, 375, 1_100, 625]
                    : [475, 0, 725, 1_000]),
            );
        }
        const started = performance.now();
        const impact = compile_workbook_formula_graph([
            { formulaDependencies: packed },
        ]).invalidatedBy([{ sheetIndex: 0, row: 0, column: 0 }]);
        const elapsed = performance.now() - started;

        expect(impact.size).toBe(formula_count);
        expect(elapsed).toBeLessThan(500);
    });

    it('matches direct rectangle containment across varied packed ranges', () => {
        const ranges: Array<{
            firstRow: number;
            firstColumn: number;
            lastRow: number;
            lastColumn: number;
        }> = [];
        const packed: number[] = [];
        for (let index = 0; index < 1_000; index += 1) {
            const firstRow = (index * 37) % 400;
            const firstColumn = (index * 53) % 200;
            const lastRow = firstRow + (index * 17) % 120;
            const lastColumn = firstColumn + (index * 29) % 80;
            ranges.push({ firstRow, firstColumn, lastRow, lastColumn });
            packed.push(
                600 + Math.floor(index / 200),
                index % 200,
                0,
                firstRow,
                firstColumn,
                lastRow,
                lastColumn,
            );
        }
        const graph = compile_workbook_formula_graph([
            { formulaDependencies: packed },
            {},
        ]);
        for (let index = 0; index < 100; index += 1) {
            const row = (index * 71) % 520;
            const column = (index * 43) % 280;
            const expected = new Set(ranges.flatMap((range, formula) => (
                row >= range.firstRow
                && row <= range.lastRow
                && column >= range.firstColumn
                && column <= range.lastColumn
            ) ? [`${600 + Math.floor(formula / 200)}:${formula % 200}`] : []));
            expect(new Set(graph.invalidatedBy([
                { sheetIndex: 0, row, column },
            ]).forSheet(0).keys())).toEqual(expected);
        }
    });

    it.each([32, 256, 2048])('visits and repairs the interval tree once for %i matching blocks', blocks => {
        const count = blocks * 32;
        const ids = Array.from({ length: count }, (_, index) => index);
        const ranges = new Uint32Array(count * 5);
        // Leave one record in the final block for a later point.
        ranges[(count - 1) * 5] = ranges[(count - 1) * 5 + 2] = 1;
        const index = new IndexedRowIntervals(ids, ranges);
        let reads = 0, repairs = 0, matches = 0;
        const state = new Proxy(index.createState(), {
            get(target, key) { reads++; return Reflect.get(target, key); },
            set(target, key, value) { repairs++; return Reflect.set(target, key, value); },
        });
        const consumed = new Uint8Array(count);
        const visit = (row: number) => index.visit(row, consumed, state, () => { matches++; });
        visit(0);
        expect(matches).toBe(count - 1);
        expect(reads).toBeLessThanOrEqual(4 * blocks);
        expect(repairs).toBe(2 * blocks - 1);
        visit(0);
        expect(matches).toBe(count - 1);
        visit(1);
        expect(matches).toBe(count);
        reads = 0;
        visit(2);
        expect(reads).toBe(1);
    });

    it('walks one chain for a batch of roots including a volatile formula', () => {
        const packed = [0, 1, 0, 0, 0, 99, 0];
        for (let i = 1; i < 4096; i++) packed.push(i, 1, 0, i - 1, 1, i - 1, 1);
        const graph = compile_workbook_formula_graph([{
            formulaDependencies: packed, formulaCache: { onEdit: [0, 1], outputs: [] },
        }]);
        const steps = graph.invalidatedBySteps(Array.from({ length: 100 }, (_, row) => ({ sheetIndex: 0, row, column: 0 })));
        let yields = 0;
        let step = steps.next();
        while (!step.done) { yields++; step = steps.next(); }
        expect(step.value.size).toBe(4096);
        expect(yields).toBe(4);
    });

    it('distinguishes a quoted string from a quoted sheet span when 3D collection is full', () => {
        const budget = create_workbook_budget();
        budget.collected_3d_references = MAX_WORKBOOK_FORMULA_REFERENCES;
        const onEdit: number[] = [];
        for (const [row, formula] of ['=LEN("First:Last!A1")', "=SUM('First:Last'!A1)"].entries()) {
            collect_formula_dependencies(budget, formula, row, 0, 0, ['First', 'Last'], [], [], { onEdit, outputs: [] });
        }
        expect(onEdit).toEqual([1, 0]);
    });

    it('retains the owner of a 3D batch lost during collection', () => {
        const budget = create_workbook_budget();
        budget.collected_3d_references = MAX_WORKBOOK_FORMULA_REFERENCES - 1;
        const records: number[] = [], onEdit: number[] = [];
        collect_formula_dependencies(budget, '=SUM(First:Last!A1)', 0, 1, 0, ['First', 'Last'], [], records, { onEdit, outputs: [] });
        expect(records).toEqual([]);
        expect(onEdit).toEqual([0, 1]);
    });

    it('keeps range invalidation state local to each graph traversal', () => {
        const packed: number[] = [];
        for (let row = 0; row < 32; row += 1) {
            packed.push(row, 2, 0, 0, 0, 0, 1);
        }
        const graph = compile_workbook_formula_graph([{ formulaDependencies: packed }]);

        expect(graph.invalidatedBy([
            { sheetIndex: 0, row: 0, column: 0 },
        ]).size).toBe(32);
        expect(graph.invalidatedBy([
            { sheetIndex: 0, row: 0, column: 1 },
        ]).size).toBe(32);
    });

    it('defends the range-index memory bound at graph compilation', () => {
        const packed: number[] = [];
        for (let index = 0; index <= MAX_WORKBOOK_FORMULA_RANGES; index += 1) {
            packed.push(index % 1_000, 2, 0, 0, 0, 0, 1);
        }

        expect(() => compile_workbook_formula_graph([
            { formulaDependencies: packed },
        ])).toThrow('Workbook has too many formula ranges to index safely');
    });

    it('keeps optional 3D records only where they fit after every ordinary one', () => {
        // Ordinary ranges one short of the cap, read by formulas in column C.
        const ordinary: number[] = [];
        for (let index = 0; index < MAX_WORKBOOK_FORMULA_RANGES - 1; index += 1) {
            ordinary.push(index % 1_000, 2, 0, 0, 0, 0, 1);
        }
        // Two 3D formulas in column D: one costs two ranges and cannot fit;
        // the next costs one exact cell on each of two sheets and can.
        const optional = [
            0, 3, 0, 5, 5, 6, 6, 0, 3, 1, 5, 5, 6, 6,
            1, 3, 0, 9, 9, 9, 9, 1, 3, 1, 9, 9, 9, 9,
        ];
        const graph = compile_workbook_formula_graph([
            { formulaDependencies: ordinary, optionalFormulaDependencies: optional },
            {},
        ]);
        const touched = (sheetIndex: number, row: number, column: number) =>
            [...graph.invalidatedBy([{ sheetIndex, row, column }]).forSheet(0).keys()];
        // The skipped owner goes stale on any edit. The second still
        // follows only the two points that fit.
        expect(touched(1, 5, 5)).toEqual(['0:3']);
        expect(touched(0, 8, 8)).toEqual(['0:3']);
        expect(touched(1, 9, 9)).toEqual(['0:3', '1:3']);
        expect(touched(0, 9, 9)).toEqual(['0:3', '1:3']);
    });

    it('drops, before publishing, 3D records the graph could never keep', () => {
        const budget = create_workbook_budget();
        budget.total_formula_ranges = MAX_WORKBOOK_FORMULA_RANGES - 1;
        // A two-range span cannot fit; the next formula's exact cells can.
        const records = [
            0, 3, 0, 5, 5, 6, 6, 0, 3, 1, 5, 5, 6, 6,
            1, 3, 0, 9, 9, 9, 9, 1, 3, 1, 9, 9, 9, 9,
        ];
        const on_edit: number[][] = [[]];
        prune_optional_formula_dependencies(budget, [records], on_edit);
        expect(on_edit).toEqual([[0, 3]]);
        expect(records).toEqual([1, 3, 0, 9, 9, 9, 9, 1, 3, 1, 9, 9, 9, 9]);

        // Structured ranges leave room: the graph drops them when the Header
        // Row is off.
        const structured = create_workbook_budget();
        structured.total_formula_ranges = MAX_WORKBOOK_FORMULA_RANGES;
        structured.structured_ranges = MAX_WORKBOOK_FORMULA_RANGES;
        const kept = [0, 3, 0, 5, 5, 6, 6, 0, 3, 1, 5, 5, 6, 6];
        prune_optional_formula_dependencies(structured, [kept], [[]]);
        expect(kept).toHaveLength(14);

        // Each formula is checked on its own; the graph picks among those
        // that fit one at a time but not together.
        const pair = create_workbook_budget();
        pair.total_formula_ranges = MAX_WORKBOOK_FORMULA_RANGES - 2;
        const both = [
            0, 3, 0, 5, 5, 6, 6, 0, 3, 1, 5, 5, 6, 6,
            1, 3, 0, 7, 7, 8, 8, 1, 3, 1, 7, 7, 8, 8,
        ];
        prune_optional_formula_dependencies(pair, [both], [[]]);
        expect(both).toHaveLength(28);
    });

    it('leaves optional 3D records out of the limit a save must fit', () => {
        // Optional records at the range cap, as a workbook with 3D sums can
        // open with; a typed range formula still saves, and reopening drops
        // optional records to make room for it.
        const optional: number[] = [];
        for (let index = 0; index < MAX_WORKBOOK_FORMULA_RANGES; index += 1) {
            optional.push(index % 1_000, 2, 0, 0, 0, 0, 1);
        }
        expect(() => assert_safe_workbook_formula_edits(
            [{ name: 'Sheet1', optionalFormulaDependencies: optional } as never],
            [{ sheetIndex: 0, values: { '5:5': '=SUM(B1:B2)' } }],
        )).not.toThrow();
    });

    it('rejects unsorted or duplicate packed formula coordinates', () => {
        expect(() => compile_workbook_formula_graph([{
            formulaCells: [1, 0, 0, 0],
        }])).toThrow('Malformed packed formula cells');
        expect(() => compile_workbook_formula_graph([{
            formulaCells: [0, 0, 0, 0],
        }])).toThrow('Malformed packed formula cells');
    });
});

describe('plan_workbook_formula_recalculation', () => {
    it('marks an edited formula itself stale while its replacement is pending', () => {
        const plan = plan_workbook_formula_recalculation(
            [{ formulaCells: [0, 0] }],
            [{
                sheetIndex: 0,
                row: 0,
                column: 0,
                value: '=10+10',
                writesFormula: true,
            }],
        );

        expect(plan.impact.forSheet(0).has(0, 0)).toBe(true);
        expect(plan.targets).toEqual([{ sheetIndex: 0, row: 0, column: 0 }]);
    });

    it('flags an edit that would make a saved workbook exceed the formula cap', () => {
        const formulaCells: number[] = [];
        for (let row = 0; row < MAX_WORKBOOK_FORMULAS; row += 1) {
            formulaCells.push(row, 0);
        }
        const plan = plan_workbook_formula_recalculation(
            [{ formulaCells }],
            [{
                sheetIndex: 0,
                row: MAX_WORKBOOK_FORMULAS,
                column: 0,
                value: '=1',
                writesFormula: true,
            }],
        );

        expect(plan.formulaLimitExceeded).toBe(true);
        expect(plan.targets).toEqual([{
            sheetIndex: 0,
            row: MAX_WORKBOOK_FORMULAS,
            column: 0,
        }]);
    });

    it('can replace a volatile formula with another elsewhere at the workbook limit', () => {
        const cells: number[] = [];
        for (let i = 0; i < MAX_WORKBOOK_FORMULAS; i++) cells.push(i, 0);
        const plan = plan_workbook_formula_recalculation([{
            formulaCells: cells, formulaCache: { onEdit: cells, outputs: [] },
        }], [
            { sheetIndex: 0, row: 0, column: 0, value: '1', writesFormula: false },
            { sheetIndex: 0, row: 0, column: 1, value: '=NOW()', writesFormula: true },
        ]);
        expect(plan.formulaLimitExceeded).toBe(false);
        expect(plan.targets).toHaveLength(MAX_WORKBOOK_FORMULAS);
    });

    it('preflights the final edited range-reference budget', () => {
        const values: Record<string, string> = {};
        const ranges = Array.from(
            { length: 501 },
            (_, index) => `A${index + 1}:B${index + 1}`,
        ).join(',');
        for (let row = 0; row < 200; row += 1) {
            values[`${row}:0`] = `=SUM(${ranges})`;
        }

        expect(() => assert_safe_workbook_formula_edits(
            [{ name: 'Sheet1' }],
            [{ sheetIndex: 0, values }],
        )).toThrow('Workbook has too many formula ranges to index safely');
    });

    it('rejects an overlong edited formula before dependency parsing', () => {
        expect(() => assert_safe_workbook_formula_edits(
            [{ name: 'Sheet1' }],
            [{
                sheetIndex: 0,
                values: { '0:0': `=${"'".repeat(8_193)}` },
            }],
        )).toThrow('Formula exceeds Excel\'s maximum length');
    });

    it('does not admit rich text beginning with equals as a formula', () => {
        expect(() => assert_safe_workbook_formula_edits(
            [{ name: 'Sheet1' }],
            [{
                sheetIndex: 0,
                values: { '0:0': `=${'x'.repeat(8_193)}` },
                isFormulaValue: () => false,
            }],
        )).not.toThrow();
    });

    it('does not count formula-shaped rich text as a formula target', () => {
        const formulaCells: number[] = [];
        for (let row = 0; row < MAX_WORKBOOK_FORMULAS; row += 1) {
            formulaCells.push(row, 0);
        }
        const plan = plan_workbook_formula_recalculation(
            [{ formulaCells }],
            [{
                sheetIndex: 0,
                row: MAX_WORKBOOK_FORMULAS,
                column: 1,
                value: '=literal',
                writesFormula: false,
            }],
        );

        expect(plan.formulaLimitExceeded).toBe(false);
        expect(plan.targets).toEqual([]);
    });
});
