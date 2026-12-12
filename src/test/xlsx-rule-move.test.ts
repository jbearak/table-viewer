import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse_rule_sqref, rule_sqref_text, wrap_translate_formula } from '../formula-rule-split';
import { type XlsxFormulaCellMove, retarget_moved_a1_formula } from '../xlsx-formula';
import { RuleMoves } from '../xlsx-rule-move';
import { move_worksheet_rules } from '../xlsx-rule-write';
import { write_xlsx_workbook_cell_edits } from '../xlsx-package';
import { ZipPackage } from '../zip-package';
import { insert_rows, source_column_layout, source_row_layout } from '../worksheet-layout';

// XlsxWriter. Data has competing rules at A1:A3 and D4:D6, a 2010 data
// bar and two consecutive priorities at J1:J3. Other contains only rules.
const book = new Uint8Array(readFileSync('src/test/fixtures/cut-rules.xlsx'));
const part = (raw: Uint8Array, path = 'worksheets/sheet1.xml') =>
    Buffer.from(ZipPackage.open(raw).read('/xl/' + path)!).toString();
const cut = (sourceRow: number, sourceColumn: number, destinationRow: number, destinationColumn: number,
    order = 1, sheetIndex = 0): XlsxFormulaCellMove =>
    ({ sourceRow, sourceColumn, destinationRow, destinationColumn, order, sheetIndex });
const a1 = cut(0, 0, 3, 3);
const b2 = cut(1, 1, 7, 5);
const back = cut(7, 5, 1, 1, 2);
const column = [a1, cut(1, 0, 4, 3), cut(2, 0, 5, 3)];
const sheet = (body: string) => Buffer.from('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    + ' xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"'
    + ' xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><sheetData/>' + body + '</worksheet>');
const rewrite = (xml: Uint8Array, moves: XlsxFormulaCellMove[], index = 0) =>
    Buffer.from(move_worksheet_rules(xml, index, () => new RuleMoves(['Data', 'Other'], moves))).toString();
const save = (moves: XlsxFormulaCellMove[]) => write_xlsx_workbook_cell_edits(book, [{
    sheetIndex: 0,
    edits: moves.flatMap(({ sourceRow, sourceColumn, destinationRow, destinationColumn, order }) => [
        { row: sourceRow, col: sourceColumn, value: '' },
        { row: destinationRow, col: destinationColumn, value: sourceColumn === 0 ? String(sourceRow + 1) : '',
            movedFrom: { row: sourceRow, col: sourceColumn, order } },
    ]),
}]);

function groups(range: string, text: string, moves: XlsxFormulaCellMove[], worksheet = 0) {
    const cells = parse_rule_sqref(range)!;
    const result = new RuleMoves(['Data', 'Other'], moves).move({ worksheet, cells, formulas: [text] });
    return (result ?? [{ cells, formulas: [text] }]).map(g => [rule_sqref_text(g.cells), g.formulas[0]]);
}

