// Random Saves of a workbook, each compared with a fresh open of the file it
// wrote: the source a panel keeps after its own Save (`with_saved_cells`) must
// be the one a parse gives, however many Saves are laid over it, and the next
// Save planned from it must write the same bytes.
import { isDeepStrictEqual } from 'node:util';
import type { DataSource } from '../../data-source/interface';
import { ABSENT_CELL } from '../../xlsx-cell-versions';
import { make_dirty_entry, type CsvDirtyEntry, type PerFileState } from '../../types';
import { profile_for } from '../../viewer-controller';
import type { StoredCell, StoredCellWrite } from '../../stored-cell';
import { observe_xlsx_structure, structure_with_saved_cells, type XlsxStructuralObservation } from '../../xlsx-structural-observation';
import { build_fixture_xlsx } from './xlsx-structure-fixture';

const FILE = '/tmp/saved-cells.xlsx';
const PAGE = 2_000;

/** With each worksheet's row elements listed by row: they are kept in no particular order. */
function in_row_order(structure: XlsxStructuralObservation) {
    return {
        ...structure,
        rowElements: structure.rowElements?.map((index) => index && Object.fromEntries(
            Array.from({ length: index.length / 3 }, (_, at) => [index[3 * at], [...index.subarray(3 * at + 1, 3 * at + 3)]]),
        )),
    };
}

export interface NamedWorkbook {
    readonly name: string;
    readonly raw: Uint8Array;
}

