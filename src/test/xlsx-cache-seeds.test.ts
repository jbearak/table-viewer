import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { EXCEL_FUNCTIONS } from '../excel-functions';
import { calculate_workbook_formulas } from '../formula-calculation';
import {
    compile_workbook_formula_graph,
    pending_workbook_formula_targets,
    plan_workbook_formula_recalculation,
} from '../formula-dependencies';
import { apply_worksheet_edits } from '../ooxml-surgery/worksheet-edit';
import { parse_xlsx } from '../parse-xlsx';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import { recalculates_on_edit } from '../xlsx-formula-cache';
import { create_xlsx_formula_write_plan, write_xlsx_workbook_cell_edits as save } from '../xlsx-package';
import { run_xlsx_workbook_write_job as run, xlsx_workbook_write_job as job } from '../xlsx-workbook-write-job';
import { open_xlsx, part_text } from './helpers/xlsx-viewer';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';
import { fake_viewer_host } from './mocks/host-ports';
import * as vscode from './mocks/vscode';

afterEach(() => {
    for (const panel of vscode.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode.__reset();
    simulate_process_restart_for_tests();
});

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'cache-seeds', name + '.xlsx'));
const sheet = (bytes: Uint8Array, number: number) => part_text(bytes, 'xl/worksheets/sheet' + number + '.xml')!;
function stored(xml: string, ref: string) {
    const match = xml.match(new RegExp('<c r="' + ref + '"[^>]*>.*?</c>'));
    expect(match, ref).not.toBeNull();
    return match![0];
}

describe('calls that invalidate on a workbook edit', () => {
    it('recognizes the built-in catalogue independently of calculator support', () => {
        const volatile = new Set('INDIRECT OFFSET TODAY NOW RAND RANDBETWEEN RANDARRAY CELL INFO RTD WEBSERVICE STOCKHISTORY'.split(' '));
        expect(EXCEL_FUNCTIONS.size).toBe(533);
        for (const name of EXCEL_FUNCTIONS) {
            expect(recalculates_on_edit('=_xlfn.' + name + '()'), name).toBe(volatile.has(name));
        }
        for (const name of ['XLOOKUP', 'TEXTJOIN', 'LET', 'FILTER']) {
            expect(recalculates_on_edit('=_xlfn._xlws.' + name + '(B1)')).toBe(false);
        }
    });

    it('looks through nested calls, skipping quoted text and structured columns', () => {
        for (const formula of ['SUM( ofFset (B2,1,0))', '_xlfn._xlws.RANDARRAY()', 'Book!SUM(A1)',
            '_xll.CUSTOM()', '税額(A1)', 'IF(1,2,CustomFn())']) {
            expect(recalculates_on_edit('=' + formula), formula).toBe(true);
        }
        for (const formula of ['LEN("ab""NOW()")', "'don''t RAND()'!B2", "Table[[#Data],[a']RAND()]]", 'TODAY_RATE+1']) {
            expect(recalculates_on_edit('=' + formula), formula).toBe(false);
        }
    });

    it('keeps a clean workbook intact and excludes unrelated seeds from reachability queries', async () => {
        const raw = fixture('seeds');
        expect(save(raw, [])).toBe(raw);
        const src = await XlsxDataSource.create(raw);
        const graph = compile_workbook_formula_graph(src.meta().sheets);
        expect(graph.invalidatedBy([]).size).toBe(0);
        expect(graph.invalidatedBy([], { contentChanged: true }).size).toBe(14);
        expect(graph.invalidatedBy([{ sheetIndex: 0, row: 0, column: 0 }], { dependenciesOnly: true }).size).toBe(1);
    });

    it('drops volatile caches and their cross-sheet readers through a cloned controller plan and both raw paths', async () => {
        const raw = fixture('seeds');
        const viewer = await open_xlsx(raw, { host: {
            ...fake_viewer_host,
            xlsxWorkbookWriter: { async write(request) { return run(structuredClone(request)); } },
        } });
        expect((await viewer.save([{ sheetIndex: 0, cells: { '0:0': { value: '9', base: '2' } } }])).success).toBe(true);
        const changes = [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '9' }] }];
        const parsed = (await parse_xlsx(raw)).data.sheets;
        for (const out of [viewer.file.bytes, save(raw, changes), save(raw, changes, { formulaDependencies: parsed })]) {
            expect(stored(sheet(out, 1), 'A1')).toContain('<v>9</v>');
            const results = sheet(out, 4);
            for (let i = 1; i <= 13; i++) {
                expect(stored(results, 'A' + i)).toContain('<f>');
                expect(stored(results, 'A' + i)).not.toContain('<v>');
            }
            expect(stored(sheet(out, 3), 'B1')).not.toContain('<v>');
            expect(stored(results, 'A19')).toContain('<v>5</v>');
            expect(stored(results, 'A20')).toContain('<v>2</v>');
            expect((await parse_xlsx(out)).data.sheets[2].rows[0][1]?.formulaResultPending).toBe(true);
        }
    });
});

