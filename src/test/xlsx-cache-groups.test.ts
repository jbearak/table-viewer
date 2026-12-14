import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { calculate_workbook_formulas as calculate, calculate_workbook_formulas_bounded as bounded,
    calculate_workbook_formula_steps, output_visit_budget, calculate_workbook_formulas_cooperatively as scheduled } from '../formula-calculation';
import { compile_workbook_formula_graph as compile, plan_workbook_formula_recalculation as plan } from '../formula-dependencies';
import { apply_worksheet_edits } from '../ooxml-surgery/worksheet-edit';
import * as formulas from '../xlsx-formula';
import { spill_formula, stored_spill_formula } from '../xlsx-formula-cache';
import { parse_xlsx } from '../parse-xlsx';
import { EMPTY_PENDING_STRUCTURAL_CHANGES } from '../pending-changes';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import { source_column_layout } from '../worksheet-layout';
import { layout_affected_formula_cells, webview_anchor_inputs, webview_formula_workbook } from '../webview/formula-anchor-model';
import { grid_formula_impact } from '../webview/formula-grid-impact';
import { delete_rows } from '../webview/pending-row-store';
import { run_xlsx_workbook_write_job, xlsx_workbook_write_job as job } from '../xlsx-workbook-write-job';

const run = (request: Parameters<typeof run_xlsx_workbook_write_job>[0]) => run_xlsx_workbook_write_job(request).bytes;
import { create_xlsx_formula_write_plan, write_xlsx_workbook_cell_edits as save } from '../xlsx-package';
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

function fixture(name: string) {
    const raw = readFileSync(join(__dirname, 'fixtures', 'cache-groups', name + '.xlsx'));
    if (name !== 'blocked' && name !== 'header-spill') return raw;
    // XlsxWriter encodes #SPILL! as text. Only the blocked fixtures need Excel's error type.
    const zip = ZipPackage.open(raw);
    const path = '/xl/worksheets/sheet1.xml';
    zip.replace(path, Buffer.from(zip.read_text(path)!.replace('t="str"', 't="e"')));
    return Buffer.from(zip.write());
}
const address = (column: number, row = 0, sheetIndex = 0) => ({ sheetIndex, row, column });
const edit = (column: number, value: string, row = 0, sheet = 0) =>
    ({ ...address(column, row, sheet), value, writesFormula: value.startsWith('=') });
const source = (name: string) => XlsxDataSource.create(fixture(name));

it.each(['shadowed-cut', 'header-reset'])('clears the masked Calc follower on Save for %s', async name => {
    const header = name === 'header-reset';
    const raw = fixture(name);
    const viewer = await open_xlsx(raw, header ? { state: { excelFirstRowHeaders: { Data: 'on' } } } : {});
    const initial = (await XlsxDataSource.create(raw)).read_rows(1, 0, 1).rows[0];
    expect(initial[3]?.raw).toBe(header ? '2' : '18');
    expect(await viewer.save([{ sheetIndex: 0, cells: header ? {
        '0:0': { value: 'Count', base: 'Quantity', valueEditOrder: 1 },
    } : {
        '0:0': { value: '', base: '5', valueEditOrder: 1 },
        '0:1': { value: '5', base: '', valueEditOrder: 1, movedFrom: {
            row: 0, col: 0, order: 1, content: { row: 0, col: 0 },
        } },
    } }])).toMatchObject({ success: true });
    const bytes = viewer.file.bytes;
    if (!header) {
        expect(part_text(bytes, 'xl/workbook.xml')).toContain('Data!$B$1');
        expect(part_text(bytes, 'xl/workbook.xml')).toContain('Calc!$A$1');
    }
    await check(bytes, { 1: { C1: null } });
    expect(part_text(bytes, 'xl/worksheets/sheet2.xml')).not.toContain('<c r="D1"><v>');
    expect((await XlsxDataSource.create(bytes)).read_rows(1, 0, 1).rows[0][3]?.raw).toBe('');
});

it('propagates fixed followers through names, points and cross-sheet ranges without writing 18', async () => {
    const data = await source('fixed');
    const edits = [edit(0, '8')];
    expect(calculate(data, { edits, targets: [address(2)] })[0]?.value).toBeUndefined();
    const impact = plan(data.meta().sheets, edits).impact;
    expect(impact.forSheet(0).has(0, 1)).toBe(true);
    expect(impact.forSheet(0).has(0, 4)).toBe(false);
    for (const bytes of await writes(fixture('fixed'), 0, 0, 0, '5')) {
        await check(bytes, { 0: { B1: null, C1: null, D1: null, G1: 2, H1: null }, 1: { A1: null, B1: null } });
        expect(part_text(bytes, 'xl/worksheets/sheet1.xml')).not.toContain('<c r="E1"><v>');
    }
});

it('publishes a typed spill before planning or calculating a downstream target alone', async () => {
    const data = await source('typed');
    const formula = '=_xlfn.SEQUENCE(4)';
    const edits = [edit(3, formula), edit(0, '20')];
    expect(bounded(data, { edits, targets: [address(5)] })[0]?.value).toBeUndefined();
    // J1 is an independent formula in the possible spill region.
    expect(bounded(data, { edits, targets: [address(9)] })[0]?.value).toBe('21');
    expect(plan(data.meta().sheets, edits).impact.forSheet(0).has(0, 4)).toBe(true);
    const viewer = await open_xlsx(fixture('typed'));
    expect((await viewer.save([{ sheetIndex: 0, cells: {
        '0:3': { value: formula, base: '' }, '0:0': { value: '20', base: '1' },
    } }])).success).toBe(true);
    await check(viewer.file.bytes, { 0: { B1: 21, E1: null, F1: null, J1: 21 } });
    const raw = fixture('typed');
    const changes = [{ sheetIndex: 0, edits: edits.map(e => ({ row: e.row, col: e.column, value: e.value })) }];
    const sheets = (await parse_xlsx(raw)).data.sheets;
    const legacy = sheets.map(({ formulaCache, ...s }) => s);
    const stale = create_xlsx_formula_write_plan(plan(legacy, edits), [{ ...address(5), value: '21' }]);
    for (const bytes of [save(raw, changes), save(raw, changes, { formulaDependencies: sheets }),
        run(structuredClone(job(raw, changes, { formulaWritePlan: stale })))]) {
        await check(bytes, { 0: { E1: null, F1: null } });
        expect(part_text(bytes, 'xl/worksheets/sheet1.xml')).toContain('<c r="D1"><f>_xlfn.SEQUENCE(4)</f></c>');
    }
});