/** Workbooks with what a replaced cell could disturb: links, merges, runs, gaps, odd extents, formulas. */
export function awkward_workbooks(): NamedWorkbook[] {
    const text = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
    const book = (name: string, body: string, rest: Partial<Parameters<typeof build_fixture_xlsx>[0]> = {}): NamedWorkbook =>
        ({ name, raw: build_fixture_xlsx({ sheets: [{ name: 'Data', body }], ...rest }) });
    const grid = (rows: number, cols: number, style = '') => Array.from({ length: rows }, (_, r) =>
        `<row r="${r + 1}">${Array.from({ length: cols }, (_, c) =>
            `<c r="${String.fromCharCode(65 + c)}${r + 1}"${style}><v>${r * cols + c}</v></c>`).join('')}</row>`).join('');
    return [
        book('no dimension', `<sheetData>${grid(3, 2)}</sheetData>`),
        book('single-cell dimension', `<dimension ref="A1"/><sheetData>${grid(3, 2)}</sheetData>`),
        book('dimension far away', `<dimension ref="F9"/><sheetData>${grid(3, 2)}</sheetData>`),
        book('dimension wider than the cells', `<dimension ref="A1:D5"/><sheetData>${grid(3, 2)}</sheetData>`),
        book('gaps', '<dimension ref="B2:F12"/><sheetData><row r="2"><c r="B2"><v>1</v></c><c r="F2" s="1"/></row>'
            + '<row r="5" ht="20"/><row r="7"><c r="C7" s="2"><v>0.5</v></c></row><row r="12"><c r="F12"><v>9</v></c></row></sheetData>'),
        book('one formatted cell', `<sheetData>${grid(1, 2)}<row r="2"><c r="A2" s="1"><v>1</v></c></row></sheetData>`),
        book('every cell formatted', `<sheetData>${grid(2, 2, ' s="1"')}</sheetData>`),
        book('a cell stored twice', '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="A1" s="1"><v>2</v></c><c r="B1"><v>3</v></c></row>'
            + '<row r="1"><c r="B1"><v>4</v></c></row><row r="3"><c r="A3"><v>5</v></c></row></sheetData>'),
        book('rows out of order, one holding a cell of another', '<dimension ref="A1:B2"/><sheetData>'
            + '<row r="4"><c r="A4"><v>1</v></c></row><row r="2" spans="1:1"><c r="A2"><v>2</v></c><c r="C6"><v>3</v></c></row>'
            + '<row r="9" ht="20"/></sheetData>'),
        book('shared and rich strings', '<sheetData>'
            + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s" s="1"><v>1</v></c><c r="C1" t="inlineStr"><is><r><rPr><b/></rPr><t>in</t></r><r><t>line</t></r></is></c></row>'
            + '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="str"><v>str</v></c><c r="C2" t="b"><v>1</v></c><c r="D2" t="e"><v>#N/A</v></c><c r="E2" t="d"><v>2024-01-15T00:00:00</v></c></row>'
            + '</sheetData>', { sharedStrings: ['plain', 'other'], numberFormats: ['yyyy-mm-dd', '0.00', '@'] }),
        { name: 'links and merges', raw: build_fixture_xlsx({ sheets: [{
            name: 'Data',
            body: `<sheetData>${grid(4, 3)}</sheetData><mergeCells count="1"><mergeCell ref="A2:B3"/></mergeCells>`
                + '<hyperlinks><hyperlink ref="C1:C2" r:id="rId1"/><hyperlink ref="A4" location="Data!A1" display="shown"/>'
                + '<hyperlink ref="C3:C3" location="Data!A1"/><hyperlink ref="D3" location="Data!A1" display="only a link"/></hyperlinks>',
            relationships: [{ id: 'rId1', type: 'hyperlink', target: 'https://example.com/', external: true }],
        }] }) },
        { name: 'formulas on two sheets', raw: build_fixture_xlsx({
            definedNames: '<definedName name="Rate">Data!$A$1</definedName>',
            sheets: [
                { name: 'Data', body: `<sheetData>${grid(4, 3)}<row r="5"><c r="A5"><f>SUM(A1:A4)</f><v>18</v></c><c r="B5"><f>Rate*2</f><v>0</v></c></row></sheetData>` },
                { name: 'Other', body: `<sheetData>${grid(4, 3)}<row r="5"><c r="A5"><f>Data!C2</f><v>5</v></c></row></sheetData>` },
            ],
        }) },
        { name: 'a formatted cell on another sheet', raw: build_fixture_xlsx({ sheets: [
            { name: 'Data', body: `<sheetData>${grid(2, 2)}</sheetData>` },
            { name: 'Bold', body: '<sheetData><row r="1"><c r="A1" s="1"><v>1</v></c><c r="B1"><v>2</v></c></row></sheetData>' },
        ] }) },
        book('headers', `<sheetData><row r="1">${text('A1', 'Name')}${text('B1', 'Total')}${text('C1', 'Name')}</row>`
            + `${grid(8, 3).replace(/ r="(\w?)(\d+)"/g, (_, col: string, row: string) => ` r="${col}${Number(row) + 1}"`)}</sheetData>`),
    ];
}

export interface DifferentialResult {
    /** Saves written. */
    saves: number;
    /** Of those, how many took the cells over the open source. */
    adopted: number;
    /** Undo of an earlier Save's cell among them. */
    undone: number;
    /** Edits the writer or the planner refused. */
    refused: number;
    adopted_by_workbook: Map<string, number>;
    differences: string[];
}

function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        return state / 0x1_0000_0000;
    };
}

const VALUES = [
    '42', '-7.25', '1e3', '0.1', 'text', ' spaced ', 'two\nlines', 'TRUE', 'false', '2024-03-15', '6/1/23',
    '50%', '$1,234.50', '#N/A', '<&>', "Data!A1", '_x0041_', '00123', '9007199254740993', '1/3', 'é😀', '12:30', 'x'.repeat(300),
];

