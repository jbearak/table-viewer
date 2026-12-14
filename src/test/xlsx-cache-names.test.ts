import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { calculate_workbook_formulas_bounded as calculate } from '../formula-calculation';
import { compile_workbook_formula_graph as compile, plan_workbook_formula_recalculation as plan } from '../formula-dependencies';
import { plan_formula_move } from '../formula-move-impact';
import { apply_worksheet_edits } from '../ooxml-surgery/worksheet-edit';
import { parse_xlsx } from '../parse-xlsx';
import { EMPTY_PENDING_STRUCTURAL_CHANGES } from '../pending-changes';
import { create_workbook_budget, MAX_WORKBOOK_FORMULA_RANGES, MAX_WORKBOOK_FORMULA_REFERENCES } from '../spreadsheet-safety';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import { layout_affected_formula_cells, webview_formula_workbook } from '../webview/formula-anchor-model';
import { delete_rows } from '../webview/pending-row-store';
import { defined_name_collector } from '../xlsx-defined-names';
import * as formulas from '../xlsx-formula';
import { collect_formula_dependencies } from '../xlsx-formula-dependencies';
import { create_xlsx_formula_write_plan, write_xlsx_workbook_cell_edits as save } from '../xlsx-package';
import { run_xlsx_workbook_write_job, xlsx_workbook_write_job as job } from '../xlsx-workbook-write-job';

const run = (request: Parameters<typeof run_xlsx_workbook_write_job>[0]) => run_xlsx_workbook_write_job(request).bytes;
import { ZipPackage } from '../zip-package';
import { check, writes } from './helpers/xlsx-cache';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';
import { open_xlsx, part_text } from './helpers/xlsx-viewer';
import * as vscode from './mocks/vscode';

afterEach(() => {
    for (const panel of vscode.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode.__reset();
    simulate_process_restart_for_tests();
});

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'cache-names', name + '.xlsx'));
const sheets = async (bytes: Uint8Array) => (await parse_xlsx(bytes)).data.sheets;
const edits = [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '8' }] }];
const roots = [{ sheetIndex: 0, row: 0, column: 0, value: '8', writesFormula: false }];