it.each(['single', 'grow', 'blocked'])('guards future and pending spill cells on %s', async kind => {
    const raw = fixture(kind);
    const changes = kind === 'blocked' ? [edit(3, '', 1)] : [edit(0, '4')];
    const edits = [{ sheetIndex: 0, edits: changes.map(({ row, column, value }) => ({ row, col: column, value })) }];
    const result = save(raw, edits);
    const viewer = await open_xlsx(raw);
    const cells = { [kind === 'blocked' ? '1:3' : '0:0']: { value: changes[0].value, base: kind === 'blocked' ? '99' : '1' } };
    expect((await viewer.save([{ sheetIndex: 0, cells }])).success).toBe(true);
    await check(viewer.file.bytes, { 0: { D1: null, E1: null, F1: null } });
    await check(save(raw, edits, { formulaDependencies: (await parse_xlsx(raw)).data.sheets }),
        { 0: { D1: null, E1: null, F1: null } });
    expect(calculate(await source(kind), { edits: changes, targets: [address(4)] })[0]?.value).toBeUndefined();
    expect(calculate(await XlsxDataSource.create(result), { edits: [], targets: [address(4)] })[0]?.value).toBeUndefined();
    await check(result, { 0: { D1: null, E1: null, F1: null } });
    expect(part_text(result, 'xl/worksheets/sheet1.xml')).toContain('<v>123</v>');
});

// Neither permitted generator emits a what-if group with chosen model and follower caches.
function whatIf(auto = false) {
    const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
        + row(1, [cell('A1', 2), cell('E1', { f: 'D3', v: 6 }), cell('F1', { f: 'E1+H1', v: 7 }),
            cell('G1', { f: 'H1+1', v: 2 }), cell('H1', 1)])
        + row(2, [cell('A2', 6), cell('D2', { f: 'A1*$A$2', v: 12 })])
        + row(3, [cell('C3', 1), '<c r="D3"><f t="dataTable" ref="D3:D5" r1="A1"/><v>6</v></c>'])
        + row(4, [cell('C4', 2), cell('D4', 12)]) + row(5, [cell('C5', 3), cell('D5', 18)]) + '</sheetData>' }] });
    if (!auto) return raw;
    const zip = ZipPackage.open(raw);
    const path = '/xl/workbook.xml';
    zip.replace(path, Buffer.from(zip.read_text(path)!.replace('<calcPr ', '<calcPr calcMode="autoNoTable" ')));
    return zip.write();
}

it('does not trust a cached autoNoTable intermediate, and calculates independent values', async () => {
    const raw = whatIf(true);
    const request = { edits: [edit(7, '2')], targets: [address(5), address(6)] };
    const data = await XlsxDataSource.create(raw);
    expect(calculate(data, request).map(r => r.value)).toEqual([undefined, '3']);
    const viewer = await open_xlsx(raw);
    expect((await viewer.save([{ sheetIndex: 0, cells: { '0:7': { value: '2', base: '1' } } }])).success).toBe(true);
    await check(viewer.file.bytes, { 0: { E1: null, F1: null, G1: 3 } });
});

it.each([[0, 1], [2, 3], [0, 0]])('follows what-if model, trial and input edits %i/%i', async (col, row) => {
    const raw = whatIf();
    expect(compile((await parse_xlsx(raw)).data.sheets).invalidatedBy([address(col, row)]).forSheet(0).has(2, 3)).toBe(true);
    await check(save(raw, [{ sheetIndex: 0, edits: [{ row, col, value: '5' }] }]), { 0: { E1: null, F1: null } });
});

it.each([false, true])('never binds a table operand to the projected Header Row, unreadable = %s', async broken => {
    const zip = ZipPackage.open(fixture('table'));
    if (broken) zip.remove('/xl/tables/table1.xml');
    const raw = zip.write();
    const data = await XlsxDataSource.create(raw);
    const meta = data.meta();
    const sheets = meta.sheets.map(s => ({ ...s, columnNames: ['Amount', 'Extra', 'Output', ''],
        excelFirstRowHeader: { active: true, sourceRow: 0, available: true, detected: true, mode: 'on' as const } }));
    vi.spyOn(data, 'meta').mockReturnValue({ ...meta, sheets });
    const targets = [address(2, 4, 1), address(2, 5, 1), address(3, 4, 1)];
    expect(calculate(data, { edits: [edit(1, '7', 4, 1)], targets }).map(r => r.value))
        .toEqual([undefined, undefined, undefined]);
    if (broken) {
        await check(save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '4' }] }]),
            { 0: { B1: null, C1: null, D1: null, E1: null, F1: 2 }, 1: { C5: null, C6: null } });
    } else {
        for (const bytes of await writes(raw, 1, 4, 1, '5')) await check(bytes, {
            0: { B1: null, C1: null, D1: null, E1: null, F1: 2 },
            1: { C4: 2, C5: null, C6: null, D5: null },
        });
    }
});

it('agrees with the structural writer about the array beside INDIRECT', async () => {
    const raw = fixture('indirect-layout');
    const sheets = (await XlsxDataSource.create(raw)).meta().sheets;
    const rowLayout = {
        runs: [{ kind: 'source' as const, start: 0, count: 2 }],
        removedSourceRows: [{ start: 0, count: 1 }], discardedPendingRows: [],
    };
    const changes = (i: number) => i === 0 ? { ...EMPTY_PENDING_STRUCTURAL_CHANGES, rowLayout } : undefined;
    const workbook = webview_formula_workbook(true, sheets, changes);
    const roots = layout_affected_formula_cells(workbook, sheets);
    expect(roots).toContainEqual(address(1, 0, 1));
    const bytes = save(raw, [], { structure: {
        anchors: webview_anchor_inputs(sheets, changes),
        worksheets: [{
            sheetIndex: 0, layout: { bodyStart: 0, rowLayout, columnLayout: source_column_layout(1) },
            insertedRowFormats: new Map(), appendedRowFormats: [], insertedColumnFormats: new Map(),
        }],
    } });
    await check(bytes, { 1: { A1: null, B1: null } });
    expect(part_text(bytes, 'xl/worksheets/sheet2.xml')).not.toContain('<c r="C1"><v>3</v>');
});

