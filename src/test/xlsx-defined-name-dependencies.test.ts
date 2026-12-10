// Formulas that read cells through a defined name depend on those cells: an
// edit to them must invalidate the formula's cached result, in the parsed
// dependency graph and in the save path that recomputes it from the package.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { simulate_process_restart_for_tests } from '../viewer-controller';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { calculate_workbook_formulas } from '../formula-calculation';
import { compile_workbook_formula_graph } from '../formula-dependencies';
import { defined_name_resolver_from_workbook_xml, parse_xlsx } from '../parse-xlsx';
import { worksheet_formula_dependencies } from '../xlsx-cell-write';
import { formula_defined_name_tokens } from '../xlsx-formula';
import { compile_defined_name_resolver, parse_workbook_defined_names } from '../xlsx-defined-names';
import { write_xlsx_workbook_cell_edits } from '../xlsx-package';
import { ZipPackage } from '../zip-package';
import { build_fixture_xlsx, cell, row } from './helpers/xlsx-structure-fixture';
import { open_xlsx, part_text } from './helpers/xlsx-viewer';
import * as vscode_mock from './mocks/vscode';

afterEach(() => {
    for (const panel of vscode_mock.__getPanels()) panel.dispose();
    vi.restoreAllMocks();
    vscode_mock.__reset();
    simulate_process_restart_for_tests();
});

/** The report's workbook: B2 reads A2 only through `Units`. */
function units_workbook(): Uint8Array {
    return build_fixture_xlsx({
        sheets: [{
            name: 'Data',
            body: `<sheetData>${row(1, [cell('A1', 'n')])}${row(2, [
                cell('A2', 5),
                cell('B2', { f: 'Units*2', v: 10 }),
                cell('C2', { f: 'A2*2', v: 10 }),
                cell('D2', { f: 'MEDIAN(A2:A2)', v: 5 }),
            ])}</sheetData>`,
        }],
        definedNames: '<definedName name="Units">Data!$A$2</definedName>',
    });
}

function sheet_cell_xml(bytes: Uint8Array, ref: string): string {
    const xml = part_text(bytes, 'xl/worksheets/sheet1.xml') ?? '';
    return xml.match(new RegExp(`<c r="${ref}"[^>]*>.*?</c>`))?.[0] ?? '';
}

/** Records of one sheet's packed dependencies, sorted for comparison. */
function records(packed: readonly number[] | undefined): string[] {
    const out: string[] = [];
    for (let offset = 0; offset + 7 <= (packed ?? []).length; offset += 7) {
        out.push(packed!.slice(offset, offset + 7).join(','));
    }
    return out.sort();
}