describe('cutting cells with validation and conditional formatting', () => {
    it('replaces the destination, moves both data bars and updates a sheet with no other edits', () => {
        const output = save(column);
        const data = part(output), other = part(output, 'worksheets/sheet2.xml');
        expect(data).not.toContain('sqref="A1:A3"');
        expect(data).not.toContain('E4&lt;0');
        expect(data).toContain('prompt="pick" sqref="D4:D6"><formula1>E4&gt;0');
        expect(data).toContain('<dataValidations count="3">');
        expect(data).toContain('sqref="D4:D6"><cfRule type="expression" priority="1" stopIfTrue="1"><formula>E4&gt;0');
        expect(data).toContain('<xm:sqref>D4:D6</xm:sqref>');
        expect(data).toContain('<cfvo type="formula" val="$D$4"/><cfvo type="formula" val="$D$6"/>');
        expect(data).toContain('<formula1>$D$4:$D$6</formula1>');
        expect(other).toContain('<formula1>Data!$D$4:$D$6</formula1>');
        expect(other).toContain('<formula1>Data!$D$4</formula1><formula2>Data!$D$6</formula2>');
        expect(other).toContain('<formula>Data!$D$4&gt;0</formula>');
        expect(other).toContain('<formula1>Choices</formula1>');
        expect(part(output, 'workbook.xml')).toContain('name="Choices">Data!$D$4:$D$6');
        expect(part(output, 'styles.xml')).toEqual(part(book, 'styles.xml'));
    });

    it('keeps partial list sources and the destination remainder, rebasing at the new top left', () => {
        const output = save([a1]);
        expect(part(output)).toContain('sqref="D5:D6"><formula1>E5&lt;0');
        expect(part(output)).toContain('sqref="A2:A3 D4"><formula1>B2&gt;0');
        expect(part(output, 'worksheets/sheet2.xml')).toContain('Data!$A$1:$A$3');
        expect(part(output, 'worksheets/sheet2.xml')).toContain('Data!$D$4</formula1><formula2>Data!$A$3');
    });

    it('keeps a single aggregate population when its expression sibling splits', () => {
        const xml = part(save([b2]));
        expect(xml.match(/<cfRule type="dataBar"/g)).toHaveLength(2);
        expect(xml).toContain('sqref="A1:A3"><cfRule type="dataBar"');
        expect(xml).toContain('<xm:sqref>A1:A3</xm:sqref>');
        expect(xml).toContain('sqref="A2"><formula1>F8&gt;0');
    });

    it('splits a stationary rule where Excel leaves $B1 unchanged, ahead of the next overlapping priority', () => {
        const xml = part(save([b2]));
        const ranks = [...xml.matchAll(/<cfRule type="expression" priority="(\d+)"( stopIfTrue="1")?><formula>(.*?)<\/formula>/g)];
        const neighbor = Number(ranks.find(m => m[3] === '1')![1]);
        const split = ranks.filter(m => m[3].startsWith('$B') || m[3].startsWith('$F'));
        expect(split).toHaveLength(2);
        expect(split.every(m => Number(m[1]) < neighbor && m[2])).toBe(true);
        expect(xml).toContain('$F8&gt;0');
        expect(xml).toContain('$B1&gt;0');
        const all = [...xml.matchAll(/ priority="(\d+)"/g)].map(m => m[1]);
        expect(new Set(all).size).toBe(all.length);
    });

    it('uses a bounding corner that need not itself be covered', () => {
        expect(groups('A1:A3', 'B1>0', [cut(0, 0, 0, 3)])).toEqual([['A2:A3 D1', 'B1>0']]);
        expect(groups('A4:A10 H1:H3', 'B1', [cut(0, 7, 1, 7)])).toEqual([['A4:A10 H2:H3', 'B2']]);
    });

    it('moves a target only once when both ends move, including mixed axes', () => {
        expect(groups('A1:A3', 'B1+$B1+B$1+$B$1', [...column, ...[0, 1, 2].map(r => cut(r, 1, r + 3, 4))]))
            .toEqual([['D4:D6', 'E4+$E4+E$4+$E$4']]);
        expect(groups('A1:A3', 'B1+$B1+B$1+$B$1', column)).toEqual([['D4:D6', 'E4+$B4+E$1+$B$1']]);
    });

    it('replays overlaps, swaps and chains one gesture at a time', () => {
        expect(groups('A1:A3', 'A1', [0, 1, 2].map(r => cut(r, 0, r + 1, 0)))).toEqual([['A2:A4', 'A2']]);
        expect(groups('A1', 'B1', [cut(0, 0, 0, 1), cut(0, 1, 0, 0)])).toEqual([['B1', 'A1']]);
        expect(groups('A1', 'A1+$A$1', [cut(3, 3, 5, 7, 2), a1])).toEqual([['H6', 'H6+$H$6']]);
        expect(groups('D4', '1', [a1, cut(3, 3, 0, 0, 2)])).toEqual([]);
    });

    it('uses previous gestures on the edit even when the intermediate destination was overwritten', () => {
        const output = write_xlsx_workbook_cell_edits(book, [{ sheetIndex: 0, edits: [
            { row: 0, col: 0, value: '' },
            { row: 3, col: 3, value: '', valueEditOrder: 2, movedFrom: { row: 8, col: 8, order: 3,
                previous: [{ sourceRow: 0, sourceCol: 0, destinationRow: 3, destinationCol: 3, order: 1 }] } },
            { row: 5, col: 7, value: '1', movedFrom: { row: 3, col: 3, order: 2, content: { row: 0, col: 0 } } },
        ] }]);
        expect(part(output, 'worksheets/sheet2.xml')).toContain('Data!$H$6</formula1>');
        expect(part(output)).toContain('sqref="A2:A3 H6"');
    });

    it('recognizes rectangular subsets of sparse gestures, never the holes', () => {
        const sparse = [a1, cut(1, 0, 4, 3), cut(0, 2, 3, 5)];
        expect(groups('J1', 'SUM(Data!$A$1 : Data!$A$2,Data!$A$1:$C$1)', sparse, 1))
            .toEqual([['J1', 'SUM(Data!$D$4 : Data!$D$5,Data!$A$1:$C$1)']]);
        expect(groups('J1', 'SUM(Data!A1:A2,Data!A1:C1)', sparse, 1))
            .toEqual([['J1', 'SUM(Data!D4:D5,Data!A1:C1)']]);
        expect(groups('J1', 'SUM(Data!$A$1:$A$2)', [a1, cut(1, 0, 4, 3, 2)], 1))
            .toEqual([['J1', 'SUM(Data!$A$1:$A$2)']]);
    });

    it('leaves external, literal and structured text intact and wraps relative axes at the sheet edge', () => {
        expect(groups('B2', 'A1+[1]Data!A1+Table1[A1]+"A1"', [cut(1, 1, 0, 0)]))
            .toEqual([['A1', 'XFD1048576+[1]Data!A1+Table1[A1]+"A1"']]);
    });

    it('removes rule-free paste destinations and the last validation and x14 containers', () => {
        const out = part(save([0, 1, 2].map(r => cut(r, 10, r, 0))));
        expect(out).not.toContain('x14:');
        expect(out).not.toContain('<extLst>');
        const xml = sheet('<dataValidations count="1"><dataValidation sqref="D4"/></dataValidations>');
        expect(rewrite(xml, [a1])).toBe(sheet('').toString());
    });

    it('uses post-insertion coordinates for both coverage and formula slots', () => {
        const raw = new Uint8Array(readFileSync('src/test/fixtures/cut-rules-empty.xlsx'));
        const inserted = insert_rows(source_row_layout(1, 9), { kind: 'source', sourceRow: 1 } as never, 'before', ['p1' as never]);
        if (!inserted.ok) throw new Error('layout');
        const output = write_xlsx_workbook_cell_edits(raw, [{ sheetIndex: 0, edits: [
            { row: 3, col: 1, value: '' }, { row: 7, col: 1, value: 'v32', movedFrom: { row: 3, col: 1 } },
        ] }], { structure: {
            anchors: [{ name: 'Sheet1', target: { sheetIndex: 0, sheetName: 'Sheet1' } as never,
                bodyStart: 1, sourceRowCount: 10, sourceColumnCount: 5,
                changes: { appendedRows: [], tailRemovals: [], rowLayout: inserted.layout } as never }],
            worksheets: [{ sheetIndex: 0, layout: { bodyStart: 1, rowLayout: inserted.layout, columnLayout: source_column_layout(5) },
                appendedRowFormats: [], insertedRowFormats: new Map([['p1' as never, { cellStyleIndexes: Array(5).fill(null) }]]),
                insertedColumnFormats: new Map() }],
        } });
        const xml = part(output);
        const ranges = [...xml.matchAll(/<(?:conditionalFormatting|dataValidation) sqref="([^"]+)"/g)].map(m => m[1].split(' ').sort());
        expect(ranges).toEqual([['B5:D6', 'B8', 'C4:D4'], ['B5:D6', 'B8', 'C4:D4']]);
        expect(xml).toContain('<formula>B4="red"</formula>');
    });
});

