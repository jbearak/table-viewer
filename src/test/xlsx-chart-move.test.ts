import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { move_chart_sources, moved_chart_parts } from '../xlsx-chart-move';
import { write_xlsx_workbook_cell_edits } from '../xlsx-package';
import { RuleMoves } from '../xlsx-rule-move';
import { ZipPackage } from '../zip-package';
import type { XlsxFormulaCellMove } from '../xlsx-formula';

// XlsxWriter 3.3.5. Sales Q1 has three columns, Dashboard an embedded
// line chart and Scatter a chartsheet. Both charts have custom cell labels.
const book = readFileSync('src/test/fixtures/cut-charts.xlsx');
const chart1 = '/xl/charts/chart1.xml', chart2 = '/xl/charts/chart2.xml';
const part = (raw: Uint8Array, path: string) => ZipPackage.open(raw).read_text(path)!;
const cut = (sourceRow: number, sourceColumn: number, destinationRow: number, destinationColumn: number,
    order = 1, sheetIndex = 0): XlsxFormulaCellMove =>
    ({ sourceRow, sourceColumn, destinationRow, destinationColumn, order, sheetIndex });
const data = [['Day', 'Revenue', 'Label'], ['1', '7', 'One'], ['2', '8', 'Two'], ['3', '9', 'Three']];
const block = data.flatMap((row, r) => row.map((_, c) => cut(r, c, r + 5, c + 4)));
const values = block.filter(m => m.sourceColumn === 1 && m.sourceRow > 0);
const save = (moves: XlsxFormulaCellMove[], raw: Uint8Array = book) => write_xlsx_workbook_cell_edits(raw, [{
    sheetIndex: 0,
    edits: moves.flatMap(({ sourceRow, sourceColumn, destinationRow, destinationColumn, order }) => [
        { row: sourceRow, col: sourceColumn, value: '' },
        { row: destinationRow, col: destinationColumn, value: data[sourceRow][sourceColumn],
            movedFrom: { row: sourceRow, col: sourceColumn, order } },
    ]),
}]);

it('updates the embedded chart and scatter chartsheet, including titles, cell labels and both axes', () => {
    const out = save(block);
    for (const path of [chart1, chart2]) {
        const before = part(book, path);
        const after = part(out, path);
        expect(after).toBe(before.replace(/\$([ABC])\$([1-4])/g, (_, c, r) =>
            '$' + String.fromCharCode(c.charCodeAt(0) + 4) + '$' + (Number(r) + 5)));
        expect(after).toContain("'Sales Q1'!$F$7:$F$9");
        expect(after).toContain("'Sales Q1'!$G$8");
    }
    for (const path of ['/xl/drawings/drawing1.xml', '/xl/drawings/_rels/drawing2.xml.rels',
        '/xl/chartsheets/sheet1.xml', '/xl/styles.xml']) expect(part(out, path)).toBe(part(book, path));
});

it('leaves the series bytes alone on first, interior, last and unrelated cuts', () => {
    for (const move of values) {
        const out = save([move]);
        for (const path of [chart1, chart2]) expect(part(out, path)).toBe(part(book, path));
    }
    const out = save(values);
    expect(part(out, chart1)).toBe(part(book, chart1).replace('$B$2:$B$4', '$F$7:$F$9'));
});