it('keeps TRANSPOSE through an unrelated cut in the controller', async () => {
    const raw = save(fixture('transpose'), [{ sheetIndex: 0, edits: [{ row: 3, col: 1, value: '4' }] }]);
    const viewer = await open_xlsx(raw);
    const result = await viewer.save([{ sheetIndex: 0, cells: {
        '3:1': { value: '', base: '4', valueEditOrder: 1 },
        '3:2': { value: '4', base: '', valueEditOrder: 1, movedFrom: { row: 3, col: 1, order: 1, content: { row: 3, col: 1 } } },
    } }]);
    expect(result.success).toBe(true);
    await check(viewer.file.bytes, { 0: { C1: 2 } });
    expect(part_text(viewer.file.bytes, 'xl/worksheets/sheet1.xml')).toContain('<c r="D1"><v>3</v>');
});

it('clears the unrelated TRANSPOSE array on a plain append in the controller', async () => {
    const viewer = await open_xlsx(fixture('transpose'));
    const { rowIds, formatTemplate, appendBasis, granted } = await viewer.append('append', 1);
    expect(granted).toBe(true);
    const structural = {
        appendBasis, formatTemplates: [formatTemplate!],
        appendedRows: [{ id: rowIds![0], cells: { 0: { value: '10' } }, formatTemplateId: formatTemplate!.id, createdOrder: 1 }],
    };
    await viewer.settle('append', true);
    expect(await viewer.publish(0, structural)).toBe(true);
    expect((await viewer.save([{ sheetIndex: 0, structural }])).success).toBe(true);
    await check(viewer.file.bytes, { 0: { C1: null } });
    expect(part_text(viewer.file.bytes, 'xl/worksheets/sheet1.xml')).not.toContain('<c r="D1"><v>3</v>');
});

it('publishes a named array after a layout-only deletion without making the follower a target', async () => {
    const sheets = (await source('layout')).meta().sheets;
    const deletion = delete_rows(EMPTY_PENDING_STRUCTURAL_CHANGES, {
        worksheet: { sheetIndex: 0, sheetName: 'Data' }, bodyStart: 0, sourceRowCount: 3,
        sourceColumnCount: 1, bodyViewTransformed: false,
    }, [{ kind: 'source', sourceRow: 1 }]);
    if (!deletion.ok) throw new Error(deletion.refusal.message);
    const workbook = webview_formula_workbook(true, sheets, i => i === 0 ? deletion.outcome.next : undefined);
    const roots = layout_affected_formula_cells(workbook, sheets);
    expect(roots).toContainEqual(address(0, 0, 1));
    const impact = compile(sheets).invalidatedBy(roots).forSheet(1);
    expect(impact.has(0, 2)).toBe(true);
    expect(impact.has(0, 1)).toBe(false);
});

it('rejects a names-only plan’s stale number across a worker round trip', async () => {
    const raw = fixture('fixed');
    const sheets = (await parse_xlsx(raw)).data.sheets;
    const legacy = sheets.map(s => ({ ...s, formulaCache: { names: s.formulaCache?.names, onEdit: [], outputs: [] } }));
    const edits = [edit(0, '8')];
    const prior = create_xlsx_formula_write_plan(plan(legacy, edits), [
        { ...address(2), value: '18' }, { ...address(5), value: '9' },
    ]);
    const changes = [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '8' }] }];
    const cloned = structuredClone(job(raw, changes, { formulaWritePlan: prior }));
    expect(cloned.formulaWritePlan?.includesDefinedNames).toBe(true);
    expect(cloned.formulaWritePlan?.includesGroups).toBeUndefined();
    await check(run(cloned), { 0: { B1: null, C1: null, F1: 9, G1: 2, H1: null } });
    await check(save(raw, changes, { formulaDependencies: legacy }), { 0: { B1: null, C1: null, H1: null } });
});

it('follows M10 to B1, then B1 to a reader above and left of M10, and stops at the cycle', () => {
    const spill = (firstRow: number, firstColumn: number) =>
        ({ firstRow, firstColumn, lastRow: firstRow, lastColumn: firstColumn });
    const graph = compile([{
        formulaCache: { outputs: [], onEdit: [], dynamic: [spill(9, 12), spill(0, 1)] },
        formulaDependencies: [
            9, 12, 0, 0, 0, 0, 0, 0, 1, 0, 10, 13, 10, 13,
            0, 3, 0, 1, 2, 2, 2, 0, 4, 0, 1, 0, 2, 0, 9, 12, 0, 0, 3, 0, 3,
        ],
    }]);
    expect(graph.invalidatedBy([]).size).toBe(0);
    const impact = graph.invalidatedBy([address(0)]).forSheet(0);
    expect(impact.has(0, 1)).toBe(true);
    expect(impact.has(0, 3)).toBe(true);
    expect(impact.has(0, 4)).toBe(false);
    expect(impact.size).toBe(3);
});

it('batches oversized fixed outputs, leaving the gap between rectangles clean', () => {
    const outputs = [0, 4].map(firstColumn => ({ firstColumn, lastColumn: firstColumn + 1,
        firstRow: 0, lastRow: 1048575 }));
    const graph = compile([{ formulaCache: { outputs, onEdit: [] }, formulaDependencies: [
        0, 7, 0, 1048575, 1, 1048575, 1, 1, 7, 0, 1, 3, 32, 4,
        2, 7, 0, 1, 2, 32, 3, 3, 7, 0, 0, 7, 0, 7,
    ] }]);
    const impact = graph.invalidatedBy([address(0), address(4)]).forSheet(0);
    expect([...impact.keys()].sort()).toEqual(['0:7', '1:7', '3:7']);
});

it.each(['dtr="1"', 'dt2D="true" r2="A2"', 'del1="1"', 'dtr="bad"'])(
    'tracks what-if orientation and falls back for ambiguous inputs, %s', async flags => {
        const zip = ZipPackage.open(whatIf());
        const path = '/xl/worksheets/sheet1.xml';
        zip.replace(path, Buffer.from(zip.read_text(path)!.replace('r1="A1"', 'r1="A1" ' + flags)));
        const graph = compile((await parse_xlsx(zip.write())).data.sheets);
        const hits = (col: number, row: number) => graph.invalidatedBy([address(col, row)]).forSheet(0).has(0, 4);
        expect(hits(3, 1)).toBe(true);
        expect(hits(2, 4)).toBe(true);
        expect(hits(2, 1)).toBe(flags !== 'dtr="1"');
        expect(hits(9, 1)).toBe(flags.includes('bad') || flags.includes('del1'));
    });