// XML-level cases include extension records and malformed variants for which
// the fixture writers provide no API. The package tests above use real files.
const id = '{D0638244-0585-43D6-A316-104C85FFC65B}';
const extended = (body: string) => '<extLst><ext uri="test">' + body + '</ext></extLst>';
const x14 = sheet(extended('<x14:conditionalFormattings><x14:conditionalFormatting>'
    + `<x14:cfRule type="expression" priority="1" id="${id}"><xm:f>$B1&gt;0</xm:f></x14:cfRule>`
    + '<xm:sqref>A1:A3</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings>'
    + '<x14:dataValidations count="1"><x14:dataValidation type="list">'
    + '<x14:formula1><xm:f>Data!$B1</xm:f></x14:formula1><xm:sqref>A1:A3</xm:sqref>'
    + '</x14:dataValidation></x14:dataValidations>'));
const cf = (range: string, formula: string, priority: number, pivot = false) =>
    `<conditionalFormatting sqref="${range}"${pivot ? ' pivot="1"' : ''}>`
    + `<cfRule type="expression" priority="${priority}"><formula>${formula}</formula></cfRule></conditionalFormatting>`;
const dv = (range: string, formula: string) =>
    `<dataValidation type="custom" sqref="${range}"><formula1>${formula}</formula1></dataValidation>`;