// The fixture writers lack ChartEx, c15 filtered-series extensions and
// c15:datalabelsRange (XlsxWriter emits individual c:f labels instead).
const c = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const cx = 'http://schemas.microsoft.com/office/drawing/2014/chartex';
const c15 = 'http://schemas.microsoft.com/office/drawing/2012/chart';
const c16 = 'http://schemas.microsoft.com/office/drawing/2014/chart';
const chart = (body: string) => Buffer.from(`<q:chartSpace xmlns:q="${c}" xmlns:x="${c15}" xmlns:y="${c16}"`
    + ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' + body + '</q:chartSpace>');
const rewrite = (xml: Buffer, moves: XlsxFormulaCellMove[], hosts = [0]) =>
    Buffer.from(move_chart_sources(xml, chart1, new Set(hosts), new RuleMoves(['Data', 'Other'], moves))).toString();
const f = (text: string) => `<q:f>${text}</q:f>`;
const a1 = cut(0, 0, 3, 3);

it('moves unions, preserves spelling, and skips names, literals, tables, external books and foreign elements', () => {
    const xml = chart(f("('Data'!$B4:Data!B$2, Data!B2,Other!B2)") + f('Choices') + f('Data!Names')
        + f('Table1[Amount]') + f('[1]Data!$B$2:$B$4') + f("'[Book.xlsx]Data'!B2")
        + f('"B2"') + '<!--<q:f>B2</q:f>--><q:f xmlns:q="urn:custom">B2</q:f>');
    expect(rewrite(xml, values)).toBe(xml.toString().replace('$B4:Data!B$2, Data!B2', '$F9:Data!F$7, Data!F7'));
});

it('keeps full and visible filtered sources together, independently for each parent reference', () => {
    const xml = chart('<q:numRef>' + f('Data!$B$2:$B$3') + '<q:extLst><q:ext uri="filter">'
        + '<x:fullRef><x:sqref>Data!$B$2:$B$4</x:sqref></x:fullRef>'
        + '<x:formulaRef><x:sqref>Data!$B$2:$B$3</x:sqref></x:formulaRef>'
        + '<x:levelRef><x:sqref>Data!$B$3</x:sqref></x:levelRef></q:ext></q:extLst></q:numRef>'
        + '<q:strRef>' + f('Data!$B$2:$B$3') + '</q:strRef>');
    const partial = rewrite(xml, values.slice(0, 2));
    expect(partial).toBe(xml.toString().replace('<q:strRef><q:f>Data!$B$2:$B$3', '<q:strRef><q:f>Data!$F$7:$F$8'));
    expect(rewrite(xml, values)).toBe(xml.toString().replace(/\$B\$(\d)/g, (_, r) => '$F$' + (Number(r) + 5)));
});

it('follows c15 cell labels, filtered titles, hidden series, direct fullRef and alternate representations', () => {
    const xml = chart('<mc:AlternateContent><mc:Choice Requires="x">'
        + '<x:datalabelsRange><x:f>Data!A1</x:f></x:datalabelsRange>'
        + '<x:filteredSeriesTitle><q:strRef>' + f('Data!A1') + '</q:strRef></x:filteredSeriesTitle>'
        + '<x:filteredLineSeries><q:numRef>' + f('Data!A1') + '</q:numRef></x:filteredLineSeries>'
        + '<y:fullRef>Data!A1</y:fullRef></mc:Choice><mc:Fallback>' + f('Data!A1') + '</mc:Fallback></mc:AlternateContent>');
    expect(rewrite(xml, [a1])).toBe(xml.toString().replaceAll('A1', 'D4'));
});

it('replays sparse subsets, swaps, overlaps, chains, and a return trip', () => {
    const xml = chart(f('A1:A2') + f('A1:C1') + f('A1'));
    expect(rewrite(xml, [a1, cut(1, 0, 4, 3), cut(0, 2, 3, 5)])).toContain(f('D4:D5') + f('A1:C1') + f('D4'));
    expect(rewrite(xml, [a1, cut(3, 3, 0, 0, 2)])).toBe(xml.toString());
    expect(rewrite(xml, [cut(3, 3, 4, 7, 2), a1])).toContain(f('H5'));
    expect(rewrite(chart(f('A1,B1')), [cut(0, 0, 0, 1), cut(0, 1, 0, 0)])).toContain(f('B1,A1'));
    expect(rewrite(xml, [cut(0, 0, 1, 0), cut(1, 0, 2, 0)])).toContain(f('A2:A3') + f('A1:C1') + f('A2'));
});

// Start with XlsxWriter's package and edit just the unsupported features:
// shared hosts, cyclic user-shape links, ChartEx and damaged XML/relations.
const drawingRels = '/xl/drawings/_rels/drawing1.xml.rels';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const art = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const frame = (prefix: string, id: string) => `<${prefix}:graphicFrame><a:graphic><a:graphicData uri="${c}">`
    + `<c:chart r:id="${id}"/></a:graphicData></a:graphic></${prefix}:graphicFrame>`;
function variant(changes: Record<string, string | Buffer>) {
    const zip = ZipPackage.open(book);
    for (const [path, text] of Object.entries(changes)) zip.add(path, Buffer.from(text));
    return zip.write();
}

it('follows ChartEx relationships to nonstandard paths and splices dimensions and text without touching caches', () => {
    const path = '/xl/extra/dim.xml';
    const xml = `<chartSpace xmlns="${cx}"><chartData><data id="0"><numDim type="val">`
        + `<f dir="col">'Sales Q1'!$B$2:$B$4</f><lvl><pt idx="0">7</pt></lvl></numDim></data></chartData>`
        + `<chart><title><tx><txData><f>'Sales Q1'!$B$2</f><v>7</v></txData></tx></title></chart></chartSpace>`;
    const raw = variant({
        [drawingRels]: part(book, drawingRels).replace(rel + '/chart',
            'http://schemas.microsoft.com/office/2014/relationships/chartEx').replace('../charts/chart1.xml', path),
        [path]: xml,
    });
    const out = save(values, raw);
    expect(part(out, path)).toBe(xml.replaceAll('$B$2', '$F$7').replace('$B$4', '$F$9'));
    expect(part(out, chart1)).toBe(part(book, chart1));
});

it('resolves unqualified worksheet sources, refuses disagreeing hosts and accepts shared qualified charts', () => {
    const local = chart(f('B2:B4'));
    expect(rewrite(local, values, [0])).toContain(f('F7:F9'));
    expect(rewrite(local, values, [1])).toBe(local.toString());
    expect(rewrite(local, [...values, ...values.map(m => ({ ...m, sheetIndex: 1 }))], [0, 1])).toContain(f('F7:F9'));
    expect(() => rewrite(local, values, [-1])).toThrow(/unambiguous worksheet/);
    expect(rewrite(local, [a1], [-1])).toBe(local.toString());
    const shared = {
        '/xl/worksheets/_rels/sheet1.xml.rels': part(book, '/xl/worksheets/_rels/sheet2.xml.rels'),
        '/xl/worksheets/sheet1.xml': part(book, '/xl/worksheets/sheet1.xml').replace('</worksheet>', '<drawing r:id="rId1"/></worksheet>'),
    };
    expect(() => save(values, variant({ ...shared, [chart1]: local }))).toThrow(/chart1.xml.*unambiguous worksheet/);
    expect(part(save(values, variant(shared)), chart1)).toBe(part(save(values), chart1));
});

it('follows a chart user-shape drawing once through a cycle, folding case aliases and ignoring external targets', () => {
    const path = '/xl/charts/extra.xml';
    const withShapes = part(book, chart1).replace('</c:chartSpace>', '<c:userShapes r:id="rId1"/></c:chartSpace>');
    expect(part(save(values, variant({ [chart1]: withShapes })), chart1))
        .toBe(withShapes.replace('$B$2:$B$4', '$F$7:$F$9'));
    const raw = variant({
        [chart1]: withShapes,
        '/xl/charts/_rels/chart1.xml.rels': part(book, drawingRels)
            .replace(rel + '/chart"', rel + '/chartUserShapes"').replace('../charts/chart1.xml', '../drawings/shapes.xml'),
        '/xl/drawings/shapes.xml': `<cdr:userShapes xmlns:cdr="http://schemas.openxmlformats.org/drawingml/2006/chartDrawing"`
            + ` xmlns:c="${c}" xmlns:r="${rel}" xmlns:a="${art}">`
            + ['rId1', 'a', 'b'].map(id => `<cdr:relSizeAnchor>${frame('cdr', id)}</cdr:relSizeAnchor>`).join('')
            + '</cdr:userShapes>',
        '/xl/drawings/_rels/shapes.xml.rels': part(book, drawingRels).replace('chart1.xml', 'CHART1.XML')
            .replace('</Relationships>', `<Relationship Id="a" Type="${rel}/chart" Target="..${path.slice(3)}"/>`
                + `<Relationship Id="b" Type="${rel}/chart" TargetMode="External" Target="https://example.org/chart"/></Relationships>`),
        [path]: chart(f("'Sales Q1'!B2:B4")),
    });
    const out = save(values, raw);
    expect(part(out, path)).toContain(f("'Sales Q1'!F7:F9"));
    expect(part(out, chart1)).toBe(withShapes.replace('$B$2:$B$4', '$F$7:$F$9'));
});

it('refuses unreadable sources and malformed XML, while preserving inactive text', () => {
    const foreign = chart('<f xmlns="urn:foreign">Data!A1:</f>' + f('#REF!'));
    expect(rewrite(foreign, [a1])).toBe(foreign.toString());
    for (const invalid of [f('Data!A1:'), f("'Data!A1"), f('Data!A1:Other!B2'), f('A<x:bad/>1'), '<q:f/>',
        '<q:f>Data!A1']) {
        expect(() => rewrite(chart(invalid), [a1])).toThrow(/chart1.xml/);
    }
    const long = chart(f('A1,' + 'N'.repeat(8189)));
    expect(() => rewrite(long, [cut(0, 0, 1000, 100)])).toThrow(/length limit/);
    expect(rewrite(long, values)).toBe(long.toString());
});

it('rejects broken chart links and only requires UTF-8 when the part changes', () => {
    const rels = part(book, drawingRels);
    for (const bad of [rels.replace('chart1.xml', 'absent.xml'),
        rels.replace('</Relationships>', `<Relationship Id="rId1" Type="${rel}/image" Target="x"/></Relationships>`)]) {
        expect(() => save(values, variant({ [drawingRels]: bad }))).toThrow(/chart|drawing/);
    }
    const utf16 = (text: string) => variant({ [chart1]: Buffer.from('\ufeff' + chart(f(text)), 'utf16le') });
    expect(() => save(values, utf16("'Sales Q1'!B2:B4"))).toThrow(/UTF-8/);
    const safe = utf16("'Sales Q1'!A2:A4");
    expect(ZipPackage.open(save(values, safe)).read(chart1)).toEqual(ZipPackage.open(safe).read(chart1));
});

it.each([false, true])('skips 1,000 partial round trips for 1,000 series, later whole cut = %s', whole => {
    const moves = Array.from({ length: 1000 }, (_, i) => [
        cut(0, 0, 0, 6, 2 * i), cut(0, 6, 0, 0, 2 * i + 1),
    ]).flat();
    if (whole) for (let i = 0; i <= 1000; i++) moves.push(cut(i, 0, i, 6, 2000));
    const xml = chart(Array.from({ length: 1000 }, (_, i) =>
        '<q:ser><q:val><q:numRef>' + f(`Data!$A$1:$A$${i + 2}`) + '</q:numRef></q:val></q:ser>').join(''));
    const index = new RuleMoves(['Data'], moves);
    const out = move_chart_sources(xml, chart1, new Set([0]), index);
    expect(index.operations).toBeLessThan(40_000);
    expect(index.candidates).toBe(whole ? 1000 : 0);
    if (whole) expect(Buffer.from(out).toString()).toBe(xml.toString().replaceAll('$A$', '$G$'));
    else expect(out).toBe(xml);
});

it('preserves strict namespace aliases, comments, CDATA and entity-escaped sheet names outside changed slots', () => {
    const xml = Buffer.from('<chartSpace xmlns="http://purl.oclc.org/ooxml/drawingml/chart">'
        + '<f>\'A &amp; B\'!$A<!-- gap -->$1</f><f><![CDATA[Other!A1]]></f></chartSpace>');
    const out = move_chart_sources(xml, chart1, new Set([0]), new RuleMoves(['A & B', 'Other'], [a1]));
    expect(Buffer.from(out).toString()).toBe(xml.toString().replace('$A<!-- gap -->$1', '$D$4'));
});

it('agrees with a per-cell snapshot for 100 generated sparse gestures, chains and reversed ranges', () => {
    let seed = 174;
    const draw = (n: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 16) % n;
    };
    const address = (r: number, c: number) => '$' + String.fromCharCode(65 + c) + '$' + (r + 1);
    for (let i = 0; i < 100; i++) {
        let row = draw(4), col = draw(4);
        const height = draw(2), width = draw(2);
        const formula = () => address(row + height, col + width) + ':' + address(row, col);
        const xml = chart(f(formula()));
        const moves: XlsxFormulaCellMove[] = [];
        for (let order = 0; order < 5; order++) {
            const fromRow = draw(2) ? row : draw(4), fromCol = draw(2) ? col : draw(4);
            const dr = draw(4) - fromRow, dc = draw(4) - fromCol;
            if (!dr && !dc) continue;
            const moved = new Set<string>();
            for (let r = fromRow; r <= fromRow + 1; r++) {
                for (let c = fromCol; c <= fromCol + 1; c++) {
                    if (!draw(4)) continue;
                    moved.add(address(r, c));
                    moves.push(cut(r, c, r + dr, c + dc, order));
                }
            }
            let whole = true;
            for (let r = row; r <= row + height; r++) {
                for (let c = col; c <= col + width; c++) whole &&= moved.has(address(r, c));
            }
            if (whole) { row += dr; col += dc; }
        }
        expect(rewrite(xml, moves)).toContain(f(formula()));
    }
});