/** What a source tells the rest of the app, for everything but where its cells are kept. */
export function source_differences(left: DataSource, right: DataSource, next: () => number = random(1)): string[] {
    const found: string[] = [];
    const check = (what: string, a: unknown, b: unknown): void => {
        if (!isDeepStrictEqual(a, b)) found.push(`${what}: ${JSON.stringify(a)?.slice(0, 300)} is not ${JSON.stringify(b)?.slice(0, 300)}`);
    };
    check('meta', left.meta(), right.meta());
    check('warnings', left.warnings, right.warnings);
    check('styles', left.append_style_dependency_fingerprint?.([0, null], 0), right.append_style_dependency_fingerprint?.([0, null], 0));
    type Headed = DataSource & { planning_input?(): unknown };
    check('headers', (left as Headed).planning_input?.(), (right as Headed).planning_input?.());
    for (const [index, sheet] of right.meta().sheets.entries()) {
        if (found.length > 0) return found;
        check(`populated rows of ${sheet.name}`,
            left.populated_canonical_rows?.(index), right.populated_canonical_rows?.(index));
        check(`row projection of ${sheet.name}`, left.row_projection_signature?.(index), right.row_projection_signature?.(index));
        for (let start = 0; start < sheet.rowCount && found.length === 0; start += PAGE) {
            check(`rows of ${sheet.name} from ${start}`, left.read_rows(index, start, PAGE), right.read_rows(index, start, PAGE));
        }
        if (sheet.rowCount === 0 || sheet.columnCount === 0) continue;
        const rows = Array.from({ length: 5 }, () => Math.floor(next() * sheet.rowCount));
        const columns = Array.from({ length: 3 }, () => Math.floor(next() * sheet.columnCount));
        check(`picked rows of ${sheet.name}`, left.read_rows_indexed?.(index, rows), right.read_rows_indexed?.(index, rows));
        check(`columns of ${sheet.name}`,
            left.read_columns?.(index, rows[0]!, 40, columns), right.read_columns?.(index, rows[0]!, 40, columns));
    }
    return found;
}