describe('worksheet rule XML', () => {
    it('assigns distinct x14 IDs on a split and rejoins with no extra IDs on a return trip', () => {
        const split = rewrite(x14, [b2]);
        const ids = [...split.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
        expect(ids).toHaveLength(2);
        expect(ids).toContain(id);
        expect(new Set(ids).size).toBe(2);
        expect(split).toContain('<xm:f>$F8&gt;0</xm:f>');
        expect(split).toContain('<x14:dataValidations count="2">');
        expect(split).toContain('<xm:f>Data!$F8</xm:f>');
        expect(rewrite(x14, [b2, back])).toBe(x14.toString());
        expect(rewrite(x14, [cut(9, 8, 11, 8)])).toBe(x14.toString());
    });

    it('leaves an x12ac:list with an embedded comma and its fallback byte-identical', () => {
        const literal = '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
            + '<mc:Choice xmlns:x12ac="http://schemas.microsoft.com/office/spreadsheetml/2011/1/ac" Requires="x12ac">'
            + '<x12ac:list>Smith, Jane_x0000_A1</x12ac:list></mc:Choice>'
            + '<mc:Fallback><formula1>"Smith, Jane,A1"</formula1></mc:Fallback></mc:AlternateContent>';
        const xml = sheet('<dataValidations count="1"><dataValidation type="list" sqref="A1">'
            + literal + '</dataValidation></dataValidations>');
        expect(rewrite(xml, [a1])).toBe(xml.toString().replace('sqref="A1"', 'sqref="D4"'));
    });

    it('reads escaped text, repeated qualifiers and CDATA but ignores foreign or commented records', () => {
        const foreign = '<conditionalFormatting xmlns="urn:other" sqref="A1"><cfRule/></conditionalFormatting>';
        const comment = '<!-- <dataValidations><dataValidation sqref="A1"/></dataValidations> -->';
        const xml = sheet(foreign + comment + '<dataValidations count="1">'
            + dv('J1', "SUM('Data'!$A$1 <!--hi-->: <![CDATA['Data'!$A$3]]>)&gt;0") + '</dataValidations>');
        const out = rewrite(xml, column);
        expect(out).toContain(foreign + comment);
        expect(out).toContain("SUM('Data'!$D$4 : 'Data'!$D$6)&gt;0");
        expect(rewrite(xml, [a1])).toBe(xml.toString());
    });

    it('keeps spill syntax when the dropdown anchor moves and ignores a disjoint cut', () => {
        const xml = sheet('<dataValidations count="1">' + dv('D9', 'Data!$A$1#') + '</dataValidations>');
        expect(rewrite(xml, [a1])).toContain('<formula1>Data!$D$4#</formula1>');
        expect(rewrite(xml, [b2])).toBe(xml.toString());
    });

    it('keeps unrelated nested markup, but refuses to splice through it', () => {
        const xml = sheet('<dataValidations count="1">' + dv('J1', '$A<x/>$1') + '</dataValidations>');
        expect(rewrite(xml, [b2])).toBe(xml.toString());
        expect(() => rewrite(xml, [a1])).toThrow(/formula markup/);
    });

    it('checks the final formula length and leaves unrelated long formulas as written', () => {
        const long = 'A1&"' + 'a'.repeat(8187) + '"';
        expect(() => groups('J1', long, [cut(0, 0, 999, 99)])).toThrow(/length limit/);
        expect(groups('J1', long, [b2])).toEqual([['J1', long]]);
    });

    it('keeps a pinned pivot priority and refuses deleting, moving or splitting its linked rule', () => {
        const pivot = sheet(cf('A1:A3', '$B1', 1, true));
        for (const moves of [[b2], [a1], column, [0, 1, 2].map(r => cut(r, 4, r, 0))]) {
            expect(() => rewrite(pivot, moves)).toThrow(/PivotTable-linked/);
        }
        expect(rewrite(pivot, [cut(9, 0, 9, 1)])).toBe(pivot.toString());
        const free = sheet(cf('J1:J3', '$B1', 1) + cf('P1', '1', 2, true));
        expect(rewrite(free, [b2])).toContain(cf('P1', '1', 2, true));
        const pinned = sheet(cf('J1:J3', '$B1', 1) + cf('J1:J3', '1', 2, true));
        expect(() => rewrite(pinned, [b2])).toThrow(/PivotTable-linked priority/);
    });

    it('refuses a split of an aggregate threshold, and moves a whole fixed one', () => {
        const xml = sheet(extended('<x14:conditionalFormattings><x14:conditionalFormatting>'
            + `<x14:cfRule type="dataBar" priority="1" id="${id}"><x14:dataBar>`
            + '<x14:cfvo type="formula"><xm:f>$B1</xm:f></x14:cfvo></x14:dataBar></x14:cfRule>'
            + '<xm:sqref>A1:A3</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings>'));
        expect(() => rewrite(xml, [b2])).toThrow(/populations/);
        expect(rewrite(Buffer.from(xml.toString().replace('$B1', '$B$2')), [b2])).toContain('<xm:f>$F$8</xm:f>');
    });

    it('refuses mismatched data bar companions only when affected', () => {
        const raw = Buffer.from(part(book).replace(/<x14:id>.*?<\/x14:id>/, `<x14:id>${id}</x14:id>`));
        expect(() => rewrite(raw, [a1])).toThrow(/extension records/);
        expect(rewrite(raw, [cut(8, 9, 9, 9)])).toBe(raw.toString());
    });

    it('refuses ambiguous priorities only for a required split and ignores overwritten operands', () => {
        const xml = sheet(cf('J1:J3', '$B1', 1) + cf('A1', '1', 1));
        expect(() => rewrite(xml, [b2])).toThrow(/priorities/);
        expect(rewrite(xml, [a1])).toContain('sqref="D4"');
        expect(() => rewrite(sheet(cf('?', '1', 1)), [a1])).toThrow(/unreadable range/);
        expect(() => rewrite(sheet(cf('C1', 'Data!A1:Other!B2', 1)), [a1])).toThrow(/formula reference/);
        expect(rewrite(sheet(cf('D4', 'Data!A1:Other!B2', 1)), [a1])).toBe(sheet('').toString());
    });

    it('allows 65 distinct singleton splits plus the remainder, adjusting DV count only', () => {
        const moves = Array.from({ length: 65 }, (_, i) => cut(i, 1, 100 + i * 2, 5));
        const xml = sheet(cf('X1', '1', 1) + '<dataValidations count="1">' + dv('A1:A66', '$B1') + '</dataValidations>');
        const out = rewrite(xml, moves);
        expect(out).toContain('<dataValidations count="66">');
        expect(out.match(/<dataValidation /g)).toHaveLength(66);
        expect(out).toContain(cf('X1', '1', 1));
        expect(out).toContain('sqref="A66"><formula1>$B66');
    });

    it.each([false, true])('skips 1,000 unsuccessful cycles for 2,000 dropdowns, later full move = %s', full => {
        const moves = Array.from({ length: 1000 }, (_, i) => [
            cut(0, 0, 0, 6, 2 * i), cut(0, 6, 0, 0, 2 * i + 1),
        ]).flat();
        if (full) for (let i = 0; i < 2001; i++) moves.push(cut(i, 0, i, 6, 2000));
        const index = new RuleMoves(['Data', 'Other'], moves);
        const xml = sheet('<dataValidations count="2000">' + Array.from({ length: 2000 }, (_, i) =>
            `<dataValidation type="list" sqref="B${i + 1}"><formula1>Data!$A$1:$A$${i + 2}</formula1></dataValidation>`
        ).join('') + '</dataValidations>');
        const out = move_worksheet_rules(xml, 0, () => index);
        expect(index.candidates).toBe(full ? 2000 : 0);
        expect(index.operations).toBeLessThan(75_000);
        if (full) expect(Buffer.from(out).toString().match(/Data!\$G\$1:\$G\$/g)).toHaveLength(2000);
        else expect(out).toBe(xml);
    });
});

it('matches a per-cell replay of small rectangular cuts, including wrap, swaps of ownership and overwrites', () => {
    let seed = 847;
    const draw = (n: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 16) % n;
    };
    const key = (row: number, col: number) => row * 10 + col;
    const translate = (text: string, row: number, col: number) => wrap_translate_formula('=' + text, row, col).slice(1);
    const operands = ['A1', '$B1', 'C$2', '$B$3', 'B1:C2', 'C$3:$B2', 'C3:B1'];
    for (let trial = 0; trial < 100; trial++) {
        const moves: XlsxFormulaCellMove[] = [];
        const expected = new Map<number, string[]>();
        for (let row = 1; row <= 4; row++) {
            for (let col = 1; col <= 4; col++) {
                expected.set(key(row, col), operands.map(text => translate(text, row - 1, col - 1)));
            }
        }
        for (let order = 0; order < 4; order++) {
            const height = draw(3) + 1, width = draw(3) + 1;
            const sr = draw(5), sc = draw(5), dr = draw(5), dc = draw(5);
            if (sr === dr && sc === dc) continue;
            const gesture: XlsxFormulaCellMove[] = [];
            const destinations = new Set<number>();
            const sources = new Map<number, number>();
            for (let r = 0; r < height; r++) {
                for (let c = 0; c < width; c++) {
                    gesture.push(cut(sr + r, sc + c, dr + r, dc + c, order));
                    destinations.add(key(dr + r, dc + c));
                    sources.set(key(sr + r, sc + c), key(dr + r, dc + c));
                }
            }
            moves.push(...gesture);
            const before = [...expected];
            expected.clear();
            for (const [address, texts] of before) {
                if (!sources.has(address) && destinations.has(address)) continue;
                const target = sources.get(address);
                expected.set(target ?? address, texts.map(text => {
                    const moved = retarget_moved_a1_formula(text, 0, ['Data'], gesture);
                    return moved !== text || target === undefined ? moved : translate(text, dr - sr, dc - sc);
                }));
            }
        }
        const rule = { worksheet: 0, cells: parse_rule_sqref('B2:E5')!, formulas: operands };
        const output = new RuleMoves(['Data'], moves).move(rule) ?? [rule];
        const actual = new Map<number, string[]>();
        for (const { cells, formulas } of output) {
            const top = Math.min(...cells.map(c => c.firstRow)), left = Math.min(...cells.map(c => c.firstColumn));
            for (const b of cells) {
                for (let r = b.firstRow; r <= b.lastRow; r++) {
                    for (let c = b.firstColumn; c <= b.lastColumn; c++) {
                        expect(actual.has(key(r, c))).toBe(false);
                        actual.set(key(r, c), formulas.map(text => translate(text, r - top, c - left)));
                    }
                }
            }
        }
        expect(actual, 'trial ' + trial).toEqual(expected);
    }
});