it('uses one-based cm and t, zero-based v and a relocated metadata relationship', async () => {
    // The generators emit a single type and a single active metadata block.
    const zip = ZipPackage.open(fixture('single'));
    const rels = '/xl/_rels/workbook.xml.rels', path = '/xl/worksheets/sheet1.xml';
    const original = zip.read_text('/xl/metadata.xml')!;
    zip.remove('/xl/metadata.xml');
    zip.replace(rels, Buffer.from(zip.read_text(rels)!.replace('metadata.xml', 'custom.xml')));
    zip.add('/xl/custom.xml', Buffer.from(original
        .replace('<metadataTypes count="1">', '<metadataTypes count="2"><metadataType name="Other"/>')
        .replace('name="XLDAPR" count="1">', 'name="XLDAPR" count="2"><bk><xda:dynamicArrayProperties fDynamic="0"/></bk>')
        .replace('<cellMetadata count="1"><bk><rc t="1" v="0"/></bk>', '<cellMetadata count="3">'
            + '<bk><rc t="1" v="0"/></bk><bk><rc t="2" v="0"/></bk><bk><rc t="2" v="1"/></bk>')));
    const xml = zip.read_text(path)!;
    for (const cm of [1, 2, 3]) {
        zip.replace(path, Buffer.from(xml.replace('cm="1"', 'cm="' + cm + '"')));
        const data = await XlsxDataSource.create(zip.write());
        expect(!!data.meta().sheets[0].formulaCache?.dynamic).toBe(cm === 3);
        expect(calculate(data, { edits: [edit(0, '4')], targets: [address(4)] })[0]?.value)
            .toBe(cm === 3 ? undefined : '1');
    }
});

it('masks exactly the stored SEQUENCE followers that Save clears', async () => {
    const sheets = (await source('sequence')).meta().sheets;
    const impact = plan(sheets, [edit(0, '2')]).impact.forSheet(0);
    const mask = grid_formula_impact(impact, sheets[0].formulaCache);
    expect(mask.follower?.(1, 3)).toBe(true);
    expect(mask.follower?.(2, 3)).toBe(true);
    expect(mask.has(3, 3)).toBe(false);
    const bytes = save(fixture('sequence'), [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '2' }] }]);
    await check(bytes, { 0: { D1: null } });
    const xml = part_text(bytes, 'xl/worksheets/sheet1.xml');
    expect(xml).not.toContain('<c r="D2"><v>');
    expect(xml).not.toContain('<c r="D3"><v>');
    expect(xml).toContain('<c r="D4"><v>99</v>');
});

it('keeps a blocker in the attempted extent of an error-typed spill', async () => {
    const zip = ZipPackage.open(fixture('blocked'));
    const path = '/xl/worksheets/sheet1.xml';
    zip.replace(path, Buffer.from(zip.read_text(path)!.replace('ref="D1"', 'ref="D1:D4"')));
    const bytes = save(zip.write(), [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '7' }] }]);
    await check(bytes, { 0: { D1: null, E1: null } });
    const data = await XlsxDataSource.create(bytes);
    for (const sheets of [data.meta().sheets, (await parse_xlsx(bytes)).data.sheets]) {
        const owners = compile(sheets).invalidatedBy([edit(0, '8')]).forSheet(0);
        const mask = grid_formula_impact(owners, sheets[0].formulaCache);
        expect(mask.has(0, 3)).toBe(true);
        expect(mask.has(1, 3)).toBe(false);
    }
    expect(data.read_rows(0, 1, 1).rows[0][3]?.raw).toBe('99');
    const again = save(bytes, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '8' }] }]);
    for (const raw of [bytes, again]) expect(part_text(raw, path.slice(1))).toContain('<c r="D2"><v>99</v>');
});

it('bounds disjoint grouped reads across scheduled targets and repeated review rounds', async () => {
    const data = await source('typed');
    const meta = data.meta();
    let visits = 0;
    const outputs = Array.from({ length: 1024 }, (_, i) => ({
        get firstRow() { visits++; return i >>> 1; }, lastRow: i >>> 1,
        firstColumn: i % 2 ? 23 : 1, lastColumn: i % 2 ? 24 : 2,
    }));
    vi.spyOn(data, 'meta').mockReturnValue({ ...meta, sheets: [{ ...meta.sheets[0],
        formulaCache: { outputs, onEdit: [] },
    }] });
    const edits = Array.from({ length: 512 }, (_, i) => edit(0, '=SUM(D1:D' + (i + 1) + ')', i));
    const request = { edits, targets: edits.map(e => address(e.column, e.row)), prospectiveRowCounts: [512] };
    let yields = 0;
    const results = await scheduled(data, request, {
        isCancelled: () => false, workSliceMs: 0, yieldControl: async () => { yields++; },
    });
    expect(yields).toBeGreaterThan(10);
    expect(results!.length).toBeLessThan(edits.length);
    expect(visits).toBeLessThan(150000);
    const budget = { ...output_visit_budget(), remaining: 4096 };
    const round = () => {
        const steps = calculate_workbook_formula_steps(data, request, undefined, budget);
        let step = steps.next();
        while (!step.done) step = steps.next();
        return step.value;
    };
    expect(round().length).toBeGreaterThan(0);
    visits = 0;
    expect(round()).toEqual([]);
    expect(visits).toBe(0);
});

it('reaches a missing D3 follower through an ordinary input without a volatile seed', async () => {
    // XlsxWriter fills every cell of an array. Leave the middle cell absent.
    const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
        + row(2, [cell('A2', 5), '<c r="D2"><f t="array" ref="D2:D4">A2*{1;2;3}</f><v>5</v></c>'])
        + row(3, [cell('E3', { f: 'D3+1', v: 11 }), cell('F3', { f: '1+1', v: 2 })])
        + row(4, [cell('D4', 15)]) + '</sheetData>' }] });
    for (const bytes of await writes(raw, 0, 1, 0, '5')) {
        await check(bytes, { 0: { D2: null, E3: null, F3: 2 } });
        expect(part_text(bytes, 'xl/worksheets/sheet1.xml')).not.toContain('<v>15</v>');
    }
});