it('indexes 1,000 independent series against 1,000 disjoint gestures by source position', () => {
    const moves = Array.from({ length: 1000 }, (_, i) => cut(2 * i, 0, 2 * i, 2, i));
    const xml = chart(moves.map((_, i) => '<q:ser><q:val><q:numRef>' + f('A' + (2 * i + 2))
        + '</q:numRef></q:val></q:ser>').join(''));
    const index = new RuleMoves(['Data'], moves);
    expect(move_chart_sources(xml, chart1, new Set([0]), index)).toBe(xml);
    expect(index.operations).toBeLessThanOrEqual(2000);
    expect(index.candidates).toBe(0);
});

it('never opens charts or drawings for a plain edit, even with unsupported chart formulas', () => {
    const xml = chart(f("'Sales Q1'!R1C1") + f("'Sales Q1:Dashboard'!A1"));
    const raw = variant({ [chart1]: xml });
    const read = vi.spyOn(ZipPackage.prototype, 'read');
    try {
        const out = write_xlsx_workbook_cell_edits(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: 'Day 1' }] }]);
        const empty = new RuleMoves(['Sales Q1'], []);
        const worksheet = vi.fn(() => Buffer.alloc(0));
        expect(moved_chart_parts(ZipPackage.open(raw), [{ path: dashboard }], worksheet, () => empty, () => {})).toEqual([]);
        expect(worksheet).not.toHaveBeenCalled();
        expect(read.mock.calls.filter(([path]) => /xl\/(charts|drawings)\//.test(path))).toEqual([]);
        expect(part(out, chart1)).toBe(xml.toString());
    } finally {
        read.mockRestore();
    }
    expect(rewrite(xml, [])).toBe(xml.toString());
});