describe('workbook and worksheet names', () => {
    it('resolves [0] inside a quoted sheet qualifier for names, aliases and their cell references', async () => {
        for (const bytes of await writes(fixture('quoted-book'), 0, 0, 0, '5')) {
            await check(bytes, { 1: { A1: null, B1: null, C1: null, D1: 12, E1: 12, F1: 8, G1: null } });
        }
    });

    it('keeps a qualified error literal independent while tracking a live IFERROR fallback', async () => {
        for (const bytes of await writes(fixture('error-operands'), 0, 0, 0, '5')) {
            await check(bytes, { 0: { B1: 42, C1: null, D1: 42 } });
        }
    });

    it('verifies legacy results against replacement formulas instead of their old named inputs', async () => {
        const raw = fixture('replace-reader');
        const legacy = (await sheets(raw)).map(({ formulaCache, ...rest }) => rest);
        const changes = [{ sheetIndex: 0, edits: [...edits[0].edits, { row: 0, col: 1, value: '=A1+1' }] }];
        const inputs = [...roots, { sheetIndex: 0, row: 0, column: 1, value: '=A1+1', writesFormula: true }];
        const planned = plan(legacy, inputs);
        const results = calculate(await XlsxDataSource.create(raw), { edits: inputs, targets: planned.targets });
        const prior = create_xlsx_formula_write_plan(planned, results, true);
        for (const bytes of [save(raw, changes, { formulaWritePlan: prior }),
            run(structuredClone(job(raw, changes, { formulaWritePlan: prior })))]) {
            await check(bytes, { 0: { B1: 9, C1: 10, D1: 9, E1: 10 } });
        }
    });

    it('rejects stale results when a replacement introduces a named input or a downstream edge', async () => {
        const raw = fixture('replace-reader');
        const legacy = (await sheets(raw)).map(({ formulaCache, ...rest }) => rest);
        const changes = [{ sheetIndex: 0, edits: [...edits[0].edits,
            { row: 0, col: 3, value: '=Units' }, { row: 0, col: 2, value: '=D1+1' },
            { row: 0, col: 5, value: '=Units' }, { row: 0, col: 6, value: '=F1+1' }] }];
        const inputs = changes[0].edits.map(({ row, col, value }) => ({
            sheetIndex: 0, row, column: col, value, writesFormula: value.startsWith('='),
        }));
        const results = [2, 3, 4, 5, 6].map(column => ({ sheetIndex: 0, row: 0, column, value: '99' }));
        const prior = create_xlsx_formula_write_plan(plan(legacy, inputs), results, true);
        await check(save(raw, changes, { formulaWritePlan: prior }), {
            0: { B1: null, C1: null, D1: null, E1: null, F1: null, G1: null },
        });
    });

    it('keeps LET and LAMBDA locals in print-area workbooks and standalone edits', async () => {
        const raw = fixture('lexical');
        expect(part_text(raw, 'xl/workbook.xml')).toContain('_xlnm.Print_Area');
        for (const bytes of await writes(raw, 0, 0, 2, '5')) {
            await check(bytes, { 0: { B1: 2, B2: 3, B3: 2, B4: 1, B5: 2, B6: 1, B7: 1, B8: 1, B9: 2, B10: 2 } });
        }
        const sheet = ZipPackage.open(raw).read('/xl/worksheets/sheet1.xml')!;
        const result = apply_worksheet_edits({
            worksheet_xml: sheet, relationships_xml: null, cell_edits: [{ row: 0, col: 2, value: '9' }],
            write_options: { datemode: 0, is_date_style: () => false, sheet_name: 'Data' },
        });
        expect(new TextDecoder().decode(result.worksheet_xml).match(/<\/f><v>/g)).toHaveLength(11);
        // MAKEARRAY only reads its own row and column parameters.
        expect(compile(await sheets(raw)).invalidatedBy(roots).size).toBe(10);
    });

    it('resolves index-zero sheet qualifiers in formulas and aliases and exempts only local calls', async () => {
        const raw = fixture('qualifiers');
        for (const bytes of await writes(raw, 0, 0, 0, '1')) {
            await check(bytes, { 1: { B1: null, B2: 2, B3: 3, B4: null, B5: 2, B6: 10,
                B7: null, B8: 6, B9: null, B10: null } });
        }
    });

    it('binds a quoted index-zero sheet in a reader and in an alias', async () => {
        for (const bytes of await writes(fixture('qualifiers'), 0, 1, 0, '2')) {
            await check(bytes, { 1: { B1: 1, B2: null, B3: 3, B4: 1, B5: null, B6: 10 } });
        }
    });

    it('binds non-ASCII name starts and continuations and seeds unreadable identifiers', async () => {
        // The allowed generators reject symbol-only names such as €.
        const raw = build_fixture_xlsx({
            definedNames: '<definedName name="€">Data!$A$1</definedName>'
                + '<definedName name="A1€">€</definedName><definedName name="💡Rate">3</definedName>',
            sheets: [{ name: 'Data', body: '<sheetData>' + row(1, [cell('A1', 5),
                cell('B1', { f: '€', v: 5 }), cell('C1', { f: 'A1€', v: 5 }),
                cell('D1', { f: '💡Rate', v: 3 }), cell('E1', { f: 'B1+1', v: 6 }),
                cell('F1', { f: 'Data!~', v: 4 }), cell('G1', 7)]) + '</sheetData>' }],
        });
        for (const bytes of await writes(raw, 0, 0, 0, '5')) {
            await check(bytes, { 0: { B1: null, C1: null, D1: 3, E1: null, F1: null } });
        }
        await check(save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 6, value: '0' }] }]),
            { 0: { B1: 5, C1: 5, D1: 3, E1: 6, F1: null } });
    });

    it('clears direct, alias, cyclic, relative and local readers while preserving an unrelated global', async () => {
        for (const bytes of await writes(fixture('basic'), 0, 2, 0, '5')) {
            await check(bytes, {
                0: { B4: null, B5: 2 },
                1: { A3: null, A4: null, B1: null, B2: null, B3: null, B4: null, B5: null },
            });
        }
    });

    it('uses all tabs for localSheetId and distinguishes local, workbook and external qualifiers', async () => {
        const raw = fixture('scopes');
        expect(part_text(raw, 'xl/workbook.xml')).toContain('localSheetId="2"');
        for (const bytes of await writes(raw, 0, 0, 0, '1')) {
            await check(bytes, { 1: { B1: 2, B2: 2, C1: null, C2: 11, C3: 3, C4: 3 }, 2: { B1: 3, B2: 3 } });
        }
        const graph = compile(await sheets(raw));
        const hit = (sheetIndex: number, row: number) => graph.invalidatedBy([{ sheetIndex, row, column: 0 }]);
        expect([...hit(0, 1).forSheet(1).keys()]).toEqual(['0:1', '1:1']);
        expect(hit(0, 1).forSheet(2).size).toBe(0);
        expect([...hit(0, 2).forSheet(1).keys()]).toEqual(['2:2', '3:2']);
        expect(hit(0, 2).forSheet(2).size).toBe(2);
        for (const sheet of [1, 2]) {
            // The leading ! in !$A1 resolves independently in each worksheet.
            expect(hit(sheet, 1048575).forSheet(sheet).has(2, 1)).toBe(true);
            expect(hit(sheet, 1048575).forSheet(3 - sheet).size).toBe(0);
        }
    });

    it('seeds table references, volatile aliases and unresolved tokens but keeps a stable named LAMBDA', async () => {
        const raw = fixture('opaque');
        expect(save(raw, [])).toBe(raw);
        const graph = compile(await sheets(raw));
        expect(graph.invalidatedBy([]).size).toBe(0);
        expect(graph.invalidatedBy(roots, { dependenciesOnly: true }).size).toBe(0);
        for (const bytes of await writes(raw, 0, 0, 1, '2')) {
            await check(bytes, { 0: { C1: null, C2: null, C3: 6, C4: null, C5: 42, C6: 5, C7: null, C8: null } });
        }
    });

    it('follows named criteria in SUMIF and AVERAGEIF, including downstream readers', async () => {
        for (const bytes of await writes(fixture('conditional-names'), 0, 0, 3, '1')) {
            await check(bytes, { 0: { F1: null, G1: null, H1: 2, I1: null, J1: 60, K1: 20 } });
        }
    });

    it('follows a named COUNTIFS range', async () => {
        for (const bytes of await writes(fixture('conditional-names'), 0, 1, 0, '2')) {
            await check(bytes, { 0: { H1: null, I1: null } });
        }
    });

    it('keeps a legacy plan’s ordinary result when the only name is a print area', async () => {
        const raw = fixture('lexical');
        const legacy = (await sheets(raw)).map(({ formulaCache, ...rest }) => rest);
        const prior = create_xlsx_formula_write_plan(plan(legacy, roots),
            [{ sheetIndex: 0, row: 0, column: 3, value: '9' }], true);
        await check(save(raw, edits, { formulaWritePlan: prior }), { 0: { D1: 9 } });
    });

    it('filters only the affected and unresolved name paths out of a mixed legacy plan', async () => {
        const raw = fixture('legacy');
        const legacy = (await sheets(raw)).map(({ formulaCache, ...rest }) => rest);
        const results = ['13', '9', '10', '13', '14', '13'].map((value, i) => ({
            sheetIndex: 0, row: 0, column: i + 2, value,
        }));
        const prior = create_xlsx_formula_write_plan(plan(legacy, roots), results, true);
        for (const bytes of [save(raw, edits, { formulaWritePlan: prior }),
            run(structuredClone(job(raw, edits, { formulaWritePlan: prior })))]) {
            await check(bytes, { 0: { B1: null, C1: null, D1: 9, E1: 10, F1: null, G1: null, H1: null } });
        }
    });

    it('carries coverage across structured clone and rejects an older plan’s stale C1 result', async () => {
        const raw = fixture('plans');
        const source = await sheets(raw);
        const covered = create_xlsx_formula_write_plan(plan(source, roots), [], true);
        const coveredJob = structuredClone(job(raw, edits, { formulaWritePlan: covered }));
        expect(coveredJob.formulaWritePlan?.includesDefinedNames).toBe(true);
        const legacy = source.map(({ formulaCache, ...rest }) => rest);
        const prior = create_xlsx_formula_write_plan(plan(legacy, roots),
            [{ sheetIndex: 0, row: 0, column: 2, value: '13' }], true);
        const oldJob = structuredClone(job(raw, edits, { formulaWritePlan: prior }));
        expect(oldJob.formulaWritePlan?.includesDefinedNames).toBeUndefined();
        for (const bytes of [run(coveredJob), run(oldJob), save(raw, edits, { formulaWritePlan: prior })]) {
            await check(bytes, { 0: { B1: null, C1: null, D1: 2 } });
        }
    });

    it.each(['ISO-8859-1', 'windows-1252', 'unknown-encoding'])(
        'limits cache-only edits on a %s sheet to safe byte deletions', async encoding => {
            // XlsxWriter emits only UTF-8 parts. Keep a real non-ASCII byte
            // next to the edited caches to catch accidental re-encoding.
            const zip = ZipPackage.open(fixture('basic'));
            const path = '/xl/worksheets/sheet2.xml';
            const xml = zip.read_text(path)!.replace('encoding="UTF-8"', 'encoding="' + encoding + '"')
                .replace('<sheetData>', '<!-- café --><sheetData>');
            zip.replace(path, Buffer.from(xml, 'latin1'));
            const raw = zip.write();
            const expected = encoding === 'unknown-encoding' ? xml : xml.replace(/<v>\d+<\/v>/g, '');
            for (const bytes of await writes(raw, 0, 2, 0, '5')) {
                expect(Buffer.from(ZipPackage.open(bytes).read(path)!).toString('latin1')).toBe(expected);
                if (encoding !== 'unknown-encoding') await check(bytes, { 1: { B1: null, B2: null, B3: null } });
            }
            expect(() => save(raw, [{ sheetIndex: 1, edits: edits[0].edits }])).toThrow(/encoded as/);
        });

    it('accepts legacy hints and plans when an unrelated target part is absent', async () => {
        // No producer writes a worksheet relationship with a missing target.
        const zip = ZipPackage.open(fixture('plans'));
        zip.remove('/xl/worksheets/sheet2.xml');
        const raw = zip.write();
        const legacy = (await sheets(raw)).map(({ formulaCache, ...rest }) => rest);
        const prior = create_xlsx_formula_write_plan(plan(legacy, roots), [], true);
        for (const bytes of [save(raw, edits, { formulaDependencies: legacy }), save(raw, edits, { formulaWritePlan: prior })]) {
            await check(bytes, { 0: { B1: null, C1: null, D1: 2 } });
            expect(ZipPackage.open(bytes).read('/xl/worksheets/sheet2.xml')).toBeNull();
        }
    });

    it('clears potential name readers without a workbook catalogue', () => {
        const worksheet_xml = ZipPackage.open(fixture('plans')).read('/xl/worksheets/sheet1.xml')!;
        const result = apply_worksheet_edits({
            worksheet_xml, relationships_xml: null, cell_edits: edits[0].edits,
            write_options: { datemode: 0, is_date_style: () => false, sheet_name: 'Data' },
        });
        const xml = new TextDecoder().decode(result.worksheet_xml);
        expect(xml).toContain('<f>Units</f></c>');
        expect(xml).toContain('<f>B1+A1</f></c>');
        expect(xml).toContain('<f>1+1</f><v>2</v>');
    });

    it.each([8, 65])('retains the cut fallback across %i array outputs', async depth => {
        const source = (await XlsxDataSource.create(fixture('chain' + depth))).meta().sheets;
        const preview = plan_formula_move(source, [
            { sheetIndex: 0, row: 0, column: 0, value: '', writesFormula: false },
            { sheetIndex: 0, row: 0, column: 1, value: '10', writesFormula: false },
        ], [{ sheetIndex: 0, sourceRow: 0, sourceColumn: 0, destinationRow: 0, destinationColumn: 1 }]);
        expect(preview.impact.forSheet(1).has(1, 0)).toBe(true);
        expect(preview.impact.forSheet(1).has(1, 1)).toBe(depth > 64);
        const bytes = save(fixture('chain' + depth), [{ sheetIndex: 0, edits: [
            { row: 0, col: 0, value: '' }, { row: 0, col: 1, value: '10', movedFrom: { row: 0, col: 0 } },
        ] }]);
        await check(bytes, { 1: { A1: null, A2: null, B2: depth > 64 ? null : 2 } });
    });

    it('seeds name readers for a layout-only row deletion and reaches their dependents', async () => {
        const source = (await XlsxDataSource.create(fixture('basic'))).meta().sheets;
        const deleted = delete_rows(EMPTY_PENDING_STRUCTURAL_CHANGES, {
            worksheet: { sheetIndex: 0, sheetName: 'Data' }, bodyStart: 0, sourceRowCount: 5,
            sourceColumnCount: 2, bodyViewTransformed: false,
        }, [{ kind: 'source', sourceRow: 2 }]);
        if (!deleted.ok) throw new Error(deleted.refusal.message);
        const workbook = webview_formula_workbook(true, source, index => index === 0 ? deleted.outcome.next : undefined);
        const layout = layout_affected_formula_cells(workbook, source);
        expect(layout).toContainEqual({ sheetIndex: 1, row: 1, column: 1 });
        expect(compile(source).invalidatedBy(layout).forSheet(1).has(2, 1)).toBe(true);
        expect(layout_affected_formula_cells(webview_formula_workbook(true, source, () => undefined), source)).toEqual([]);
    });
});