/** Save random edits over `workbooks` until `more` says to stop, comparing every one. */
export async function saved_cells_differential(
    workbooks: readonly NamedWorkbook[], seed: number, more: (saves: number) => boolean,
): Promise<DifferentialResult> {
    const next = random(seed);
    const pick = (count: number): number => Math.floor(next() * count);
    const profile = profile_for(FILE);
    const result: DifferentialResult = {
        saves: 0, adopted: 0, undone: 0, refused: 0, adopted_by_workbook: new Map(), differences: [],
    };
    while (more(result.saves)) {
        const { name, raw } = workbooks[pick(workbooks.length)]!;
        let bytes = raw;
        const state: PerFileState = next() < 0.3 ? { excelFirstRowHeaders: { Data: next() < 0.5 ? 'on' : 'off' } } : {};
        let source = await profile.build_source(bytes, FILE, state);
        let structure: ReturnType<typeof observe_xlsx_structure> | undefined = observe_xlsx_structure(bytes);
        const undo: { sheet: number; write: StoredCellWrite; text: string; saved: string }[] = [];
        // A chain of Saves on one open file.
        for (let left = 1 + pick(8); left > 0 && more(result.saves); left -= 1) {
            const sheet_index = pick(source.meta().sheets.length);
            const sheet = source.meta().sheets[sheet_index]!;
            const fresh = await profile.build_source(bytes, FILE, state);
            const shown = (row: number, col: number): string => {
                const at = fresh.projected_row_index?.(sheet_index, row);
                return at === undefined ? sheet.columnNames?.[col] ?? '' : fresh.read_rows(sheet_index, at, 1).rows[0]?.[col]?.raw ?? '';
            };
            const dirty: Record<string, CsvDirtyEntry> = {};
            const edits: Record<string, string> = {};
            const put = (row: number, col: number, value: string, options?: Parameters<typeof make_dirty_entry>[6]): void => {
                edits[`${row}:${col}`] = value;
                dirty[`${row}:${col}`] = make_dirty_entry(value, shown(row, col), undefined, undefined, undefined, undefined, options);
            };
            const past = undo.filter((entry) => entry.sheet === sheet_index);
            const undoing = past.length > 0 && next() < 0.35;
            if (undoing) {
                const { write, text, saved } = past[pick(past.length)]!;
                if (write.before !== undefined && shown(write.sourceRow, write.sourceColumn) === saved) {
                    put(write.sourceRow, write.sourceColumn, text, { storedValue: { value: text, cell: write.before ?? ABSENT_CELL } });
                }
            } else {
                for (let count = 1 + pick(4); count > 0; count -= 1) {
                    // Mostly where cells are, sometimes just past them.
                    const row = pick(sheet.sourceRowCount + (next() < 0.1 ? 2 : 0));
                    const col = pick(sheet.columnCount + (next() < 0.05 ? 1 : 0));
                    put(row, col, next() < 0.2 ? '' : next() < 0.03 ? '=1+1'
                        : `${VALUES[pick(VALUES.length)]!}${next() < 0.2 ? pick(1_000) : ''}`);
                }
            }
            const keys = Object.keys(edits);
            if (keys.length === 0) continue;
            const worksheets = [{ sheet_index, edits, wanted_bases: new Set(keys), dirty_edits: dirty }];
            const stored: StoredCellWrite[] = [];
            const save = (from: DataSource) => {
                const plan = profile.plan_save!({ source: from, file_path: FILE, worksheets });
                const written = plan.produce(bytes, (_index, cells) => { stored.splice(0, stored.length, ...cells); },
                    [{ sheetIndex: sheet_index, keys }], true) as Uint8Array;
                return { written, saved: plan.saved_cells?.value };
            };
            const texts = new Map(keys.map((key) => {
                const [row, col] = key.split(':').map(Number) as [number, number];
                return [key, shown(row, col)] as const;
            }));
            const report = (difference: string): void => {
                result.differences.push(`${name}, seed ${seed}, save ${result.saves}, ${JSON.stringify(edits)}: ${difference}`);
            };
            const attempt = (from: DataSource) => {
                try {
                    return save(from);
                } catch (error) {
                    return String(error);
                }
            };
            const expected = attempt(fresh);
            const outcome = attempt(source);
            if (typeof expected === 'string' || typeof outcome === 'string') {
                if (expected === outcome) result.refused += 1;
                else {
                    const said = (what: typeof outcome) => typeof what === 'string' ? `says ${what}` : 'saves';
                    report(`a fresh open ${said(expected)}, and this one ${said(outcome)}`);
                }
                continue;
            }
            if (Buffer.compare(expected.written, outcome.written) !== 0) report('the next Save writes other bytes');
            result.saves += 1;
            bytes = outcome.written;
            const opened = await profile.build_source(bytes, FILE, state);
            const adopted = outcome.saved && profile.build_saved_source!(source, outcome.saved, state);
            const observed = observe_xlsx_structure(bytes);
            if (adopted !== undefined) {
                result.adopted += 1;
                if (undoing) result.undone += 1;
                result.adopted_by_workbook.set(name, (result.adopted_by_workbook.get(name) ?? 0) + 1);
                for (const difference of source_differences(adopted, opened, next)) report(difference);
                const carried = structure_with_saved_cells(structure, outcome.saved!);
                if (carried !== undefined && !isDeepStrictEqual(in_row_order(carried), in_row_order(observed))) report('its structure differs');
            }
            for (const write of stored) {
                const key = `${write.sourceRow}:${write.sourceColumn}`;
                const at = opened.projected_row_index?.(sheet_index, write.sourceRow);
                const saved = at === undefined ? undefined : opened.read_rows(sheet_index, at, 1).rows[0]?.[write.sourceColumn]?.raw;
                if (saved != null && (write.before as StoredCell | null | undefined)?.f === undefined) {
                    undo.push({ sheet: sheet_index, write, text: texts.get(key) ?? '', saved });
                }
            }
            source = adopted ?? opened;
            structure = observed;
        }
    }
    return result;
}