describe('defined-name formula dependencies', () => {
    it('drops the stale cache of a formula that reads an edited cell through a name', async () => {
        const viewer = await open_xlsx(units_workbook());
        const result = await viewer.save([{ sheetIndex: 0, cells: { '1:0': { value: '7', base: '5' } } }]);
        expect(result.success).toBe(true);
        expect(sheet_cell_xml(viewer.file.bytes, 'C2')).toContain('<v>14</v>');
        const b2 = sheet_cell_xml(viewer.file.bytes, 'B2');
        expect(b2).toContain('<f>Units*2</f>');
        expect(b2).not.toContain('<v>10</v>');
    });

    it('still opens a workbook whose names would exceed the formula budgets, as it did before names were followed', async () => {
        // One name of 500 two-cell areas, used by 250 formulas: 125,000
        // name-derived ranges, past the 100,000 the workbook's own formulas may use.
        const areas = Array.from({ length: 500 }, (_, index) => `Data!$A$${index + 1}:$B$${index + 1}`).join(',');
        const formulas = Array.from({ length: 250 }, (_, index) => cell(`C${index + 1}`, { f: 'SUM(Many)', v: 0 }));
        const bytes = build_fixture_xlsx({
            sheets: [{ name: 'Data', body: `<sheetData>${row(1, formulas)}</sheetData>` }],
            definedNames: `<definedName name="Many">${areas}</definedName>`,
        });
        await expect(parse_xlsx(bytes)).resolves.toBeDefined();
        // And the save path, reading the package itself, agrees and saves.
        expect(() => write_xlsx_workbook_cell_edits(bytes, [{
            sheetIndex: 0,
            edits: [{ row: 1, col: 0, value: '7' }],
        }])).not.toThrow();
    });

    it('drops the stale cache when the package writer reads dependencies itself', () => {
        // No write plan and no parsed topology: the writer scans the package.
        const written = write_xlsx_workbook_cell_edits(units_workbook(), [{
            sheetIndex: 0,
            edits: [{ row: 1, col: 0, value: '7' }],
        }]);
        expect(sheet_cell_xml(written, 'B2')).toBe('<c r="B2"><f>Units*2</f></c>');
        expect(sheet_cell_xml(written, 'C2')).toBe('<c r="C2"><f>A2*2</f></c>');
    });

    it('makes the live calculator report the formula as uncalculated, not its stale cache', async () => {
        const source = await XlsxDataSource.create(units_workbook());
        const edit = { sheetIndex: 0, row: 1, column: 0 };
        const targets = [...compile_workbook_formula_graph(source.meta().sheets)
            .invalidatedBy([edit]).forSheet(0).cells()].map((target) => ({ sheetIndex: 0, ...target }));
        expect(targets).toEqual(expect.arrayContaining([
            { sheetIndex: 0, row: 1, column: 1 },
            { sheetIndex: 0, row: 1, column: 2 },
        ]));
        const results = calculate_workbook_formulas(source, { edits: [{ ...edit, value: '7', writesFormula: false }], targets });
        const b2 = results.find((result) => result.column === 1);
        expect(b2?.value).toBeUndefined();
        expect(b2?.error).toBeDefined();
        expect(results.find((result) => result.column === 2)?.value).toBe('14');
    });

    it('reads the same dependencies when parsing and when saving', async () => {
        const sheet = `<sheetData>${row(1, [cell('A1', 1), cell('B1', 2), cell('C1', 3)])}${row(2, [
            cell('A2', { f: 'Rate+1', v: 0 }),
            cell('B2', { f: 'Outer*2', v: 0 }),
            cell('C2', { f: 'Loop1', v: 0 }),
            cell('D2', { f: 'Data!Rate', v: 0 }),
        ])}</sheetData>`;
        const raw = build_fixture_xlsx({
            sheets: [{ name: 'Data', body: sheet }, { name: 'Other', body: sheet }],
            definedNames: [
                '<definedName name="Rate">Data!$A$1</definedName>',
                '<definedName name="rate" localSheetId="1">Other!$B$1</definedName>',
                '<definedName name="Outer">Inner+Data!$C$1</definedName>',
                '<definedName name="Inner">Data!$B$1</definedName>',
                '<definedName name="Loop1">Loop2+Data!$A$1</definedName>',
                '<definedName name="Loop2">Loop1+Data!$C$1</definedName>',
            ].join(''),
        });
        const parsed = (await parse_xlsx(raw)).data.sheets;
        const zip = ZipPackage.open(raw);
        const workbook_xml = Buffer.from(zip.read('/xl/workbook.xml')!).toString('utf8');
        const names = ['Data', 'Other'];
        const resolver = defined_name_resolver_from_workbook_xml(workbook_xml, names);
        for (const [index, path] of ['/xl/worksheets/sheet1.xml', '/xl/worksheets/sheet2.xml'].entries()) {
            const saved = worksheet_formula_dependencies(zip.read(path)!, index, names, resolver);
            expect(records(saved)).toEqual(records(parsed[index].formulaDependencies));
        }
        // Data!A2 `Rate+1` reads the global Rate; Other!A2 reads its local one.
        expect(records(parsed[0].formulaDependencies)).toContain('1,0,0,0,0,0,0');
        expect(records(parsed[1].formulaDependencies)).toContain('1,0,1,0,1,0,1');
        expect(records(parsed[1].formulaDependencies)).not.toContain('1,0,0,0,0,0,0');
        // `Outer` reaches Data!B1 through `Inner` and Data!C1 directly.
        expect(records(parsed[0].formulaDependencies)).toEqual(expect.arrayContaining([
            '1,1,0,0,1,0,1', '1,1,0,0,2,0,2',
        ]));
        // The cycle terminates with both names' cells.
        expect(records(parsed[0].formulaDependencies)).toEqual(expect.arrayContaining([
            '1,2,0,0,0,0,0', '1,2,0,0,2,0,2',
        ]));
        // `Data!Rate` from Other has no Data-scoped Rate, so it reads the global one.
        expect(records(parsed[1].formulaDependencies)).toContain('1,3,0,0,0,0,0');
    });
});