it('preserves unsupported sources outside the cut and refuses affected ones', () => {
    const xml = chart(f('Other!R1C1') + f('Other!A1:') + f('Data!R2C2') + f('Data:Other!B2')
        + f('Other!A1(') + f('Missing!R1C1'));
    expect(rewrite(xml, [a1])).toBe(xml.toString());
    for (const operand of ['Data!R1C1', 'Data:Other!A1']) {
        expect(() => rewrite(chart(f(operand)), [a1])).toThrow(/chart source/);
    }
});

it('moves quoted and bare current-book references without dropping [0] or spill markers', () => {
    const xml = chart(f("('[0]Data'!B2:B4,[0]Data!B2,[1]Data!B2)") + f('Data!B2:B4#'));
    expect(rewrite(xml, values)).toBe(xml.toString().replaceAll('B2:B4', 'F7:F9').replace('[0]Data!B2', '[0]Data!F7'));
    const before = part(book, chart1).replace("'Sales Q1'!$B$2:$B$4", "'[0]Sales Q1'!$B$2:$B$4");
    expect(part(save(values, variant({ [chart1]: before })), chart1)).toBe(before.replace('$B$2:$B$4', '$F$7:$F$9'));
});

it('leaves XlsxWriter named sources intact while the name writer moves their definition', () => {
    const raw = readFileSync('src/test/fixtures/cut-chart-name.xlsx');
    const out = save(values, raw);
    expect(part(out, chart1)).toContain('<c:f>Data!Cafe\u0301</c:f>');
    expect(part(out, chart1)).toBe(part(raw, chart1));
    expect(part(out, '/xl/workbook.xml')).toContain('name="Cafe\u0301">Data!$F$7:$F$9</definedName>');
    const xml = chart(f('Data!Revenue?') + f('Data!B2?') + f('Data!Cost?B2'));
    expect(rewrite(xml, values)).toBe(xml.toString());
});