describe('rule coverage and operand bounds', () => {
    it('moves whole-row operands in CF and DV only when the full row travels', () => {
        const moves = Array.from({ length: 16_384 }, (_, col) => cut(0, col, 1, col));
        const formula = 'SUM($1:$1)+SUM(1:1)&gt;0';
        const xml = sheet(cf('J5', formula, 1) + '<dataValidations count="1">' + dv('J5', formula) + '</dataValidations>');
        expect(rewrite(xml, moves)).toBe(xml.toString().replaceAll(formula, 'SUM($2:$2)+SUM(2:2)&gt;0'));
        expect(rewrite(xml, moves.slice(1))).toBe(xml.toString());
    });

    it('moves whole-column operands only when the last row travels too', () => {
        const moves = Array.from({ length: 1_048_576 }, (_, row) => cut(row, 0, row, 1));
        const formula = 'SUM($A:$A)+SUM(A:A)';
        expect(groups('J5', formula, moves)).toEqual([['J5', 'SUM($B:$B)+SUM(B:B)']]);
        moves.pop();
        expect(groups('J5', formula, moves)).toEqual([['J5', formula]]);
    });

    it('accepts whole-axis coverage, retaining the original spelling on unrelated cuts', () => {
        const xml = sheet(cf('A:A', '1', 1) + '<dataValidations count="1">' + dv('1:3', '1') + '</dataValidations>');
        expect(rewrite(xml, [cut(5, 4, 6, 4)])).toBe(xml.toString());
        const out = rewrite(xml, [a1]);
        expect(out).toContain('sqref="A2:A1048576 D4"');
        expect(out).toContain('sqref="A2:XFD3 B1:XFD1 D4"');
    });

    it('preserves a disjoint absolute 3D operand but refuses a cut that would change it', () => {
        const xml = sheet(cf('J5', 'SUM(Data:Other!$Z$100)&gt;0', 1));
        expect(rewrite(xml, [a1])).toBe(xml.toString());
        expect(() => rewrite(xml, [cut(99, 25, 100, 25)])).toThrow(/formula reference/);
    });

    it('rejects unrelated gestures before visiting 20,000 scattered cells', () => {
        const cells = parse_rule_sqref(Array.from({ length: 20_000 }, (_, i) => 'A' + (2 * i + 1)).join(' '))!;
        const index = new RuleMoves(['Data'], Array.from({ length: 50 }, (_, i) => cut(i, 25, i, 26, i)));
        expect(index.move({ worksheet: 0, cells, formulas: ['$B1>0'] })).toBeUndefined();
        expect(index.operations).toBeLessThan(1000);
        expect(index.peakPieces).toBe(0);
    });

    it('skips owners and fixed sources between the two ends of 1,000 round trips', () => {
        const index = new RuleMoves(['Data'], Array.from({ length: 1000 }, (_, i) => [
            cut(0, 0, 2999, 0, 2 * i), cut(2999, 0, 0, 0, 2 * i + 1),
        ]).flat());
        const xml = sheet('<dataValidations count="4000">' + Array.from({ length: 2000 }, (_, i) =>
            `<dataValidation type="list" sqref="A${i + 2}"><formula1>"a,b"</formula1></dataValidation>`
            + `<dataValidation type="list" sqref="B${i + 2}"><formula1>$A$${i + 2}</formula1></dataValidation>`
        ).join('') + '</dataValidations>');
        expect(move_worksheet_rules(xml, 0, () => index)).toBe(xml);
        expect(index.candidates).toBe(0);
        expect(index.operations).toBeLessThan(20_000);
    });
});