describe('formula_defined_name_tokens', () => {
    const names = (formula: string) => formula_defined_name_tokens(formula)
        .map((token) => token.sheetName === undefined ? token.name : `${token.sheetName}!${token.name}`);

    it('finds bare names and skips cell references and constants', () => {
        expect(names('=Units*2+A1+$B$2+C:C+3:4+TRUE+false+1.5E3')).toEqual(['Units']);
    });

    it('reads a name that starts with a letter outside the BMP as one name', () => {
        expect(names('=𠀋量*2+𠀋表!Rate')).toEqual(['𠀋量', '𠀋表!Rate']);
    });

    it('skips string literals', () => {
        expect(names('="Units"&"a""Rate""b"&Rate')).toEqual(['Rate']);
    });

    it('skips function names', () => {
        expect(names('=SUM(Units)+_xlfn.XLOOKUP(Key,A:A,B:B)+sum(x)')).toEqual(['Units', 'Key', 'x']);
    });

    it('keeps the sheet of a sheet-qualified name and skips sheet-qualified references', () => {
        expect(names("=Data!A1+Data!Rate+'My Sheet'!$B$2+'My Sheet'!Local")).toEqual([
            'Data!Rate', 'My Sheet!Local',
        ]);
    });

    it('skips structured references, table names, error literals and external books', () => {
        expect(names('=Table1[Col]+[@Amount]+#REF!+#NAME?+[1]Sheet1!Ext+[1]!Book+\'[B.xlsx]S\'!Q+@Units')).toEqual([
            'Units',
        ]);
    });
});

describe('defined-name resolver', () => {
    const workbook = (definedNames: string) => `<workbook><sheets>`
        + '<sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/>'
        + `</sheets><definedNames>${definedNames}</definedNames></workbook>`;
    const refs = (xml: string, formula: string, sheet: number) => defined_name_resolver_from_workbook_xml(
        xml,
        ['Data', 'Other'],
    ).references(formula, sheet).map((reference) => [
        reference.sourceSheetIndex,
        reference.firstRow,
        reference.firstColumn,
        reference.lastRow,
        reference.lastColumn,
    ].join(','));

    it('lets a local name shadow the global one, case-insensitively', () => {
        const xml = workbook('<definedName name="Rate">Data!$A$1</definedName>'
            + '<definedName name="RATE" localSheetId="1">Other!$B$2</definedName>');
        expect(refs(xml, '=rate', 0)).toEqual(['0,0,0,0,0']);
        expect(refs(xml, '=rate', 1)).toEqual(['1,1,1,1,1']);
    });

    it('terminates a cycle and keeps every cell the cycle reads', () => {
        const xml = workbook('<definedName name="Name1">Name2+Data!$A$1</definedName>'
            + '<definedName name="Name2">Name1+Data!$B$1</definedName>');
        expect(refs(xml, '=Name1', 0).sort()).toEqual(['0,0,0,0,0', '0,0,1,0,1']);
        expect(refs(xml, '=Name2', 0).sort()).toEqual(['0,0,0,0,0', '0,0,1,0,1']);
    });

    it('contributes nothing for constants and unknown names', () => {
        const xml = workbook('<definedName name="Tax">0.2</definedName>'
            + '<definedName name="Label">"Data!A1"</definedName>');
        expect(refs(xml, '=Tax*Label*Missing', 0)).toEqual([]);
    });

    it('reads an unqualified or relative axis as the whole axis of the using sheet', () => {
        const xml = workbook('<definedName name="Here">$A$1</definedName>'
            + '<definedName name="Left">Data!A$3</definedName>');
        expect(refs(xml, '=Here', 1)).toEqual(['1,0,0,0,0']);
        expect(refs(xml, '=Left', 1)).toEqual(['0,2,0,2,16383']);
    });

    it('decodes XML in a definition and maps localSheetId through the sheet list', () => {
        const names = parse_workbook_defined_names(workbook(
            '<definedName name="Pick" localSheetId="1">IF(Data!$A$1&gt;0,Other!$C$3,"&amp;")</definedName>',
        ));
        expect(names).toEqual([{ name: 'Pick', localSheetId: 1, text: 'IF(Data!$A$1>0,Other!$C$3,"&")' }]);
        expect(compile_defined_name_resolver(names, ['Data', 'Other'], ['Data', 'Other'])
            .references('=Pick', 1).length).toBe(2);
    });
});
