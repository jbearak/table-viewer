import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { calculate_workbook_formulas as calculate, calculate_workbook_formulas_bounded as bounded,
    calculate_workbook_formula_steps, calculate_workbook_formulas_cooperatively as scheduled } from '../formula-calculation';
import { compile_workbook_formula_graph as compile, plan_workbook_formula_recalculation as plan } from '../formula-dependencies';
import { parse_xlsx } from '../parse-xlsx';
import { EMPTY_PENDING_STRUCTURAL_CHANGES } from '../pending-changes';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import { layout_affected_formula_cells, webview_formula_workbook } from '../webview/formula-anchor-model';
import { delete_rows } from '../webview/pending-row-store';
import { run_xlsx_workbook_write_job as run, xlsx_workbook_write_job as job } from '../xlsx-workbook-write-job';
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

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'cache-groups', name + '.xlsx'));
const address = (column: number, row = 0, sheetIndex = 0) => ({ sheetIndex, row, column });
const edit = (column: number, value: string, row = 0, sheet = 0) =>
    ({ ...address(column, row, sheet), value, writesFormula: value.startsWith('=') });
const source = (name: string) => XlsxDataSource.create(fixture(name));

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

it('keeps a blocker in the attempted extent of an error-typed spill', async () => {
    const zip = ZipPackage.open(fixture('blocked'));
    const path = '/xl/worksheets/sheet1.xml';
    zip.replace(path, Buffer.from(zip.read_text(path)!.replace('t="str"', 't="e"').replace('ref="D1"', 'ref="D1:D4"')));
    const bytes = save(zip.write(), [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '7' }] }]);
    await check(bytes, { 0: { D1: null, E1: null } });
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
    const budget = { remaining: 4096 };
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