describe('conditional formatting copies and compatibility branches', () => {
    it('follows formulas in nonautomatic classic and x14 thresholds, retaining numbers', () => {
        const thresholds = [['num', '$B$2'], ['percentile', '$B$3'], ['percent', '5.0E+1']];
        const xml = sheet('<conditionalFormatting sqref="J1:J5"><cfRule type="colorScale" priority="1"><colorScale>'
            + thresholds.map(([type, val]) => `<cfvo type="${type}" val="${val}"/>`).join('')
            + '</colorScale></cfRule></conditionalFormatting>'
            + extended('<x14:conditionalFormattings><x14:conditionalFormatting>'
                + `<x14:cfRule type="colorScale" priority="2" id="${id}"><x14:colorScale>`
                + thresholds.map(([type, val]) => `<x14:cfvo type="${type}"><xm:f>${val}</xm:f></x14:cfvo>`).join('')
                + '</x14:colorScale></x14:cfRule><xm:sqref>K1:K5</xm:sqref>'
                + '</x14:conditionalFormatting></x14:conditionalFormattings>'));
        expect(rewrite(xml, [b2, cut(2, 1, 8, 5)])).toBe(xml.toString().replaceAll('$B$2', '$F$8').replaceAll('$B$3', '$F$9'));
    });

    const alternate = (choice: string, fallback: string) =>
        '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"'
        + ' xmlns:x12ac="http://schemas.microsoft.com/office/spreadsheetml/2011/1/ac">'
        + `<mc:Choice Requires="x12ac">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent>`;

    it('moves both validation alternatives when one contains its own literal-list choice', () => {
        const literal = '<formula1>"red,blue"</formula1>';
        const list = (body: string) => '<dataValidations count="1"><dataValidation type="list" sqref="A1">'
            + body + '</dataValidation></dataValidations>';
        const xml = sheet(alternate(list(alternate('<x12ac:list>red_x0000_blue</x12ac:list>', literal)), list(literal)));
        expect(rewrite(xml, [a1])).toBe(xml.toString().replaceAll('sqref="A1"', 'sqref="D4"'));
    });

    it('lets mutually exclusive branches share priorities while preserving common rule order', () => {
        const rule = cf('A1:A3', '$B1', 1);
        const out = rewrite(sheet(alternate(rule, rule) + cf('A1:A3', '1', 2)), [b2]);
        expect(out.match(/sqref="A2"/g)).toHaveLength(2);
        expect(out.match(/priority="1"/g)).toHaveLength(2);
        expect(out.match(/priority="2"/g)).toHaveLength(2);
        expect(out).toContain(cf('A1:A3', '1', 3));
        expect(() => rewrite(sheet(alternate(rule, rule) + cf('C1', '1', 1)), [b2])).toThrow(/priorities/);
    });

    it('defers only the split copy that can pass a pinned pivot priority', () => {
        const pivot = cf('A1', '1', 2, true);
        const out = rewrite(sheet(cf('A1:A3', '$B1', 1) + pivot), [b2]);
        expect(out).toContain(cf('A1 A3', '$B1', 1));
        expect(out).toContain(pivot);
        expect(out).toContain(cf('A2', '$F8', 3));
    });

    it('ignores a shared ID on independently ranked x14 rules', () => {
        const record = (range: string, priority: number) => '<x14:conditionalFormatting>'
            + `<x14:cfRule type="expression" priority="${priority}" id="${id}"><xm:f>1</xm:f></x14:cfRule>`
            + `<xm:sqref>${range}</xm:sqref></x14:conditionalFormatting>`;
        const xml = sheet(extended('<x14:conditionalFormattings>' + record('A1', 1) + record('J1', 2)
            + '</x14:conditionalFormattings>'));
        expect(rewrite(xml, [a1])).toBe(xml.toString().replace('>A1<', '>D4<'));
    });

    it('counts the retained siblings of each split copy toward worksheet growth', () => {
        // XlsxWriter, one short expression alongside 610 large unchanged rules.
        const raw = readFileSync('src/test/fixtures/cut-rules-growth.xlsx');
        const output = write_xlsx_workbook_cell_edits(raw, [{ sheetIndex: 0, edits: Array.from({ length: 65 }, (_, row) => [
            { row, col: 1, value: '' },
            { row: 100 + row * 2, col: 5, value: String(row + 1), movedFrom: { row, col: 1, order: 1 } },
        ]).flat() }]);
        const out = part(output);
        expect(out.match(/<cfRule /g)).toHaveLength(610 + 66);
        expect(out.length - part(raw).length).toBeLessThan(100_000);
    });
});