const full = (name: string, range: string) => `<x:${name}><x:sqref>${range}</x:sqref></x:${name}>`;
it('accepts the unquoted spaced worksheet qualifier in a formulaRef', () => {
    const xml = chart(full('formulaRef', 'Sales Q1!B2:B4'));
    const out = move_chart_sources(xml, chart1, new Set([1]), new RuleMoves(['Sales Q1', 'Other'], values));
    expect(Buffer.from(out).toString()).toBe(xml.toString().replace('B2:B4', 'F7:F9'));
});

it.each(['numRef', 'strRef', 'val', 'cat', 'ser'])('couples visible and full sources under %s', parent => {
    for (const name of ['fullRef', 'formulaRef']) {
        const ext = '<q:extLst><q:ext>' + full(name, 'Data!B2:B4') + '</q:ext></q:extLst>';
        const ref = parent === 'strRef' || parent === 'cat' ? 'strRef' : 'numRef';
        const visible = `<q:${ref}>` + f('Data!B2:B3') + (parent === ref ? ext : '') + `</q:${ref}>`;
        const role = ref === 'strRef' ? 'cat' : 'val';
        const xml = chart(`<q:ser><q:${role}>` + visible + (parent === role ? ext : '')
            + `</q:${role}>` + (parent === 'ser' ? ext : '') + '</q:ser>');
        expect(rewrite(xml, values.slice(0, 2))).toBe(xml.toString());
        expect(rewrite(xml, values)).toBe(xml.toString().replace('B2:B3', 'F7:F8').replace('B2:B4', 'F7:F9'));
    }
});

it('applies whole cuts independently to unions, repeated full sources and alternate spellings', () => {
    for (const anchors of [
        full('fullRef', '(Data!B2:B4,Data!A1)'),
        full('fullRef', 'Data!B2:B4') + full('fullRef', 'Data!A1'),
        '<mc:AlternateContent><mc:Choice>' + full('fullRef', 'Data!B2:B4') + '</mc:Choice><mc:Fallback>'
            + full('fullRef', "'DATA'!$B$4:$B$2") + '</mc:Fallback></mc:AlternateContent>',
    ]) {
        const xml = chart('<q:numRef>' + f('Data!B2:B3') + anchors + '</q:numRef>');
        expect(rewrite(xml, values.slice(0, 2))).toBe(xml.toString());
        expect(rewrite(xml, values)).toBe(xml.toString().replace('B2:B3', 'F7:F8').replace('B2:B4', 'F7:F9')
            .replace('$B$4:$B$2', '$F$9:$F$7'));
    }
});

it('compares resolved sheets before coupling a filtered source to its visible range', () => {
    for (const [visible, anchor] of [['B2:B3', 'Data!B2:B4'], ['Data!B2:B3', 'B2:B4']]) {
        const xml = chart('<q:numRef>' + f(visible) + full('fullRef', anchor) + '</q:numRef>');
        expect(rewrite(xml, values, [1])).toBe(xml.toString());
        expect(rewrite(xml, values, [0])).toBe(xml.toString().replace('B2:B3', 'F7:F8').replace('B2:B4', 'F7:F9'));
        expect(() => rewrite(xml, values, [0, 1])).toThrow(/unambiguous worksheet/);
    }
});