it('keeps two independently reached spill regions separate', () => {
    const graph = compile([{ formulaCache: {
        outputs: [], onEdit: [], dynamic: [
            { firstRow: 9, lastRow: 9, firstColumn: 1, lastColumn: 1 },
            { firstRow: 0, lastRow: 0, firstColumn: 12, lastColumn: 12 },
        ],
    }, formulaDependencies: [
        0, 0, 0, 1, 2, 1, 2, 1, 0, 0, 10, 1, 10, 1, 2, 0, 0, 0, 14, 0, 14,
    ] }]);
    const impact = graph.invalidatedBy([address(1, 9), address(12)]).forSheet(0);
    expect([...impact.keys()].sort()).toEqual(['1:0', '2:0']);
});

it('checks a Header Row intersection before reading a cleared spill blocker as zero', async () => {
    const viewer = await open_xlsx(fixture('header-spill'), { state: { excelFirstRowHeaders: { Data: 'on' } } });
    expect((await viewer.save([{ sheetIndex: 0, cells: { '2:0': { value: '', base: '99' } } }])).success).toBe(true);
    await check(viewer.file.bytes, { 0: { A2: null, B3: null } });
});

it.each(['=_xlfn.XLOOKUP(A1,A1:A2,B1:C2)', '=IFERROR(B1#,{1,2})', '=B1:C1', '=MyArray(A1)'])(
    'guards a possible horizontal spill from a typed %s, including the final edit at a repeated address', async formula => {
        const data = await source('lookup');
        const edits = [edit(4, formula), edit(0, '3')];
        const graph = compile(data.meta().sheets);
        expect(graph.invalidatedBy([edit(4, '=1'), edits[0]]).forSheet(0).has(0, 6)).toBe(true);
        expect(graph.invalidatedBy([edits[0], edit(4, '=1')]).forSheet(0).has(0, 6)).toBe(false);
        const repeated = [{ sheetIndex: 0, edits: [{ row: 0, col: 4, value: '=1' }, { row: 0, col: 4, value: formula }] }];
        for (const options of [undefined, { formulaDependencies: data.meta().sheets }]) {
            await check(save(fixture('lookup'), repeated, options), { 0: { G1: null } });
        }
        expect(bounded(data, { edits, targets: [address(6)] })[0]?.value).toBeUndefined();
        const viewer = await open_xlsx(fixture('lookup'));
        expect((await viewer.save([{ sheetIndex: 0, cells: {
            '0:4': { value: formula, base: '' }, '0:0': { value: '3', base: '1' },
        } }])).success).toBe(true);
        await check(viewer.file.bytes, { 0: { G1: null } });
        expect(part_text(viewer.file.bytes, 'xl/worksheets/sheet1.xml')).not.toContain('<!--');
        const reopened = await XlsxDataSource.create(viewer.file.bytes);
        expect(calculate(reopened, { edits: [], targets: [address(6)] })[0]?.value).toBeUndefined();
        const replaced = save(viewer.file.bytes, [{ sheetIndex: 0, edits: [{ row: 0, col: 4, value: '7' }] }]);
        expect((await parse_xlsx(replaced)).data.sheets[0].formulaCache?.dynamic).toBeUndefined();
    });

it('preserves an independent result beside a clean spill and reuses an unaffected MAX beside a real table', async () => {
    const data = await source('stable');
    const edits = [edit(6, '4')];
    expect(plan(data.meta().sheets, edits).impact.forSheet(0).has(0, 3)).toBe(false);
    expect(bounded(data, { edits, targets: [address(5), address(9), address(10)] }).map(r => r.value))
        .toEqual(['11', '13', undefined]);
    const viewer = await open_xlsx(fixture('stable'));
    expect((await viewer.save([{ sheetIndex: 0, cells: { '0:6': { value: '4', base: '3' } } }])).success).toBe(true);
    await check(viewer.file.bytes, { 0: { D1: 1, F1: 11, I1: 9, J1: 13, K1: null } });
});

it('resolves reserved table items before matching literal column names', async () => {
    for (const bytes of await writes(fixture('selectors'), 1, 1, 1, '10')) {
        await check(bytes, { 0: { A1: null, B1: 3, C1: null } });
    }
});

it('does not classify stored scalar formulas by nested array calls', async () => {
    // The generators automatically mark these functions as array formulas.
    for (const f of ['SUM(TRANSPOSE(A2:A5))', 'INDEX(LINEST(A2:A5,A2:A5),1)', 'SUM(_xlfn.FILTER(A2:A5,A2:A5>0))']) {
        const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
            + row(1, [cell('B1', { f, v: 5 }), cell('D1', { f: '_xlfn.SEQUENCE(2)', v: 1 })]) + row(2, [cell('A2', 5)])
            + row(3, [cell('B3', { f: 'A2+1', v: 6 }), cell('C3', { f: 'B3+1', v: 7 })])
            + row(4, [cell('B4', { f: '2+2', v: 4 }), cell('C4', { f: 'B4+1', v: 5 })]) + '</sheetData>' }] });
        const data = await XlsxDataSource.create(raw);
        const edits = [edit(0, '6', 1)];
        expect(data.meta().sheets[0].formulaCache?.dynamic).toBeUndefined();
        expect(plan(data.meta().sheets, edits).impact.size).toBe(3);
        expect(bounded(data, { edits, targets: [address(2, 3)] })[0]?.value).toBe('5');
        await check(save(raw, [{ sheetIndex: 0, edits: [{ row: 1, col: 0, value: '6' }] }]),
            { 0: { B1: null, B3: null, C3: null, C4: 5 } });
    }
});

it('recognizes a missing cache on a spill and preserves scalar reductions', async () => {
    // The generators cannot mix uncached plain spills with chosen cached results.
    const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
        + row(1, [cell('A1', 5), cell('B1', { f: 'SUM(TRANSPOSE(A1:A2))' }),
            cell('D1', { f: '_xlfn.SEQUENCE(2)' }),
            cell('F1', { f: 'D2+1', v: 1 }), cell('G1', { f: 'B2+1', v: 1 })])
        + row(2, [cell('A2', 1)]) + '</sheetData>' }] });
    const data = await XlsxDataSource.create(raw);
    for (const sheets of [data.meta().sheets, (await parse_xlsx(raw)).data.sheets]) {
        expect(sheets[0].formulaCache?.dynamic).toEqual([{ firstRow: 0, lastRow: 0, firstColumn: 3, lastColumn: 3 }]);
    }
    expect(calculate(data, { edits: [], targets: [address(5)] })[0]?.value).toBeUndefined();
    for (const bytes of await writes(raw, 0, 0, 0, '5')) {
        await check(bytes, { 0: { D1: null, F1: null, G1: 1 } });
    }
});