describe('validation alternatives within one container', () => {
    const alternate = (choice: string, fallback: string) =>
        '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
        + `<mc:Choice Requires="x14">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent>`;

    it('counts a direct sibling and one active branch, and moves either representation', () => {
        const branch = dv('B1', '1');
        const xml = sheet('<dataValidations count="2">' + dv('A1', '1') + alternate(branch, branch) + '</dataValidations>');
        expect(rewrite(xml, [a1])).toBe(xml.toString().replace('sqref="A1"', 'sqref="D4"'));
        expect(rewrite(xml, [cut(0, 1, 1, 1)])).toBe(xml.toString().replaceAll('sqref="B1"', 'sqref="B2"'));
        expect(rewrite(xml, [cut(0, 2, 0, 1)])).toBe(sheet('<dataValidations count="1">' + dv('A1', '1')
            + '</dataValidations>').toString());
        expect(rewrite(xml, [cut(0, 2, 0, 1), cut(0, 3, 0, 0)])).toBe(sheet('').toString());
    });

    it('updates equal branch counts and omits an optional count that would disagree between branches', () => {
        const input = dv('A1:A3', '$B1');
        const xml = (fallback: string) => sheet('<dataValidations count="1" disablePrompts="1">'
            + alternate(input, fallback) + '</dataValidations>');
        const both = rewrite(xml(input), [b2]);
        expect(both).toContain('<dataValidations count="2" disablePrompts="1">');
        expect(both.match(/sqref="A2"/g)).toHaveLength(2);
        const one = rewrite(xml(dv('A1:A3', '1')), [b2]);
        expect(one).toContain('<dataValidations disablePrompts="1">');
        expect(one.match(/sqref="A2"/g)).toHaveLength(1);
    });
});

describe('conditional format precedence around pinned ranks', () => {
    it('moves an overlapping ordinary rule after a split copy that can pass a pivot', () => {
        const pivot = cf('A1', '1', 2, true);
        const xml = sheet(cf('A1:A3', '$B1', 1) + pivot + cf('A2', '1', 3));
        const out = rewrite(xml, [b2]);
        expect(out).toContain(cf('A1 A3', '$B1', 1));
        expect(out).toContain(pivot);
        expect(out).toContain(cf('A2', '$F8', 3));
        expect(out).toContain(cf('A2', '1', 4));
    });

    it('uses earlier ranks when the pivot already occupies the highest rank', () => {
        const max = 2_147_483_647;
        const pivot = cf('J1', '1', max, true);
        const out = rewrite(sheet(cf('A1:A3', '$B1', max - 1) + pivot), [b2]);
        expect(out).toContain(pivot);
        expect(out).toContain(`priority="${max - 2}"`);
        expect(out).toContain(`priority="${max - 1}"`);
    });
});

