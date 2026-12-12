import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { compile_workbook_formula_graph } from '../formula-dependencies';
import { parse_xlsx } from '../parse-xlsx';
import { EMPTY_PENDING_STRUCTURAL_CHANGES } from '../pending-changes';
import { formula_display, layout_affected_formula_cells, webview_formula_workbook } from '../webview/formula-anchor-model';
import { delete_columns, delete_rows } from '../webview/pending-row-store';
import { source_row_layout } from '../worksheet-layout';
import { create_workbook_budget, MAX_WORKBOOK_FORMULA_RANGES, MAX_XLSX_FORMULA_CHARACTERS } from '../spreadsheet-safety';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import * as formulas from '../xlsx-formula';
import type { FormulaCacheDependencies } from '../xlsx-formula-cache';
import { collect_formula_dependencies } from '../xlsx-formula-dependencies';
import { write_xlsx_workbook_cell_edits as save } from '../xlsx-package';
import { run_xlsx_workbook_write_job } from '../xlsx-workbook-write-job';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';
import { open_xlsx, part_text } from './helpers/xlsx-viewer';
import { fake_viewer_host } from './mocks/host-ports';
import * as vscode from './mocks/vscode';

afterEach(() => {
    for (const panel of vscode.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode.__reset();
    simulate_process_restart_for_tests();
});

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'cache-ranges', name + '.xlsx'));
const names = ['Data', 'Q1', "L'été ΟΣ", 'Other', 'S'];
function collect(formula: string, budget = create_workbook_budget()) {
    const formulaDependencies: number[] = [], optionalFormulaDependencies: number[] = [];
    const formulaCache: FormulaCacheDependencies = { onEdit: [], outputs: [] };
    collect_formula_dependencies(budget, formula, 0, 5, 0, names,
        formulaDependencies, optionalFormulaDependencies, formulaCache);
    return { formulaDependencies, optionalFormulaDependencies, formulaCache };
}