it('checks an uncached shared follower after translating its cached master', async () => {
    // Neither generator creates this mix of cached and uncached shared formulas.
    const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
        + row(1, [cell('A1', 5), cell('B1', { f: '_xlfn.SEQUENCE(2)', shared: { si: 0, ref: 'B1:C1' }, v: 1 }),
            cell('C1', { f: '', shared: { si: 0 } }), cell('F1', { f: 'C2+1', v: 1 }),
            cell('G1', { f: 'B2+1', v: 1 })]) + '</sheetData>' }] });
    for (const bytes of await writes(raw, 0, 0, 0, '5')) {
        await check(bytes, { 0: { B1: 1, C1: null, F1: null, G1: 1 } });
    }
});

it('retains an explicit spill when a standalone write clears a display-only link at the same address', () => {
    // The generators also write a cell for the link, preventing promotion.
    const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
        + row(1, [cell('B1', { f: 'A2+1', v: 1 })])
        + '</sheetData><hyperlinks><hyperlink ref="A1" location="Data!B2" display="label"/></hyperlinks>' }] });
    const result = apply_worksheet_edits({
        worksheet_xml: ZipPackage.open(raw).read('/xl/worksheets/sheet1.xml')!,
        relationships_xml: null, hyperlink_edits: [{ row: 0, col: 0, link: null }],
        cell_edits: [{ row: 0, col: 0, value: '=IFERROR(B1#,{1;2})' }],
        write_options: { datemode: 0, is_date_style: () => false, sheet_name: 'Data' },
    });
    const xml = new TextDecoder().decode(result.worksheet_xml);
    expect(xml).toContain('<f>IFERROR(B1#,{1;2})</f>');
    expect(xml).toContain('<f>A2+1</f></c>');
});

it('rejects traversal past the package root and non-decimal future block indexes', async () => {
    // Generators emit neither broken relationship paths nor invalid indexes.
    const zip = ZipPackage.open(fixture('single'));
    const rels = '/xl/_rels/workbook.xml.rels';
    const original = zip.read_text(rels)!;
    const meta = zip.read_text('/xl/metadata.xml')!.replace('fDynamic="1"', 'fDynamic="0"');
    zip.remove('/xl/metadata.xml');
    zip.add('/metadata.xml', Buffer.from(meta));
    const dynamic = async () => !!(await parse_xlsx(zip.write())).data.sheets[0].formulaCache?.dynamic;
    zip.replace(rels, Buffer.from(original.replace('metadata.xml', '../../metadata.xml')));
    expect(await dynamic()).toBe(true);
    zip.replace(rels, Buffer.from(original.replace('metadata.xml', '../metadata.xml')));
    expect(await dynamic()).toBe(false);
    for (const v of ['', ' ', '-0', '0.0', '0x0']) {
        zip.replace('/metadata.xml', Buffer.from(meta.replace('v="0"', 'v="' + v + '"')));
        expect(await dynamic(), v).toBe(true);
    }
});

it('keeps a qualified Header Row reference inside a local table on the qualified sheet', async () => {
    const zip = ZipPackage.open(fixture('table'));
    const path = '/xl/worksheets/sheet2.xml';
    zip.replace(path, Buffer.from(zip.read_text(path)!.replace('[@Amount]*2', 'SUM(Calc![Amount])')));
    const data = await XlsxDataSource.create(zip.write());
    const [calc, local] = data.meta().sheets;
    const graph = compile([{ ...calc, columnNames: ['Amount'], sourceRowCount: 6,
        excelFirstRowHeader: { active: true, sourceRow: 0 } }, local]);
    expect(graph.invalidatedBy([address(0, 3)]).forSheet(1).has(4, 2)).toBe(true);
    expect(graph.invalidatedBy([address(1, 4, 1)]).forSheet(1).has(4, 2)).toBe(false);
    expect(local.formulaCache?.tableOwners?.[4 * 16384 + 2]).toBeUndefined();
});

it('accepts prefixed SpreadsheetML table columns and ignores other namespaces', async () => {
    // XlsxWriter always uses the default namespace for these elements.
    const zip = ZipPackage.open(fixture('table'));
    const path = '/xl/tables/table1.xml';
    zip.replace(path, Buffer.from(zip.read_text(path)!
        .replace('<table xmlns=', '<table xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns=')
        .replace(/<(\/?)(tableColumns?)\b/g, '<$1x:$2')
        .replace('<x:tableColumn id="1"', '<tableColumn xmlns="urn:other" name="Ignore"/><x:tableColumn id="1"')));
    const sheets = (await parse_xlsx(zip.write())).data.sheets;
    expect(sheets[1].formulaCache?.tablesUnknown).toBeUndefined();
    const impact = compile(sheets).invalidatedBy([address(1, 4, 1)]);
    expect(impact.forSheet(1).has(3, 2)).toBe(false);
    expect(impact.forSheet(1).has(4, 2)).toBe(true);
});

it('treats a reversed table header as unknown without refusing an unrelated edit', async () => {
    const zip = ZipPackage.open(fixture('table'));
    const path = '/xl/tables/table1.xml';
    zip.replace(path, Buffer.from(zip.read_text(path)!.replace('ref="B3:C6"', 'ref="B6:C3"')));
    const raw = zip.write();
    expect((await parse_xlsx(raw)).data.sheets[1].formulaCache?.tablesUnknown).toBe(true);
    await check(save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '4' }] }]),
        { 0: { B1: null, E1: null, F1: 2 }, 1: { C5: null, C6: null } });
});

it('avoids the table-name scan for ordinary functions on open and Save', async () => {
    const scan = vi.spyOn(formulas, 'formula_name_uses');
    const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
        + row(1, [cell('A1', 2), cell('B1', { f: 'IF(A1>0,SUM(A1:A2),MAX(ROUND(A1,0),1))', v: 2 })])
        + '</sheetData>' }] });
    await parse_xlsx(raw);
    await XlsxDataSource.create(raw);
    save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '3' }] }]);
    expect(scan).not.toHaveBeenCalled();
});

it('accounts for an edited precedent below the last source row before clipping a range', async () => {
    const data = await source('stable');
    const edits = [edit(7, '=G1+1', 7), edit(8, '=SUM(H8:H9)')];
    expect(bounded(data, { edits, targets: [address(8)] })[0]?.value).toBe('4');
});