const dashboard = '/xl/worksheets/sheet2.xml', dataSheet = '/xl/worksheets/sheet1.xml';
const dashboardRels = '/xl/worksheets/_rels/sheet2.xml.rels';
const drawing = '/xl/drawings/drawing1.xml';

it.each([dashboard, dataSheet])('leaves dangling drawing IDs and unused targets unchanged on %s', path => {
    const rels = path === dashboard ? dashboardRels : '/xl/worksheets/_rels/sheet1.xml.rels';
    const dangling = '<drawing r:id="missing"/>';
    const raw = variant({
        [dashboard]: part(book, dashboard).replace('<drawing r:id="rId1"/>', ''),
        [path]: part(book, path).replace('<drawing r:id="rId1"/>', '').replace('</worksheet>', dangling + '</worksheet>'),
        [rels]: part(book, dashboardRels),
    });
    const out = save(values, raw);
    for (const untouched of [rels, drawing, drawingRels, chart1]) expect(part(out, untouched)).toBe(part(raw, untouched));
    if (path === dashboard) expect(part(out, path)).toBe(part(raw, path));
    else expect(part(out, path)).toContain(dangling);
});

it('follows namespace-qualified IDs only and ignores custom drawing elements and unused chart links', () => {
    const orphan = '/xl/charts/orphan.xml';
    const raw = variant({
        [dataSheet]: part(book, dataSheet).replace('</worksheet>', '<extLst><ext><custom:drawing xmlns:custom="urn:custom"'
            + ' r:id="bad"/></ext></extLst></worksheet>'),
        '/xl/worksheets/_rels/sheet1.xml.rels': part(book, dashboardRels).replace('rId1', 'bad').replace('drawing1.xml', 'absent.xml'),
        [dashboard]: part(book, dashboard).replace('<drawing r:id=', `<drawing xmlns:z="${rel}" z:id=`),
        [drawingRels]: part(book, drawingRels).replace('</Relationships>',
            `<Relationship Id="unused" Type="${rel}/chart" Target="../charts/orphan.xml"/>`
            + `<Relationship Id="bad" Type="${rel}/chart" Target="../charts/absent.xml"/></Relationships>`),
        [orphan]: part(book, chart1),
    });
    const out = save(values, raw);
    expect(part(out, orphan)).toBe(part(raw, orphan));
    expect(part(out, chart1)).toContain('$F$7:$F$9');
    const unmatched = variant({ [drawingRels]: part(book, drawingRels).replace('rId1', 'missing') });
    expect(part(save(values, unmatched), chart1)).toBe(part(book, chart1));
});

it('refuses unreadable parts reached by live drawing or chart IDs', () => {
    for (const path of [drawing, chart1]) {
        expect(() => save(values, variant({ [path]: '<broken>' }))).toThrow(/cannot read the chart or drawing/);
    }
    const missing = part(book, dashboardRels).replace('drawing1.xml', 'absent.xml');
    expect(() => save(values, variant({ [dashboardRels]: missing }))).toThrow(/missing chart or drawing part/);
});

// XlsxWriter cannot share a drawing across sheets. Reuse its live sheet
// link and fan one drawing out to as many qualified charts as hosts.
it('visits a shared drawing once without copying every host into every chart', () => {
    const count = 256;
    const zip = ZipPackage.open(book);
    const hosts = Array.from({ length: count }, (_, i) => ({ path: `xl/worksheets/host${i}.xml` }));
    const worksheet = zip.read(dashboard)!;
    const link = zip.read(dashboardRels)!;
    const refs: string[] = [], links: string[] = [];
    for (let i = 0; i < count; i++) {
        zip.add(`/xl/worksheets/_rels/host${i}.xml.rels`, link);
        zip.add(`/xl/charts/shared${i}.xml`, chart(f('Data!B2:B4')));
        refs.push(`<xdr:absoluteAnchor>${frame('xdr', 'id' + i)}</xdr:absoluteAnchor>`);
        links.push(`<Relationship Id="id${i}" Type="${rel}/chart" Target="../charts/shared${i}.xml"/>`);
    }
    zip.add(drawing, Buffer.from('<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"'
        + ` xmlns:c="${c}" xmlns:r="${rel}" xmlns:a="${art}">${refs.join('')}</xdr:wsDr>`));
    zip.add(drawingRels, Buffer.from(part(book, drawingRels).replace(/<Relationship .+?\/>/, links.join(''))));
    const moves = new RuleMoves(['Data'], values);
    const add = vi.spyOn(Set.prototype, 'add');
    try {
        const changes = moved_chart_parts(zip, hosts, () => worksheet, () => moves, () => {});
        const numericAdds = add.mock.calls.filter(([key]) => typeof key === 'number').length;
        expect(changes).toHaveLength(count);
        expect(numericAdds).toBeLessThan(count * 3);
    } finally {
        add.mockRestore();
    }
});