describe('range operators in formula cache dependencies', () => {
    it('keeps ordinary formulas off the structural tokenizer and scans each candidate once', () => {
        const lex = vi.spyOn(formulas, 'formula_reference_tokens');
        for (let i = 1; i <= 5000; i++) {
            collect(`=A${i}+B${i}`);
            collect(`=SUM(A${i}:A${i + 3})+Data!D1`);
            collect('=SUM(Data!$A:$C)+SUM($1:3)+LEN("A1 : A3")');
        }
        expect(lex).not.toHaveBeenCalled();
        collect('=SUM(A2 : A4,Data!A1:Data!A3,Data:Other!A1)');
        collect('=SUM(A2:INDEX(B2:B4,3))');
        expect(lex).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['A2 : A4', 0], ['A4: A2', 0], ['$A2\t:\nA$4', 0], ['Data!A4:DATA!A2', 0],
        ['Q1!A2:Q1!A4', 1], ["'L''été ΟΣ'!$A$4 : 'L''été οσ'!A2", 2],
    ] as const)('covers the endpoints and interior of %s only', (range, sheetIndex) => {
        const sheet = collect('=SUM(' + range + ')');
        expect(sheet.formulaCache.ranges).toEqual([0, 5, sheetIndex, 1, 0, 3, 0]);
        const graph = compile_workbook_formula_graph([sheet, {}, {}, {}, {}]);
        const hit = (row: number, column = 0) => graph.invalidatedBy([{ sheetIndex, row, column }]).size;
        expect([0, 1, 2, 3, 4].map(row => hit(row))).toEqual([0, 1, 1, 1, 0]);
        expect(hit(2, 1)).toBe(0);
    });

    it('normalizes whole axes and deduplicates against direct, supplemental and 3D records', () => {
        expect(collect('=SUM($4 : $2,Data!2:Data!4)').formulaCache.ranges).toEqual([0, 5, 0, 1, 0, 3, 16383]);
        expect(collect('=SUM(S!C:S!A)').formulaCache.ranges).toEqual([0, 5, 4, 0, 0, 1048575, 2]);
        expect(collect('=SUM(A2:A4,A4 : A2,Data!A2:Data!A4)').formulaCache.ranges).toBeUndefined();
        const span = collect('=SUM(Data:Q1!A2:A4,Data!A4 : Data!A2)');
        expect(span.optionalFormulaDependencies).toHaveLength(14);
        expect(span.formulaCache.ranges).toBeUndefined();
        expect(span.formulaCache.onEdit).toEqual([]);
    });

    it.each(['A2:INDEX(B2:B4,3)', 'INDEX(A:A,2):B4', 'A2:(B4)', '(A2):B4',
        'A1:B2:C3', 'A2:SomeName', 'SomeName:B4', 'Data!A2:Other!A4', 'A1:LOG10 (B1)',
        'A2 : B4#', 'A2:B4#', 'A2:Table[Col]'])('invalidates an unresolved operand on any edit in %s', range => {
        expect(collect('=SUM(' + range + ')').formulaCache.onEdit).toEqual([0, 5]);
    });

    it.each([
        '=SUMIF(A1:A10,">1",B1)',
        '=IF(1,_xlfn.AVERAGEIF (A1:A10,">1",B1),0)',
        '=SUMIF(A10 : $A1,IF(C1,"x,y","z"), B$1 : B2 )',
    ])('resizes the third argument only as far as the criteria in %s', formula => {
        const sheet = collect(formula);
        expect(sheet.formulaCache.onEdit).toEqual([]);
        expect(sheet.formulaCache.ranges?.slice(-7)).toEqual([0, 5, 0, 0, 1, 9, 1]);
        const graph = compile_workbook_formula_graph([sheet]);
        const hit = (row: number, column: number) => graph.invalidatedBy([{ sheetIndex: 0, row, column }]).size;
        expect([hit(6, 1), hit(9, 1), hit(10, 1), hit(6, 2)]).toEqual([1, 1, 0, 0]);
    });

    it.each(['B1:C3', 'C3 : B1', 'Data!B1:Data!C3', 'B1 : C3', 'Data!B1 : C3'])(
        'indexes only the read portion of %s unless another operand reads the whole range', range => {
            const resized = 'SUMIF(A1:A3,1,' + range + ')';
            const hit = (formula: string, row: number, column: number) =>
                compile_workbook_formula_graph([collect('=' + formula)]).invalidatedBy([{ sheetIndex: 0, row, column }]).size;
            expect(hit(resized, 1, 1)).toBe(1);
            expect(hit(resized, 1, 2)).toBe(0);
            expect(hit(resized, 2, 2)).toBe(0);
            expect(hit(resized + '+SUM(' + range + ')', 1, 2)).toBe(1);
            expect(hit('SUM(B1:C3)+' + resized, 1, 2)).toBe(1);
            expect(hit(resized + '+C3', 2, 2)).toBe(1);
        });

    it('keeps the written range charged when a conditional read shrinks to a point', () => {
        const budget = create_workbook_budget();
        const sheet = collect('=AVERAGEIF(A1,1,B1:C3)', budget);
        expect(budget.total_formula_ranges).toBe(1);
        expect(budget.total_formula_references).toBe(2);
        const graph = compile_workbook_formula_graph([sheet]);
        expect(graph.invalidatedBy([{ sheetIndex: 0, row: 0, column: 1 }]).size).toBe(1);
        expect(graph.invalidatedBy([{ sheetIndex: 0, row: 1, column: 1 }]).size).toBe(0);
    });

    it('resolves nested conditional calls in one pass with separate cross-sheet rectangles', () => {
        const formula = "=SUMIF(A1:B3,AVERAGEIF(Q1!A1:A4,{1,2},S!B2),'L''été ΟΣ'!C5)";
        const sheet = collect(formula);
        expect(sheet.formulaCache.onEdit).toEqual([]);
        const graph = compile_workbook_formula_graph([sheet, {}, {}, {}, {}]);
        const hit = (sheetIndex: number, row: number, column: number) =>
            graph.invalidatedBy([{ sheetIndex, row, column }]).size;
        expect([hit(4, 4, 1), hit(4, 5, 1), hit(2, 6, 3), hit(2, 7, 3), hit(2, 6, 4)]).toEqual([1, 0, 1, 0, 0]);
    });

    it.each(['=COUNTIFS(A1:A10,">1",B1,"<5")', '=COUNTIF(A1:A10,1)', '=SUMIFS(B1,A1:A10,1)',
        '=AVERAGEIFS(B1,A1:A10,1)', '=SUMIF(A1:A10,1)', '=AVERAGEIF(A1:A10,1,B1:B10)'])(
        'needs no additional dependency for %s', formula => {
            expect(collect(formula).formulaCache).toEqual({ onEdit: [], outputs: [] });
        });

    it.each(['=SUMIF(A1:A10,1,INDEX(B:B,1))', '=AVERAGEIF(Units,1,B1)', '=SUMIF(A1,1,Totals)',
        '=SUMIF(A1:A10,1,OFFSET(B1,0,0))', '=SUMIF(A1:A10,1,Missing!B1)'])('falls back for an unresolved range in %s', formula => {
        expect(collect(formula).formulaCache.onEdit).toEqual([0, 5]);
    });

    it('tokenizes nested conditional ranges once and charges the resized rectangle once', () => {
        const lex = vi.spyOn(formulas, 'formula_reference_tokens');
        const budget = create_workbook_budget();
        const formula = '=' + 'SUMIF(A1:A3,'.repeat(400) + '1' + ',B1)'.repeat(400);
        expect(collect(formula, budget).formulaCache.ranges).toEqual([0, 5, 0, 0, 1, 2, 1]);
        expect(lex).toHaveBeenCalledTimes(1);
        expect(budget.collected_supplemental_ranges).toBe(1);
        budget.collected_supplemental_ranges = MAX_WORKBOOK_FORMULA_RANGES;
        expect(collect(formula, budget).formulaCache).toEqual({ onEdit: [0, 5], outputs: [] });
    });

    it('does not split a non-BMP name into an apparent column and a suffix', () => {
        const formula = '=SUM(FOO : B𠀋)';
        expect(collect(formula).formulaCache).toEqual({ onEdit: [0, 5], outputs: [] });
        expect(formulas.translate_a1_formula(formula, 1, 1)).toBe(formula);
    });

    it('targets a cross-sheet total when a row deletion shortens its double-qualified range', () => {
        const formula = '=SUM(Q1!A2:Q1!A4)';
        const change = delete_rows(EMPTY_PENDING_STRUCTURAL_CHANGES, {
            worksheet: { sheetIndex: 1, sheetName: 'Q1' }, bodyStart: 0, sourceRowCount: 4,
            sourceColumnCount: 6, bodyViewTransformed: false,
        }, [{ kind: 'source', sourceRow: 2 }]);
        if (!change.ok) throw new Error(change.refusal.message);
        const sheets = names.map(name => ({ name, sourceRowCount: 4, columnCount: 6 }));
        const workbook = webview_formula_workbook(true, sheets, index => index === 1 ? change.outcome.next : undefined);
        expect(formula_display(formula, undefined, workbook, 0)).toEqual({ kind: 'text', text: '=SUM(Q1!A2:Q1!A3)' });
        expect(layout_affected_formula_cells(workbook, [collect(formula), collect('=SUM(Data!A2:Data!A4)')]))
            .toEqual([{ sheetIndex: 0, row: 0, column: 5 }]);
    });

    it('clears all caches only when the supplemental range reaches a grouped output', () => {
        const sheet = collect('=SUM(A2 : A4)');
        sheet.formulaCache.outputs.push({ firstRow: 0, firstColumn: 5, lastRow: 1, lastColumn: 5 });
        const graph = compile_workbook_formula_graph([
            { ...sheet, formulaCells: [0, 5, 0, 6] }, { formulaCells: [1, 0] },
        ]);
        const impact = graph.invalidatedBy([{ sheetIndex: 0, row: 2, column: 0 }]);
        expect(impact.clearOnly).toBe(true);
        expect(impact.size).toBe(3);
        expect(graph.invalidatedBy([{ sheetIndex: 0, row: 4, column: 0 }]).size).toBe(0);
    });

    it('leaves external ranges, strings and structured column labels alone', () => {
        for (const formula of ['=SUM([1]Data!A2 : A4)', "=SUM('[Book]Data'!A2 : A4)", '=SUM([1]Data!A2:[1]Data!A4)',
            '=LEN("A1:INDEX(B1:B3,3)")', '=LEN("SUMIF(A:A,1,B1)")', '=SUM(Table[[First]:[Last]])']) {
            const sheet = collect(formula);
            expect(sheet.formulaDependencies, formula).toEqual([]);
            expect(sheet.formulaCache, formula).toEqual({ onEdit: [], outputs: [] });
        }
    });

    it('falls back on collection exhaustion without spending ordinary or 3D capacity', () => {
        const budget = create_workbook_budget();
        budget.collected_supplemental_ranges = MAX_WORKBOOK_FORMULA_RANGES;
        const sheet = collect('=SUM(A1 : A3,Data:Q1!C1:C2)', budget);
        expect(sheet.formulaCache).toEqual({ onEdit: [0, 5], outputs: [] });
        expect(sheet.optionalFormulaDependencies).toHaveLength(14);
        expect(budget.total_formula_ranges).toBe(0);
    });

    it('keeps Header Row and 3D dependencies ahead of supplemental ranges across sheets', () => {
        const full: number[] = [];
        for (let i = 0; i < MAX_WORKBOOK_FORMULA_RANGES - 2; i++) full.push(i, 7, 0, 0, 0, 1, 0);
        const sheet = collect('=SUM(C2 : C4)');
        for (const active of [true, false]) {
            const graph = compile_workbook_formula_graph([sheet, {
                sourceRowCount: 5, columnNames: ['Cost'], excelFirstRowHeader: { active, sourceRow: 0 },
                formulaDependencies: full,
                structuredFormulaReferences: { names: ['Cost'], references: [0, 4, 1, 0, 0] },
                optionalFormulaDependencies: [0, 3, 1, 8, 0, 9, 0],
            }]);
            const result = graph.invalidatedBy([{ sheetIndex: 0, row: 50, column: 3 }]);
            expect(result.forSheet(0).has(0, 5)).toBe(active);
            expect(result.forSheet(1).size).toBe(0);
            expect(graph.invalidatedBy([{ sheetIndex: 1, row: 9, column: 0 }]).forSheet(1).has(0, 3)).toBe(true);
            expect(graph.invalidatedBy([{ sheetIndex: 1, row: 2, column: 0 }]).forSheet(1).has(0, 4)).toBe(active);
        }
    });
});