it('reuses the large-output index across a chain and caps cumulative visits', () => {
    function visits(size: number) {
        const outputs = Array.from({ length: size }, (_, i) => ({
            firstColumn: i * 2, lastColumn: i * 2 + 1, firstRow: 0, lastRow: 600000,
        }));
        const deps: number[] = [];
        for (let i = 1; i < size; i++) deps.push(0, i * 2, 0, 600000, i * 2 - 1, 600000, i * 2 - 1);
        for (let i = 0; i < size * 8; i++) deps.push(i, size * 2, 0, i, size * 2 + 1, i, size * 2 + 1);
        const graph = compile([{ formulaCache: { outputs, onEdit: [] }, formulaDependencies: deps, formulaCells: [0, 2] }]);
        const budget = { remaining: 1000000 };
        const steps = graph.invalidatedBySteps([address(0)], { outputBudget: budget });
        let step = steps.next(), checkpoints = 0;
        while (!step.done) { checkpoints++; step = steps.next(); }
        expect(step.value.size).toBe(size - 1);
        expect(checkpoints).toBeGreaterThan(0);
        expect(graph.invalidatedBy([address(0)], { outputBudget: { remaining: 100 } }).clearOnly).toBe(true);
        return 1000000 - budget.remaining;
    }
    const small = visits(256);
    expect(visits(1024)).toBeLessThan(small * 6);
});

it.each(['<v/>', '<v></v>'])('preserves cached empty strings written as %s on unrelated edits', async value => {
    // The generators cannot combine a chosen empty string encoding with cached readers.
    const rows = Array.from({ length: 30 }, (_, i) => {
        const n = i + 1;
        return row(n, [cell('A' + n, n),
            ...(n === 1 ? ['<c r="B1" t="str"><f>IFERROR(VLOOKUP(A1,$A$2:$B$9,2,0),"")</f>' + value + '</c>'] : []),
            // This lookup would be a possible spill if its value were missing.
            ...(n === 2 ? ['<c r="B2" t="str"><f>_xlfn.XLOOKUP(A2,A3:A9,C3:C9,"")</f>' + value + '</c>'] : []),
            cell('C' + n, { f: 'A' + n + '*2', v: 2 * n }), cell('D' + n, { f: 'C' + n + '+1', v: 2 * n + 1 }),
            cell('E' + n, { f: 'B' + n + '+1', v: 1 })]);
    });
    const raw = build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>' + rows.join('') + '</sheetData>' }] });
    const data = await XlsxDataSource.create(raw);
    for (const sheets of [data.meta().sheets, (await parse_xlsx(raw)).data.sheets]) {
        expect(sheets[0].formulaCache?.dynamic).toBeUndefined();
        expect(plan(sheets, [edit(0, '100', 19)]).impact.size).toBe(2);
    }
    for (const bytes of await writes(raw, 0, 19, 0, '20')) {
        const xml = part_text(bytes, 'xl/worksheets/sheet1.xml')!;
        expect(xml.split('</f>' + value + '</c>')).toHaveLength(3);
        expect(xml.match(/<\/f><\/c>/g)?.length ?? 0).toBeLessThanOrEqual(2);
        await check(bytes, { 0: { D1: 3, E1: 1, D30: 61, E30: 1 } });
    }
});

it('does not turn invalidated SUMPRODUCT into a spill on a later Save', async () => {
    const first = save(fixture('sumproduct'), [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '4' }] }]);
    await check(first, { 0: { B1: null, D1: 7 } });
    for (const bytes of await writes(first, 0, 2, 0, '0')) {
        await check(bytes, { 0: { B1: null, D1: 7 } });
    }
});

it('uses the outer result of an uncached expression, while newly typed calls remain conservative', () => {
    for (const text of ['SUMPRODUCT(A1:A2,B1:B2)', 'SUM(_xlfn.SEQUENCE(2))', 'AVERAGEIF(A:A,1,B:B)',
        'COUNTIFS(A:A,1)', 'AND(A1:A2)', 'OR(A1:A2)', 'CONCAT(A1:A2)', 'TEXTJOIN(",",1,A1:A2)',
        'IFERROR(VLOOKUP(A1,$A$2:$B$9,2,0),"")', 'HLOOKUP(A1,A1:C2,2)', 'MATCH(A1,A1:A4,0)',
        'INDEX(A:A,1)', 'INDEX({1,2;3,4},1,1)', 'INDEX(A1:A2,MATCH(A1,A1:A2,0))', '_xlfn.XMATCH(A1,A1:A4)',
        'INDIRECT("B1")', 'OFFSET(A1,1,0)', 'A1+SUM(B1:B3)', '"FILTER(A1:A2)"']) {
        expect(stored_spill_formula(text), text).toBe(false);
    }
    expect(spill_formula('=SUMPRODUCT(A1:A2,B1:B2)')).toBe(true);
    for (const text of ['_xlfn._xlws.FILTER(A1:A4,A1:A4>0)', '_xlfn.XLOOKUP(A1,A1:A2,B1:C2)',
        'IFERROR(B1#,{1,2})', 'TRANSPOSE(A1:A2)', 'INDEX(A1:B4,0,2)', 'INDEX(A1:B4,2,0)',
        'XMATCH(A1:A2,A1:A4)', 'OFFSET(A1,0,0,2)', 'INDIRECT("B1:B2")', 'A1:B3', 'MyRange',
        '2*Sheet1!A1:A4', '(A1:A3>0)', 'A1+SEQUENCE(3)', 'MAP(A1:A4,LAMBDA(x,x*2))']) {
        expect(stored_spill_formula(text), text).toBe(true);
    }
});

it('distinguishes a table span from a column with the same bracketed spelling', async () => {
    for (const bytes of await writes(fixture('selector-collision'), 1, 1, 1, '10')) {
        await check(bytes, { 0: { A1: null, B1: 189 } });
    }
});

it('clears numeric followers of an array returning the text "#SPILL!"', async () => {
    const raw = fixture('spill-result-string');
    expect(part_text(raw, 'xl/worksheets/sheet1.xml')).toContain('<c r="B1" cm="1" t="str">');
    for (const bytes of await writes(raw, 0, 1, 0, '0')) {
        await check(bytes, { 0: { B1: null } });
        expect(part_text(bytes, 'xl/worksheets/sheet1.xml')).not.toContain('<c r="B2"><v>2</v></c>');
    }
});