describe('work charged for fragmented worksheet rules', () => {
    function run(xml: Buffer, moves: XlsxFormulaCellMove[], budget: number) {
        const index = new RuleMoves(['Data'], moves);
        const output = move_worksheet_rules(xml, 0, () => index);
        expect(index.operations).toBeLessThan(budget);
        return Buffer.from(output).toString();
    }

    it('allows 16,000 cuts with one validation and one format per row but still bounds excessive work', () => {
        const moves = Array.from({ length: 16_000 }, (_, i) => cut(i * 5 + 1, 1, i * 5 + 1, 5, i));
        const xml = sheet(moves.map(({ sourceRow: r }, i) => cf(`A${r}:A${r + 2}`, '$B' + r, i + 1)).join('')
            + '<dataValidations count="16000">' + moves.map(({ sourceRow: r }) =>
                dv(`K${r}:K${r + 2}`, '$B' + r)).join('') + '</dataValidations>');
        const out = run(xml, moves, 6_000_000);
        expect(out.match(/<cfRule /g)).toHaveLength(32_000);
        expect(out).toContain('<dataValidations count="32000">');
        const index = new RuleMoves(['Data'], [b2]);
        index.charge(20_000_000);
        expect(() => index.charge()).toThrow(/too much work/);
    });

    it('skips column C between alternating sparse sources in B and D', () => {
        const moves = Array.from({ length: 1200 }, (_, i) => cut(i, i % 2 ? 1 : 3, i, i % 2 ? 5 : 7));
        const xml = sheet('<dataValidations count="1200">' + moves.map((_, i) =>
            dv(`K${i + 1}:K${i + 1200}`, i % 2 ? 'C1' : '$C1')).join('') + '</dataValidations>');
        expect(run(xml, moves, 10_000)).toBe(xml.toString());
    });

    it('skips 500 round trips touching only the first corner of 1,200 relative ranges', () => {
        const moves = Array.from({ length: 1000 }, (_, i) => cut(0, i % 2 ? 25 : 1, 0, i % 2 ? 1 : 25, i));
        const xml = sheet('<dataValidations count="1200">' + Array.from({ length: 1200 }, (_, i) =>
            dv('K' + (i + 1), `COUNTIF(B1:B1200,K${i + 1})&gt;0`)).join('') + '</dataValidations>');
        expect(run(xml, moves, 10_000)).toBe(xml.toString());
        // A range can still fit across two rectangles in the same L-shaped cut.
        expect(groups('K1', 'SUM(B1:B2)', [cut(0, 1, 0, 5), cut(0, 2, 0, 6), cut(1, 1, 1, 5)]))
            .toEqual([['K1', 'SUM(F1:F2)']]);
    });

    it('reserves an unrelated pivot rank without comparing 1,100 overlapping formats to each other', () => {
        const pivot = cf('J1', '1', 2, true);
        const xml = sheet(cf('A1:A3', '$B1', 1) + pivot + Array.from({ length: 1100 }, (_, i) =>
            cf('A1:A3', '$C1+' + i, i + 3)).join(''));
        const out = run(xml, [b2], 20_000);
        expect(out).toContain(pivot);
        expect(out).toContain(cf('A2', '$F8', 3));
        expect(out).toContain(cf('A1:A3', '$C1+0', 4));
        expect(out.match(/<cfRule /g)).toHaveLength(1103);
    });

    it('skips 1,200 dropdowns interleaved with 1,200 distinct cuts', () => {
        const xml = sheet('<dataValidations count="1200">' + Array.from({ length: 1200 }, (_, i) =>
            `<dataValidation type="list" sqref="A${2 * i + 2}"><formula1>"yes,no"</formula1></dataValidation>`
        ).join('') + '</dataValidations>');
        const moves = Array.from({ length: 1200 }, (_, i) => cut(i * 2, 0, i * 2, 2, i));
        expect(run(xml, moves, 50_000)).toBe(xml.toString());
    });

    it('skips 1,200 relative inputs disjoint from 500 round trips', () => {
        const xml = sheet('<dataValidations count="1200">' + Array.from({ length: 1200 }, (_, i) =>
            dv('K' + (i + 2), 'J' + (i + 2))).join('') + '</dataValidations>');
        const moves = Array.from({ length: 500 }, (_, i) => [
            cut(0, 0, 2999, 0, 2 * i), cut(2999, 0, 0, 0, 2 * i + 1),
        ]).flat();
        expect(run(xml, moves, 10_000)).toBe(xml.toString());
    });

    it.each(['sparse', 'contiguous', 'separate', 'pinned'])('splits 1,100 independent CF rules with %s cuts', kind => {
        const contiguous = kind === 'contiguous';
        const moves = Array.from({ length: 1100 }, (_, i) => {
            const row = contiguous ? i : 5 * i + 1;
            return cut(row, 1, row, 5, kind === 'separate' ? i : 1);
        });
        const pivot = kind === 'pinned' ? cf('A1', '1', 2, true) : '';
        const xml = sheet(pivot + moves.map(({ sourceRow: r }, i) => {
            const rank = i + 1 + Number(!!pivot && i > 0);
            return contiguous ? cf(`J${r + 1}:L${r + 1}`, 'B' + (r + 1), rank)
                : cf(`A${r}:A${r + 2}`, '$B' + r, rank);
        }).join(''));
        const out = run(xml, moves, 350_000);
        const ranks = [...out.matchAll(/ priority="(\d+)"/g)].map(m => m[1]);
        expect(new Set(ranks).size).toBe(2200 + Number(!!pivot));
        expect(out.match(/<formula>\$?F\d+<\/formula>/g)).toHaveLength(1100);
        if (pivot) expect(out).toContain(pivot);
    });

    it('renders 1,100 sibling splits without scanning every sibling for each copy', () => {
        const rules = Array.from({ length: 1100 }, (_, i) =>
            `<cfRule type="expression" priority="${i + 1}"><formula>$B${i + 1}</formula></cfRule>`);
        rules[500] += '<!--preserve-->';
        const xml = sheet('<conditionalFormatting sqref="A1:A1101">' + rules.join('') + '</conditionalFormatting>');
        const out = run(xml, [cut(1099, 1, 1200, 5)], 60_000);
        expect(out.match(/<cfRule /g)).toHaveLength(2200);
        expect(out.match(/<!--preserve-->/g)).toHaveLength(2200);
        expect(out.match(/<formula>\$F1201<\/formula>/g)).toHaveLength(1100);
    });

    it('checks only nearby gaps when 1,100 ranges read a sparse gesture', () => {
        const inputs = Array.from({ length: 1100 }, (_, i) => i * 5);
        const xml = sheet('<dataValidations count="1100">' + inputs.map(r =>
            dv('A' + (r + 1), `SUM(B${r + 1}:B${r + 2})+SUM(B${r + 1}:B${r + 3})`)).join('') + '</dataValidations>');
        const moves = inputs.flatMap(r => [cut(r, 1, r, 5), cut(r + 1, 1, r + 1, 5)]);
        const out = run(xml, moves, 350_000);
        expect(out.match(/SUM\(F\d+:F\d+\)\+SUM\(B\d+:B\d+\)/g)).toHaveLength(1100);
    });
});