// Inspect the stored XML, the dense reader and the streaming source. Missing
// caches must reopen as pending, never as an old number or a blank literal.
async function check(bytes: Uint8Array, expectations: Record<number, Record<string, number | null>>) {
    const dense = (await parse_xlsx(bytes)).data.sheets;
    const streaming = await XlsxDataSource.create(bytes);
    for (const [index, cells] of Object.entries(expectations)) {
        const xml = part_text(bytes, 'xl/worksheets/sheet' + (+index + 1) + '.xml')!;
        for (const [ref, value] of Object.entries(cells)) {
            const stored = xml.match(new RegExp('<c r="' + ref + '"[^>]*>([\\s\\S]*?)</c>'))?.[1];
            expect(stored, ref).toContain('<f');
            const row = Number(ref.slice(1)) - 1, col = ref.charCodeAt(0) - 65;
            const parsed = dense[+index].rows[row][col];
            const rendered = streaming.read_rows(+index, row, 1).rows[0][col];
            if (value === null) {
                expect(stored, ref).not.toContain('<v>');
                expect(parsed?.formulaResultPending, ref).toBe(true);
                expect(rendered?.formulaResultPending, ref).toBe(true);
            } else {
                expect(stored, ref).toContain('<v>' + value + '</v>');
                expect(parsed?.raw, ref).toBe(value);
                expect(rendered?.raw, ref).toBe(String(value));
            }
        }
    }
}