// XlsxWriter emits the explicit current-book qualifier and unquoted emoji
// sheet name verbatim. Both are valid spellings to retain on a coordinate edit.
it.each([
    ['current-book', "'[0]Sales (Q1)'"],
    ['emoji-sheet', 'Sales💰'],
])('updates the XlsxWriter %s source while preserving its qualifier', (fixture, qualifier) => {
    const raw = readFileSync(`src/test/fixtures/cut-chart-${fixture}.xlsx`);
    const before = part(raw, chart1);
    expect(before).toContain(`<c:f>${qualifier}!$B$2:$B$4</c:f>`);
    expect(part(save(values, raw), chart1)).toBe(before.replace('$B$2:$B$4', '$F$7:$F$9'));
});

it('uses the workbook definition for XlsxWriter’s sheet-local Revenue€ source', () => {
    const raw = readFileSync('src/test/fixtures/cut-chart-euro-name.xlsx');
    const out = save(values, raw);
    expect(part(out, chart1)).toContain('<c:f>Data!Revenue€</c:f>');
    expect(part(out, chart1)).toBe(part(raw, chart1));
    expect(part(out, '/xl/workbook.xml')).toContain('name="Revenue€" localSheetId="0">Data!$F$7:$F$9</definedName>');
});

it('lexes each qualifier and corner independently of commas and parentheses inside quotes', () => {
    const qualifier = "'[0]Q1, O''Brien (💰)'!";
    const union = `(${qualifier}B2:${qualifier}B4,'[1]Q1, O''Brien (💰)'!B2,Sales💰!B2)`;
    const xml = chart(f(union) + full('formulaRef', union) + `<cx:f xmlns:cx="${cx}">${union}</cx:f>`);
    const moves = new RuleMoves(["Q1, O'Brien (💰)", 'Sales💰'], [...values, ...values.map(m => ({ ...m, sheetIndex: 1 }))]);
    const out = move_chart_sources(xml, chart1, new Set([0]), moves);
    expect(Buffer.from(out).toString()).toBe(xml.toString().replaceAll(qualifier + 'B2', qualifier + 'F7')
        .replaceAll(qualifier + 'B4', qualifier + 'F9').replaceAll('Sales💰!B2', 'Sales💰!F7'));
});

it.each(['fullRef', 'formulaRef'])('moves an exact %s union member independently of its enclosing area', name => {
    const source = '(Data!$B$2:$B$4,Data!$B$3)';
    const xml = chart('<q:numRef>' + f(source) + full(name, source) + '</q:numRef>');
    expect(rewrite(xml, [values[1]])).toBe(xml.toString().replaceAll(',Data!$B$3', ',Data!$F$8'));
});

it.each(['fullRef', 'formulaRef'])('preserves disjoint visible and %s sources without refusing a cut', name => {
    for (const pair of [
        '<q:numRef>' + f('A1') + full(name, 'B2:B4') + '</q:numRef>',
        '<q:val><q:numRef>' + f('A1') + '</q:numRef><q:extLst><q:ext>' + full(name, 'B2:B4') + '</q:ext></q:extLst></q:val>',
    ]) {
        const xml = chart(pair + f('A1'));
        expect(rewrite(xml, [a1])).toBe(chart(pair + f('D4')).toString());
        expect(rewrite(xml, values)).toBe(xml.toString());
    }
});

it('indexes exact matches and visible subsets across 1,000 full operands', () => {
    for (const exact of [true, false]) {
        const series = Array.from({ length: 1000 }, (_, i) => {
            const range = `Data!B${3 * i + 1}:B${3 * i + 3}`;
            return f(exact ? range : `Data!B${3 * i + 2}`) + full('fullRef', range);
        });
        const xml = chart('<q:numRef>' + series.join('') + '</q:numRef>');
        const moves = new RuleMoves(['Data'], [a1]);
        expect(move_chart_sources(xml, chart1, new Set([0]), moves)).toBe(xml);
        expect(moves.operations).toBeLessThan(exact ? 4_000 : 30_000);
    }
});

it('prunes equally sized overlapping full ranges after finding a containing operand', () => {
    const xml = chart('<q:numRef>' + Array.from({ length: 500 }, (_, i) =>
        f(`Data!B${501 + i}`) + full('fullRef', `Data!B${i + 1}:B${i + 1000}`)).join('') + '</q:numRef>');
    const moves = new RuleMoves(['Data'], [a1]);
    expect(move_chart_sources(xml, chart1, new Set([0]), moves)).toBe(xml);
    expect(moves.operations).toBeLessThan(15_000);
});