// XlsxWriter cannot interleave markup in a cached value or substitute
// a foreign element. Use its blocked spill and edit only the anchor.
it.each([
    ['comment', '<v>#SP<!--' + 'x'.repeat(100) + '-->ILL!</v>'],
    ['qualified', '<m:v xmlns:m="http://schemas.openxmlformats.org/spreadsheetml/2006/main">&#35;SP<![CDATA[ILL]]>!</m:v>'],
    ['foreign default', '<v xmlns="urn:other">7</v>'],
    ['foreign prefix', '<x:v xmlns:x="urn:other">7</x:v>'],
])('preserves the numeric blocker through Save with a %s cache', async (_, cache) => {
    const zip = ZipPackage.open(fixture('blocked'));
    const path = '/xl/worksheets/sheet1.xml';
    zip.replace(path, Buffer.from(zip.read_text(path)!.replace('ref="D1"', 'ref="D1:D4"')
        .replace('SEQUENCE(4)', 'SEQUENCE(A1)').replace('<v>#SPILL!</v>', cache)));
    const raw = zip.write();
    const sheets = (await parse_xlsx(raw)).data.sheets;
    const anchor = sheets[0].rows[0][3];
    if (cache.includes('urn:other')) expect(anchor?.formulaResultPending).toBe(true);
    else expect(anchor?.raw).toBe('#SPILL!');
    const owners = compile(sheets).invalidatedBy([edit(0, '7')]).forSheet(0);
    expect(grid_formula_impact(owners, sheets[0].formulaCache).has(1, 3)).toBe(false);
    for (const options of [{}, { formulaDependencies: sheets }]) {
        const bytes = save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '7' }] }], options);
        const xml = ZipPackage.open(bytes).read_text(path)!;
        expect(xml).toContain('<c r="D2"><v>99</v>');
        expect(xml.includes(cache)).toBe(cache.includes('urn:other'));
        expect((await XlsxDataSource.create(bytes)).read_rows(0, 1, 1).rows[0][3]?.raw).toBe('99');
    }
});

// XlsxWriter can't emit all of Excel's error caches and metadata variants.
// Keep the real spill and its numeric follower, varying the first result.
it.each([
    { type: 'e', value: '#DIV/0!' }, { type: 'e', value: '#N/A' }, { type: 'e', value: '#VALUE!' },
    { type: 'str', value: '' }, { type: 'str', value: ' ' },
].flatMap(result => [true, false].map(metadata => ({ ...result, metadata }))))(
    'invalidates B2 for t="$type" with <v>$value</v> and metadata=$metadata', async ({ type, value, metadata }) => {
        const zip = ZipPackage.open(fixture('spill-result-string'));
        const path = '/xl/worksheets/sheet1.xml';
        const xml = zip.read_text(path)!.replace('t="str"', `t="${type}"`)
            .replace('"#SPILL!"', type === 'str' ? `"${value}"` : value).replace('<v>#SPILL!</v>', `<v>${value}</v>`);
        zip.replace(path, Buffer.from(metadata ? xml : xml.replace(' cm="1"', '')));
        const raw = zip.write();
        const sheets = (await parse_xlsx(raw)).data.sheets;
        const impact = compile(sheets).invalidatedBy([edit(0, '30', 1)]).forSheet(0);
        expect(grid_formula_impact(impact, sheets[0].formulaCache).has(1, 1)).toBe(true);
        for (const bytes of await writes(raw, 0, 1, 0, '0')) {
            await check(bytes, { 0: { B1: null } });
            expect(ZipPackage.open(bytes).read_text(path)).not.toContain('<c r="B2"><v>');
        }
    },
);

it('invalidates a legacy array follower when its first result is #DIV/0!', async () => {
    const zip = ZipPackage.open(fixture('fixed'));
    const path = '/xl/worksheets/sheet1.xml';
    zip.replace(path, Buffer.from(zip.read_text(path)!.replace('<c r="D1">', '<c r="D1" t="e">')
        .replace('A1*{1,2}</f><v>5</v>', '10/(A1-{5,4})</f><v>#DIV/0!</v>')));
    const raw = zip.write();
    const sheets = (await parse_xlsx(raw)).data.sheets;
    const impact = compile(sheets).invalidatedBy([edit(0, '30')]).forSheet(0);
    expect(grid_formula_impact(impact, sheets[0].formulaCache).has(0, 4)).toBe(true);
    for (const bytes of await writes(raw, 0, 0, 0, '5')) {
        await check(bytes, { 0: { D1: null, H1: null } });
        expect(ZipPackage.open(bytes).read_text(path)).not.toContain('<c r="E1"><v>');
    }
});

// A generator cannot produce an ambiguous spill result on demand. A cut
// or a previous Save may already have removed the anchor's original error.
it.each([
    ['e', '<v>#SP<!--memo-->ILL!</v>'], ['e', '<v> #SPILL! </v>'], ['e', '<v/>'],
    ['e', '<v> #VALUE! </v>'], ['e', '<v>#BAD!</v>'], ['e', '<q:v xmlns:q="urn:custom">7</q:v>'],
    ['e', '<v><x>#N/A</x></v>'], ['str', '<v><x/></v>'],
    ['b', '<v>2</v>'], ['s', '<v>-1</v>'], ['d', '<v>unknown</v>'],
    ['n', '<v xmlns="urn:other">7</v>'], ['n', '<v/>'], ['n', '<v>unknown</v>'], ['n', '<v>1</v><v>2</v>'],
    ['n', '<v><x xmlns="urn:other">7</x></v>'], ['n', ''],
])('keeps D2 across two saves of a spill with t="%s" and %s', async (type, cache) => {
    for (const metadata of [true, false]) {
        const zip = ZipPackage.open(fixture('blocked'));
        const path = '/xl/worksheets/sheet1.xml';
        const xml = zip.read_text(path)!.replace('ref="D1"', 'ref="D1:D4"')
            .replace('SEQUENCE(4)', 'SEQUENCE(A1)').replace('t="e"', `t="${type}"`).replace('<v>#SPILL!</v>', cache);
        zip.replace(path, Buffer.from(metadata ? xml : xml.replace(/ cm="\d+"/, '')));
        let raw = zip.write();
        for (const value of ['7', '8']) {
            const sheets = (await parse_xlsx(raw)).data.sheets;
            const impact = compile(sheets).invalidatedBy([edit(0, value)]).forSheet(0);
            expect(grid_formula_impact(impact, sheets[0].formulaCache).has(1, 3)).toBe(false);
            raw = save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value }] }]);
            expect(ZipPackage.open(raw).read_text(path)).toContain('<c r="D2"><v>99</v>');
        }
    }
});