async function writes(raw: Uint8Array, sheetIndex: number, row: number, col: number, base: string) {
    const changes = [{ sheetIndex, edits: [{ row, col, value: '30' }] }];
    const sheets = (await parse_xlsx(raw)).data.sheets;
    const viewer = await open_xlsx(raw, { host: {
        ...fake_viewer_host, xlsxWorkbookWriter: { async write(job) { return run_xlsx_workbook_write_job(structuredClone(job)); } },
    } });
    expect((await viewer.save([{ sheetIndex, cells: { [row + ':' + col]: { value: '30', base } } }])).success).toBe(true);
    return [save(raw, changes), save(raw, changes, { formulaDependencies: sheets }), viewer.file.bytes];
}

describe('saved range caches', () => {
    it('clears the interior readers, their dependents and function-valued corners', async () => {
        const results = await writes(fixture('ranges'), 0, 2, 0, '3');
        for (const [i, bytes] of results.entries()) {
            await check(bytes, {
                0: { D1: null, D2: null, D3: i === 2 ? 36 : null, D4: null, D5: null, D6: null, D10: 7, D11: 23, D12: null },
                2: { A1: null, A2: null, A3: null, A4: null, A5: null, A8: 9, A9: null, A10: null, A11: null },
            });
        }
    });

    it('clears conditional reads resized past B1 while leaving unrelated ranges intact', async () => {
        for (const bytes of await writes(fixture('ranges'), 0, 6, 1, '7')) {
            await check(bytes, {
                0: { D1: 9, D2: 9, D3: 9, D7: null, D8: null, D9: null, D12: 9 },
                2: { A1: 9, A2: 9, A3: 10, A4: 10, A6: null, A7: null, A9: 18, A10: null, A11: null },
            });
        }
    });

    it('preserves oversized SUMIF and AVERAGEIF caches outside their actual read area', async () => {
        for (const bytes of await writes(fixture('oversized'), 0, 1, 2, '5')) {
            await check(bytes, { 0: { D1: 60, D2: 20, D3: 80, D4: null, D5: null } });
        }
    });

    it('clears oversized SUMIF and AVERAGEIF caches inside their actual read area', async () => {
        for (const bytes of await writes(fixture('oversized'), 0, 1, 1, '20')) {
            await check(bytes, { 0: { D1: null, D2: null, D3: null, D4: null, D5: null } });
        }
    });

    it('resolves repeated quoted Unicode qualifiers without changing other sheets', async () => {
        for (const bytes of await writes(fixture('ranges'), 1, 2, 0, '3')) {
            await check(bytes, {
                0: { D1: 9, D2: 9, D7: 55, D8: 5.5, D9: 10 },
                2: { A1: 9, A2: 9, A6: 56, A7: 6.5, A8: null, A9: null },
            });
        }
    });

    it('compacts only range colons when a column deletion unshares an overlength follower', async () => {
        // The allowed generators cannot produce this shared master and its textless followers.
        const prefix = 'SUM(Inputs!Z : Z)+N("Z : Z")' + ('+N("' + 'x'.repeat(240) + '")').repeat(33);
        const master = prefix + '+N("' + 'x'.repeat(MAX_XLSX_FORMULA_CHARACTERS - prefix.length - 6) + '")';
        const input = build_fixture_xlsx({ sheets: [
            { name: 'Calc', body: '<sheetData>' + row(1, [
                cell('A1', { f: master, shared: { si: 0, ref: 'A1:C1' }, v: 3 }),
                cell('B1', { f: '', shared: { si: 0 }, v: 4 }),
                cell('C1', { f: '', shared: { si: 0 }, v: 5 }),
            ]) + '</sheetData>' },
            { name: 'Inputs', body: '<sheetData>' + row(1, [cell('Z1', 3), cell('AA1', 4), cell('AB1', 5)]) + '</sheetData>' },
        ] });
        const sheets = (await parse_xlsx(input)).data.sheets;
        expect(sheets[0].rows[0][2]?.formula).toHaveLength(MAX_XLSX_FORMULA_CHARACTERS + 3);
        const removed = delete_columns(EMPTY_PENDING_STRUCTURAL_CHANGES, {
            worksheet: { sheetIndex: 0, sheetName: 'Calc' }, bodyStart: 0, sourceRowCount: 1,
            sourceColumnCount: 3, bodyViewTransformed: false,
        }, [{ kind: 'source', sourceColumn: 1 }]);
        if (!removed.ok) throw new Error(removed.refusal.message);
        const changes = removed.outcome.next;
        const output = save(input, [], { structure: {
            anchors: sheets.map((sheet, sheetIndex) => ({
                target: { sheetIndex, sheetName: sheet.name }, name: sheet.name, bodyStart: 0,
                sourceRowCount: 1, sourceColumnCount: sheet.columnCount,
                ...(sheetIndex === 0 ? { changes } : {}),
            })),
            worksheets: [{
                sheetIndex: 0,
                layout: { bodyStart: 0, rowLayout: source_row_layout(0, 1), columnLayout: changes.columnLayout! },
                insertedRowFormats: new Map(), appendedRowFormats: [], insertedColumnFormats: new Map(),
            }],
        } });
        const xml = part_text(output, 'xl/worksheets/sheet1.xml')!;
        expect(xml).not.toContain('t="shared"');
        expect(xml).toContain('SUM(Inputs!AB:AB)');
        const expected = '=' + master.replace('Inputs!Z : Z', 'Inputs!AB:AB');
        const dense = (await parse_xlsx(output)).data.sheets[0].rows[0];
        expect(dense[0]?.formula).toBe('=' + master);
        expect(dense[1]?.formula).toBe(expected);
        expect((await XlsxDataSource.create(output)).read_rows(0, 0, 1).rows[0][1]?.formula).toBe(expected);
    });

    it('allows a generated follower to widen Z to AA past the stored formula limit', async () => {
        // The generators cannot write shared masters and textless followers with chosen caches.
        const book = (text: string) => build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
            + row(1, [cell('A1', { f: text, shared: { si: 0, ref: 'A1:B1' }, v: 3 }),
                cell('B1', { f: '', shared: { si: 0 }, v: 4 }), cell('C1', { f: 'B1+1', v: 5 })])
            + row(2, [cell('Z2', 3), cell('AA2', 4)]) + '</sheetData>' }] });
        const master = 'SUM(Z : Z'.padEnd(MAX_XLSX_FORMULA_CHARACTERS - 1) + ')';
        const raw = book(master);
        const follower = '=' + master.replace('Z : Z', 'AA : AA');
        expect((await parse_xlsx(raw)).data.sheets[0].rows[0][1]?.formula).toBe(follower);
        expect((await XlsxDataSource.create(raw)).read_rows(0, 0, 1).rows[0][1]?.formula).toBe(follower);
        for (const bytes of await writes(raw, 0, 1, 26, '4')) await check(bytes, { 0: { A1: 3, B1: null, C1: null } });
        const too_long = book('+' + master);
        await expect(parse_xlsx(too_long)).rejects.toThrow(/maximum length/);
        await expect(XlsxDataSource.create(too_long)).rejects.toThrow(/maximum length/);
        expect(() => save(too_long, [{ sheetIndex: 0, edits: [{ row: 1, col: 26, value: '30' }] }]))
            .toThrow(/maximum length/);
    });

    it.each(['A1 : A3', 'Data!A1:Data!A3'])('translates shared followers of %s', async range => {
        // The permitted generators do not emit shared masters with a chosen
        // spelling and independently cached follower values.
        const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
            + row(1, [cell('A1', 1), '<c r="B1"><f t="shared" si="0" ref="B1:B2">SUM(' + range + ')</f><v>6</v></c>'])
            + row(2, [cell('A2', 2), '<c r="B2"><f t="shared" si="0"/><v>9</v></c>'])
            + row(3, [cell('A3', 3)]) + row(4, [cell('A4', 4)]) + '</sheetData>' }] });
        for (const bytes of await writes(raw, 0, 3, 0, '4')) await check(bytes, { 0: { B1: 6, B2: null } });
    });
});

it('saves and reopens at the range limit, including a replacement formula', async () => {
    const raw = fixture('full');
    const sheets = (await parse_xlsx(raw)).data.sheets;
    expect(sheets[0].formulaCache?.ranges).toBeUndefined();
    expect(sheets[0].formulaCache?.onEdit).toEqual([0, 1]);
    const before = sheets[0].rows[0][4]!.formula!;
    const replacement = before.replace('C1:C2', 'C1:C4');
    const changes = [{ sheetIndex: 0, edits: [{ row: 0, col: 4, value: replacement }] }];
    const viewer = await open_xlsx(raw);
    expect((await viewer.save([{ sheetIndex: 0, cells: { '0:4': { value: replacement, base: before } } }])).success).toBe(true);
    for (const bytes of [save(raw, changes), save(raw, changes, { formulaDependencies: sheets }), viewer.file.bytes]) {
        expect(part_text(bytes, 'xl/worksheets/sheet1.xml')).toContain('SUM(C1:C4,');
        await check(bytes, { 0: { B1: null, B2: null, E2: 0 } });
    }
}, 90_000);