it('follows live compatibility frames and ignores a backup chart under a vendor extension', () => {
    const backup = '/xl/charts/vendor-backup.xml';
    const mc = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
    const xml = part(book, drawing)
        .replace(/(<xdr:cNvPr [^>]+)\/>/, '$1><a:extLst><a:ext uri="backup"><v:backup xmlns:v="urn:vendor">'
            + `<c:chart xmlns:c="${c}" xmlns:r="${rel}" r:id="backup"/></v:backup></a:ext></a:extLst></xdr:cNvPr>`)
        .replace('<xdr:graphicFrame ', `<mc:AlternateContent xmlns:mc="${mc}"><mc:Choice Requires="xdr"><xdr:graphicFrame `)
        .replace('</xdr:graphicFrame>', '</xdr:graphicFrame></mc:Choice><mc:Fallback/></mc:AlternateContent>');
    const raw = variant({
        [drawing]: xml,
        [drawingRels]: part(book, drawingRels).replace('</Relationships>',
            `<Relationship Id="backup" Type="${rel}/chart" Target="../charts/vendor-backup.xml"/></Relationships>`),
        [backup]: part(book, chart1),
    });
    const out = save(values, raw);
    expect(part(out, chart1)).toContain('$F$7:$F$9');
    expect(part(out, backup)).toBe(part(raw, backup));
    expect(part(out, drawing)).toBe(xml);
});

// XlsxWriter workbook with a defined name Actual and two tabs whose names
// make the union look like a single unquoted worksheet qualifier.
it.each([
    [0, '8', '(Actual,Forecast!$F$8)'],
    [1, '88', '(Actual,Forecast!$B$3)'],
] as const)('keeps the union comma separate from the Forecast qualifier on a cut on sheet %i', (sheetIndex, value, expected) => {
    const raw = readFileSync('src/test/fixtures/cut-chart-union-sheet.xlsx');
    const before = part(raw, chart1);
    const original = '(Actual,Forecast!$B$3)';
    expect(before).toContain(`<c:f>${original}</c:f>`);
    const out = write_xlsx_workbook_cell_edits(raw, [{
        sheetIndex,
        edits: [
            { row: 2, col: 1, value: '' },
            { row: 7, col: 5, value, movedFrom: { row: 2, col: 1, order: 1 } },
        ],
    }]);
    expect(part(out, chart1)).toBe(before.replace(original, expected));
});

it('resolves a percent-escaped chart relationship and keeps its target spelling', () => {
    const escaped = part(book, drawingRels).replace('chart1.xml', 'chart%31.xml');
    const out = save(values, variant({ [drawingRels]: escaped }));
    expect(part(out, chart1)).toContain('$F$7:$F$9');
    expect(part(out, drawingRels)).toBe(escaped);
});

// XlsxWriter cannot share drawings or emit over-limit series. Construct
// those chart parts directly, using the same XML as the other source tests.
it('does the host walk only for unqualified operands in a mixed series', () => {
    const names = ['Data', ...Array.from({ length: 63 }, (_, i) => 'Other' + i)];
    const moves = new RuleMoves(names, [a1]);
    const absolute = vi.spyOn(moves, 'absolute');
    const xml = chart('<q:ser>' + f('Data!A1').repeat(1000) + f('B2') + '</q:ser>');
    const out = move_chart_sources(xml, chart1, new Set(names.keys()), moves);
    expect(Buffer.from(out).toString()).toBe(xml.toString().replaceAll('Data!A1', 'Data!D4'));
    expect(absolute.mock.calls.length).toBeLessThanOrEqual(2 * 1000 + names.length);
});

// Compress the two dashboard repros into one chart part each. XlsxWriter
// cannot emit these counts in a single series. A cut outside the labels
// should still update the final visible source.
it.each([
    ['point formatting', '<q:dPt><q:idx val="0"/><q:spPr><q:solidFill/></q:spPr></q:dPt>'.repeat(250_001)],
    ['cell-linked labels', ('<q:dLbl><q:tx><q:strRef>' + f('Data!C1') + '</q:strRef></q:tx></q:dLbl>').repeat(100_001)],
])('streams a dashboard with many %s through a cut', (_, body) => {
    const xml = chart('<q:ser>' + body + '<q:val><q:numRef>' + f('Data!A1') + '</q:numRef></q:val></q:ser>');
    expect(rewrite(xml, [a1])).toBe(xml.toString().replace('Data!A1', 'Data!D4'));
}, 30_000);

it.each(['(A2:B2,Data!B2:C2)', '(Data!A2:B2,B2:C2)'])(
    'resolves tied enclosing ranges in spatial order across local and qualified operands in %s', union => {
        const xml = chart('<q:numRef>' + f('Data!$B$2') + full('fullRef', union) + '</q:numRef>');
        expect(rewrite(xml, [cut(1, 0, 4, 4), cut(1, 1, 4, 5)]))
            .toBe(xml.toString().replace('$B$2', '$F$5').replace('A2:B2', 'E5:F5'));
    },
);