describe('binding, traversal and admission', () => {
    const catalogue = (definitions: string, tabs = ['Data']) => defined_name_collector(
        Buffer.from('<workbook><definedNames>' + definitions + '</definedNames></workbook>'), tabs, tabs,
    )!;
    const def = (name: string, text: string) => '<definedName name="' + name + '">' + text + '</definedName>';
    const metadata = (names: ReturnType<typeof catalogue>) => ({ formulaCache: {
        names: names.graph, onEdit: [] as number[], outputs: [],
    } });

    it('uses one direct graph and one yielding traversal for 1,500 distinct chain starts', async () => {
        const raw = fixture('names');
        const source = await sheets(raw);
        const graph = source[0].formulaCache!.names!;
        expect(graph.count).toBe(1500);
        expect(graph.aliases).toHaveLength(1499 * 2);
        expect(graph.readers).toHaveLength(1500 * 4);
        expect(graph.sources).toEqual([0, 0, 0, 0, 0, 0]);
        const walk = compile(source).invalidatedBySteps(roots);
        let step = walk.next();
        let yields = 0;
        while (!step.done) { yields++; step = walk.next(); }
        expect(yields).toBe(2);
        expect(step.value.size).toBe(1500);
        const written = save(raw, edits);
        await check(written, { 0: { B1: null, B1500: null } });
    });

    it('shares context-free chains across 100 calling contexts without flattening or rescanning them', () => {
        // Exercise the collector directly, above the number of tabs a workbook can open.
        const tabs = Array.from({ length: 100 }, (_, i) => 'Tab' + i);
        const definitions = Array.from({ length: 1500 }, (_, i) =>
            def('Alias_' + i, i ? 'Alias_' + (i - 1) : 'Tab0!$A$1')).join('');
        const names = catalogue(definitions, tabs);
        const scan = vi.spyOn(formulas, 'formula_name_uses');
        for (let i = 0; i < tabs.length; i++) names.collect('=Alias_1499', i, 0, 1, {});
        expect(names.graph.count).toBe(1500);
        expect(names.graph.aliases).toHaveLength(1499 * 2);
        expect(scan).toHaveBeenCalledTimes(1600);
        const source = tabs.map((_, i) => i ? {} : metadata(names));
        expect(compile(source).invalidatedBy(roots).size).toBe(100);
    });

    it('matches complete Unicode identifiers and skips literals, external names and 3D qualifiers', () => {
        const names = catalogue(def('ΟΣ𠀋', 'Data!$A$1')
            + def('ΟΣ', 'Data!$B$1'), ['Data', 'Other']);
        const scan = vi.spyOn(formulas, 'formula_name_uses');
        expect(names.collect('=A1+$B2', 0, 0, 4, {})).toBe(false);
        expect(scan).not.toHaveBeenCalled();
        expect(names.collect('=οσ𠀋+SUM(Data:Other!A1)+LEN("ΟΣ")+[1]!ΟΣ', 0, 0, 4, {})).toBe(false);
        expect(names.graph.sources).toEqual([0, 0, 0, 0, 0, 0]);
        expect(names.graph.readers).toEqual([0, 0, 0, 4]);
    });

    it('keeps volatile built-ins distinct from qualified calls of the same spelling', () => {
        const names = catalogue(def('NOW', '_xlfn.LAMBDA(_xlpm.x,_xlpm.x*2)'));
        const cache = metadata(names).formulaCache;
        for (const [row, text] of ['=Data!NOW(3)', '=NOW()+Data!NOW(3)'].entries()) {
            collect_formula_dependencies(create_workbook_budget(), text, row, 2, 0, ['Data'], [], [], cache, names);
        }
        expect(cache.onEdit).toEqual([1, 2]);
    });

    it('isolates a broken definition from ordinary formulas, built-in names and other bindings', () => {
        const names = catalogue('<definedName>9</definedName>' + def('Broken', '1')
            + '<definedName name="Broken" localSheetId="bad">2</definedName>'
            + '<definedName name="_xlnm.Print_Area" localSheetId="0">Data!$A$1</definedName>'
            + def('Units', 'Data!$A$1') + def('BrokenAlias', 'Broken'));
        const cache = metadata(names).formulaCache;
        for (const [row, text] of ['=1+1', '=Broken', '=Units', '=_xlnm.Print_Area', '=BrokenAlias'].entries()) {
            collect_formula_dependencies(create_workbook_budget(), text, row, 2, 0, ['Data'], [], [], cache, names);
        }
        const graph = compile([{ formulaCache: cache }]);
        const other = graph.invalidatedBy([{ sheetIndex: 0, row: 1, column: 0 }]);
        expect([...other.forSheet(0).keys()].sort()).toEqual(['1:2', '4:2']);
        expect(graph.invalidatedBy(roots).size).toBe(4);
    });

    it('reads live XML character data and treats duplicate or invalid bindings as uncertain', () => {
        const names = catalogue(def('ValueName', 'Da<!-- comment -->ta!<![CDATA[$A]]>&#36;1')
            + def('Dup', '1') + def('DUP', '2'));
        names.collect('=ValueName', 0, 0, 1, {});
        names.collect('=Dup', 0, 0, 2, {});
        expect(names.graph.sources).toEqual([0, 0, 0, 0, 0, 0]);
        expect(names.graph.onEdit).toEqual([1]);
        for (const xml of ['<definedName name="Invalid" localSheetId="oops">5</definedName>',
            '<definedName name="&#x110000;">5</definedName>', '<definedName name="Invalid">']) {
            expect(catalogue(xml).collect('=Invalid', 0, 0, 1, {})).toBe(true);
        }
    });

    it('scopes nested parameters after initializers and restores outer bindings after each call', () => {
        const names = catalogue(def('Qty', 'Data!$A$1') + def('Extra', 'Data!$B$1')
            + def('Compute', '_xlfn.LAMBDA(qty,LET(val,qty+Extra,val+qty))'));
        for (const [row, text] of [
            '=LET(qty,Qty,other,qty+1,other)', '=LET(qty,5,qty)+Qty', '=Compute(3)',
            '=LET(qty,4,MAP({1,2},LAMBDA(qty,qty+1))+qty)', '=LAMBDA(x,Data!Qty+x)(2)',
            '=LET(qty,42,LAMBDA(qty,qty+1)(qty))+Extra', '=_xlfn.LET(qty,4,qty)',
        ].entries()) expect(names.collect(text, 0, row, 5, {})).toBe(false);
        const graph = compile([metadata(names)]);
        expect([...graph.invalidatedBy(roots).forSheet(0).keys()].sort()).toEqual(['0:5', '1:5', '4:5']);
        const extra = graph.invalidatedBy([{ sheetIndex: 0, row: 0, column: 1 }]);
        expect([...extra.forSheet(0).keys()].sort()).toEqual(['2:5', '5:5']);
    });

    it('widens only relative axes, including a mixed range with wrapping coordinates', () => {
        const names = catalogue(def('ColName', 'Data!$A1') + def('RowName', 'Data!A$1')
            + def('Mixed', 'Data!$B$4 : $C5') + def('Both', '!A1'));
        for (const [i, key] of ['ColName', 'RowName', 'Mixed', 'Both'].entries()) names.collect('=' + key, 0, i + 1, 5, {});
        const graph = compile([metadata(names)]);
        const hits = (row: number, column: number) =>
            [...graph.invalidatedBy([{ sheetIndex: 0, row, column }]).forSheet(0).keys()].sort();
        expect(hits(1048575, 0)).toEqual(['1:5', '4:5']);
        expect(hits(0, 16383)).toEqual(['2:5', '4:5']);
        expect(hits(1048575, 2)).toEqual(['3:5', '4:5']);
        expect(hits(3, 3)).toEqual(['4:5']);
    });

    it('deduplicates a diamond and links through a formula, a name, and an ordinary reader', () => {
        const names = catalogue(def('RootName', 'Data!$B$1') + def('LeftName', 'RootName')
            + def('RightName', 'RootName') + def('Both', 'LeftName+RightName'));
        names.collect('=Both', 0, 0, 2, {});
        const graph = compile([{ ...metadata(names), formulaDependencies: [0, 1, 0, 0, 0, 0, 0, 0, 3, 0, 0, 2, 0, 2] }]);
        expect(graph.invalidatedBy(roots).size).toBe(3);
        expect(graph.invalidatedBy([], { removedRows: [{ sheetIndex: 0, row: 0 }] }).size).toBe(3);
    });

    it('scans name uses once per shared group while translating each follower’s cell references', async () => {
        // The allowed generators cannot write this master and its textless followers.
        const raw = build_fixture_xlsx({ definedNames: def('Units', 'Data!$A$1'), sheets: [{ name: 'Data',
            body: '<sheetData>' + Array.from({ length: 20 }, (_, i) => row(i + 1, [
                cell('A' + (i + 1), i + 1),
                cell('B' + (i + 1), { f: i ? '' : 'Units+A1', v: i + 2, shared: i ? { si: 0 } : { si: 0, ref: 'B1:B20' } }),
            ])).join('') + '</sheetData>' }] });
        const scan = vi.spyOn(formulas, 'formula_name_uses');
        const source = await sheets(raw);
        expect(scan.mock.calls.filter(([text]) => text.includes('Units'))).toHaveLength(1);
        expect(compile(source).invalidatedBy(roots).size).toBe(20);
        expect(compile(source).invalidatedBy([{ sheetIndex: 0, row: 19, column: 0 }]).size).toBe(1);
        await check(save(raw, edits), { 0: { B1: null, B20: null } });
    });

    it.each(['Nonexistent', 'SUM(', 'Table1[Sales]', 'Missing!$A$1', '&#x110000;', 'X'.repeat(65537)])(
        'uses an edit seed for unsupported definition %# without refusing open or Save', async text => {
            // These intentionally broken or overlong definitions cannot be emitted reliably by the generators.
            const raw = build_fixture_xlsx({ definedNames: def('Units', text), sheets: [{ name: 'Data',
                body: '<sheetData>' + row(1, [cell('A1', 5), cell('B1', { f: 'Units', v: 5 })]) + '</sheetData>' }] });
            const source = await sheets(raw);
            expect(compile(source).invalidatedBy([{ sheetIndex: 0, row: 4, column: 5 }]).size).toBe(1);
            await check(save(raw, edits), { 0: { B1: null } });
        });

    it('never spends ordinary or supplemental capacity on a name or its aliases', () => {
        const names = catalogue(def('Units', 'Data!$A$1:$A$3') + def('Total', 'Units'));
        const budget = create_workbook_budget();
        budget.total_formula_references = MAX_WORKBOOK_FORMULA_REFERENCES;
        budget.collected_supplemental_ranges = MAX_WORKBOOK_FORMULA_RANGES - 1;
        const cache = metadata(names).formulaCache;
        collect_formula_dependencies(budget, '=Total', 0, 2, 0, ['Data'], [], [], cache, names);
        expect(budget.total_formula_references).toBe(MAX_WORKBOOK_FORMULA_REFERENCES);
        budget.total_formula_references = 0;
        expect(budget.total_formula_ranges).toBe(0);
        expect(budget.collected_supplemental_ranges).toBe(MAX_WORKBOOK_FORMULA_RANGES - 1);
        collect_formula_dependencies(budget, '=SUM(B1 : B3)', 0, 3, 0, ['Data'], [], [], cache, names);
        expect(cache.onEdit).toEqual([]);
        expect(budget.collected_supplemental_ranges).toBe(MAX_WORKBOOK_FORMULA_RANGES);
        const full: number[] = [];
        for (let row = 0; row < MAX_WORKBOOK_FORMULA_RANGES; row++) full.push(row, 4, 0, 0, 0, 2, 0);
        const unrelated = [{ sheetIndex: 0, row: 8, column: 0 }];
        const graph = compile([{ formulaDependencies: full, formulaCache: cache }]);
        expect(graph.invalidatedBy(unrelated).forSheet(0).has(0, 2)).toBe(true);

        // Leave exactly one slot. Toggling Header Row gives that slot to
        // the active structured read ahead of the optional name rectangle.
        full.length -= 7;
        const withHeader = (active: boolean) => compile([{
            ...metadata(names), formulaDependencies: full, sourceRowCount: 5, columnNames: ['Amount'],
            excelFirstRowHeader: { active }, structuredFormulaReferences: { names: ['Amount'], references: [0, 5, 0, 0, 0] },
        }]);
        expect(withHeader(false).invalidatedBy(unrelated).size).toBe(0);
        const active = withHeader(true);
        expect(active.invalidatedBy(unrelated).forSheet(0).has(0, 2)).toBe(true);
        expect(active.invalidatedBy([{ sheetIndex: 0, row: 4, column: 0 }]).forSheet(0).has(0, 5)).toBe(true);
    });
});

it('saves a typed name reader at the ordinary range limit and reopens with conservative seeds', async () => {
    const raw = fixture('full');
    const source = await sheets(raw);
    expect(source[0].formulaDependencies).toHaveLength(100001 * 7);
    const before = source[0].rows[0][4]!.formula!;
    const replacement = before.replace('C1:C2', 'C1:C4') + '+SUM(ValuesRange)';
    const changes = [{ sheetIndex: 0, edits: [{ row: 0, col: 4, value: replacement }] }];
    const viewer = await open_xlsx(raw);
    expect((await viewer.save([{ sheetIndex: 0, cells: { '0:4': { value: replacement, base: before } } }])).success).toBe(true);
    for (const bytes of [save(raw, changes), save(raw, changes, { formulaDependencies: source }), viewer.file.bytes]) {
        expect(part_text(bytes, 'xl/worksheets/sheet1.xml')).toContain('SUM(C1:C4,');
        await check(bytes, { 0: { B1: null, B2: null, E2: 0 } });
    }
}, 90_000);