describe('values changed outside the cell edit list', () => {
    it.each([true, false])('invalidates removed suffix readers including a 3D range, with cut = %s', async cut => {
        const raw = fixture('seeds');
        const changes = [{ sheetIndex: 1, edits: [], row_changes: {
            sourceRowCount: 101, removeRows: [100], appendRows: [],
        } }, ...(cut ? [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '' },
            { row: 0, col: 1, value: '2', movedFrom: { row: 0, col: 0 } }] }] : [])];
        const parsed = (await parse_xlsx(raw)).data.sheets;
        for (const out of [save(raw, changes), save(raw, changes, { formulaDependencies: parsed })]) {
            expect(sheet(out, 2)).not.toContain('r="A101"');
            if (cut) expect(stored(sheet(out, 1), 'B1')).toContain('<v>2</v>');
            const results = sheet(out, 4);
            for (const ref of ['A1', 'A14', 'A15', 'A16', 'A17', 'A18']) {
                expect(stored(results, ref), ref).not.toContain('<v>');
            }
            expect(stored(results, 'A21')).toContain('<v>3</v>');
            expect((await parse_xlsx(out)).data.sheets[3].rows[15][0]?.formulaResultPending).toBe(true);
        }
    });

    // Neither openpyxl nor XlsxWriter writes duplicate, display-only links
    // without a corresponding cell, or preserves their distinct labels.
    const links = () => build_fixture_xlsx({ sheets: [{ name: 'Data', body: '<sheetData>'
        + row(5, [cell('E5', { f: 'G5+1', v: 2 }), cell('F5', { f: 'NOW()', v: 1 }),
            cell('G5', { f: 'LEN(H5)', v: 1 })])
        + '</sheetData><hyperlinks><hyperlink ref="H5" location="Data!A1" display="a"/>'
        + '<hyperlink ref="H5" location="Data!A2" display="four"/></hyperlinks>' }] });
    it.each([true, false])('seeds link coordinates and discards a pre-write result, clear = %s', async clear => {
        const raw = links();
        const changes = [{ sheetIndex: 0, edits: [], link_edits: [{ row: 4, col: 7,
            link: clear ? null : { kind: 'internal' as const, location: 'Data!A3' } }] }];
        const source = (await parse_xlsx(raw)).data.sheets;
        expect(source[0].rows[4][7]?.raw).toBe('a');
        const standalone = apply_worksheet_edits({
            worksheet_xml: new TextEncoder().encode(sheet(raw, 1)),
            relationships_xml: null, cell_edits: [], hyperlink_edits: changes[0].link_edits,
            write_options: { datemode: 0, is_date_style: () => false, sheet_name: 'Data' },
        });
        expect(new TextDecoder().decode(standalone.worksheet_xml)).not.toContain('<v>');
        const viewer = await open_xlsx(raw);
        const entry = {
            value: 'a', base: 'a', link: changes[0].link_edits[0].link,
            baseLink: source[0].rows[4][7]?.hyperlink,
        };
        expect((await viewer.save([{ sheetIndex: 0, cells: { '4:7': entry } }])).success).toBe(true);
        const target = { sheetIndex: 0, row: 4, column: 6 };
        const stale = create_xlsx_formula_write_plan({
            ...plan_workbook_formula_recalculation(source, []), targets: [target],
        }, [{ ...target, value: '1' }]);
        for (const out of [viewer.file.bytes, save(raw, changes), run(structuredClone(job(raw, changes, { formulaWritePlan: stale })))]) {
            const xml = sheet(out, 1);
            for (const ref of ['E5', 'F5', 'G5']) expect(stored(xml, ref)).not.toContain('<v>');
            const reopened = (await parse_xlsx(out)).data.sheets[0].rows[4];
            expect(reopened[7]?.raw).toBe(clear ? 'a' : 'four');
            expect(reopened[6]?.formulaResultPending).toBe(true);
        }
    });
});

it('does not substitute a stored follower or a cleared blank when calculating a grouped reader', async () => {
    const raw = fixture('outputs');
    const edit = { sheetIndex: 0, row: 2, column: 0, value: '7', writesFormula: false };
    const src = await XlsxDataSource.create(raw);
    const plan = plan_workbook_formula_recalculation(src.meta().sheets, [edit]);
    expect(plan.impact.clearOnly).toBe(true);
    expect(plan.targets).toEqual([]);
    const viewer = await open_xlsx(raw);
    expect((await viewer.save([{ sheetIndex: 0, cells: { '2:0': { value: '7', base: '5' } } }])).success).toBe(true);
    for (const bytes of [viewer.file.bytes, save(raw, [{ sheetIndex: 0, edits: [{ row: 2, col: 0, value: '7' }] }])]) {
        const xml = sheet(bytes, 1);
        for (const ref of ['D2', 'D3', 'D4', 'E3', 'F3', 'G3']) expect(stored(xml, ref)).not.toContain('<v>');
        expect(stored(xml, 'D2')).toContain('t="array" ref="D2:D4"');
        expect(stored(xml, 'H3')).toContain('<v>80</v>');
        expect(sheet(bytes, 2)).not.toContain('<v>');
        const reopened = await XlsxDataSource.create(bytes);
        const targets = pending_workbook_formula_targets(reopened.meta().sheets);
        expect(targets).toHaveLength(6);
        for (const source of [src, reopened]) {
            const results = calculate_workbook_formulas(source, { edits: source === src ? [edit] : [], targets });
            expect(results.filter(r => r.value !== undefined)).toEqual([{ sheetIndex: 1, row: 0, column: 1, value: '2' }]);
        }
    }
});
