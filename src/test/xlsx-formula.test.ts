import { describe, expect, it } from 'vitest';
import {
    a1_formula_references,
    compile_metadata_move_index,
    formula_error_catching,
    formula_reference_tokens,
    is_xlsx_formula_text,
    local_a1_formula_references,
    retarget_moved_a1_formula,
    retarget_moved_metadata_formula,
    metadata_move_lookups_for_tests,
    retarget_renamed_structured_formula,
    structured_formula_reference_at,
    structured_formula_references,
    translate_a1_formula,
    workbook_3d_formula_references,
    workbook_a1_formula_references,
} from '../xlsx-formula';

describe('structured formula references', () => {
    it('parses local, intersecting, qualified, quoted, and escaped names', () => {
        expect(structured_formula_reference_at('=[Revenue]', 1)).toEqual({
            reference: { columnName: 'Revenue', intersection: false },
            length: 9,
        });
        expect(structured_formula_reference_at("='Sales Q1'![@Net '#]", 1)).toEqual({
            reference: {
                sheetName: 'Sales Q1',
                columnName: 'Net #',
                intersection: true,
            },
            length: 20,
        });
    });

    it('retargets only references that identify the renamed worksheet column', () => {
        expect(retarget_renamed_structured_formula(
            '=SUM([Revenue])+Data![@Revenue]+Other![Revenue]+[[#Data],[Revenue]]',
            0,
            ['Data', 'Other'],
            [{ sheetIndex: 0, oldName: 'Revenue', newName: "Net @ Revenue" }],
        )).toBe(
            "=SUM([Net '@ Revenue])+Data![@Net '@ Revenue]+Other![Revenue]"
            + '+[[#Data],[Revenue]]',
        );
    });

    it('retargets a renamed column named across Unicode normalization and case', () => {
        expect(retarget_renamed_structured_formula(
            '=[@Cafe\u0301]+SUM([CAF\u00c9])',
            0,
            ['Data'],
            [{ sheetIndex: 0, oldName: 'Caf\u00e9', newName: 'Tea' }],
        )).toBe('=[@Tea]+SUM([Tea])');
    });

    it('retargets escaped brackets without mistaking them for the opening bracket', () => {
        expect(retarget_renamed_structured_formula(
            "=SUM([a'[b])+'Sales [Q1'![@a'[b]",
            0,
            ['Data', 'Sales [Q1'],
            [
                { sheetIndex: 0, oldName: 'a[b', newName: 'Net' },
                { sheetIndex: 1, oldName: 'a[b', newName: 'Net' },
            ],
        )).toBe("=SUM([Net])+'Sales [Q1'![@Net]");
    });

    it('scans outside strings and rejects nested Excel table specifiers', () => {
        expect(structured_formula_references(
            '=SUM([Revenue])+"[@Ignored]"+Data![@Units]+[[#Data],[Revenue]]',
        )).toEqual([
            { columnName: 'Revenue', intersection: false },
            { sheetName: 'Data', columnName: 'Units', intersection: true },
        ]);
    });

    it('preserves real Excel table and external-workbook references', () => {
        const formula = '=Table1[Revenue]+Table1[[#Data],[Revenue]]'
            + "+[Book.xlsx]Sheet1![Revenue]+'[Revenue]Sales Q1'!A1+SUM([Revenue])";
        expect(retarget_renamed_structured_formula(
            formula,
            0,
            ['Sheet1'],
            [{ sheetIndex: 0, oldName: 'Revenue', newName: 'Net' }],
        )).toBe('=Table1[Revenue]+Table1[[#Data],[Revenue]]'
            + "+[Book.xlsx]Sheet1![Revenue]+'[Revenue]Sales Q1'!A1+SUM([Net])");
        expect(structured_formula_references(formula)).toEqual([
            { columnName: 'Revenue', intersection: false },
        ]);
    });
});

describe('retarget_moved_a1_formula', () => {
    const move = (sourceRow: number, sourceColumn: number, destinationRow: number, destinationColumn: number) => ({
        sheetIndex: 0,
        sourceRow,
        sourceColumn,
        destinationRow,
        destinationColumn,
    });

    it('keeps absolute markers while references follow moved cells', () => {
        expect(retarget_moved_a1_formula(
            '=$A$1+A1+"A1"+Other!A1',
            0,
            ['Data', 'Other'],
            [move(0, 0, 2, 2)],
        )).toBe('=$C$3+C3+"A1"+Other!A1');
    });

    it('retargets a range only when the whole range moved by one delta', () => {
        const moves = [
            move(0, 0, 2, 1),
            move(0, 1, 2, 2),
            move(1, 0, 3, 1),
            move(1, 1, 3, 2),
        ];
        expect(retarget_moved_a1_formula(
            '=SUM(A1:B2)+SUM(A1:C2)', 0, ['Data'], moves,
        )).toBe('=SUM(B3:C4)+SUM(A1:C2)');
    });

    it('distinguishes a name and sheet argument from a quoted sheet containing a comma', () => {
        const formula = "=SUM(Actual,Forecast!$B$3,'Actual,Forecast'!$B$3)";
        const sheets = ['Forecast', 'Actual,Forecast'];
        const cut = move(2, 1, 7, 5);
        expect(formula_reference_tokens(formula).references.map(ref => ref.sheetName)).toEqual(sheets);
        expect(retarget_moved_a1_formula(formula, 0, sheets, [cut]))
            .toBe("=SUM(Actual,Forecast!$F$8,'Actual,Forecast'!$B$3)");
        expect(retarget_moved_a1_formula(formula, 0, sheets, [{ ...cut, sheetIndex: 1 }]))
            .toBe("=SUM(Actual,Forecast!$B$3,'Actual,Forecast'!$F$8)");
    });

    it('resolves quoted worksheet qualifiers', () => {
        expect(retarget_moved_a1_formula(
            "='Sales Q1'!A1+Data!A1",
            1,
            ['Sales Q1', 'Data'],
            [move(0, 0, 1, 0)],
        )).toBe("='Sales Q1'!A2+Data!A1");
    });
});

describe('is_xlsx_formula_text', () => {
    it('requires a leading equals and a formula body', () => {
        expect(is_xlsx_formula_text('=A1*2')).toBe(true);
        expect(is_xlsx_formula_text('=')).toBe(false);
        expect(is_xlsx_formula_text('A1*2')).toBe(false);
    });
});

describe('translate_a1_formula', () => {
    it('moves relative references and preserves absolute components', () => {
        expect(translate_a1_formula('E2*F2+$A2+A$1+$A$1', 3, 0))
            .toBe('E5*F5+$A5+A$1+$A$1');
        expect(translate_a1_formula('A1:B2', 1, 2)).toBe('C2:D3');
    });

    it('keeps names that end like a cell, after a backslash or a combining mark', () => {
        expect(translate_a1_formula('\\FY2024+A2', 1, 0)).toBe('\\FY2024+A3');
        const decomposed = 'Cou\u0302t2024';
        expect(translate_a1_formula(`${decomposed}+A2`, 1, 0)).toBe(`${decomposed}+A3`);
        // A combining mark outside the BMP is one character, not two halves.
        const astral = 'Cost\u{1D185}T2024';
        expect(translate_a1_formula(`${astral}+A2`, 1, 0)).toBe(`${astral}+A3`);
    });

    it('moves relative whole-column and whole-row references', () => {
        expect(translate_a1_formula(
            'SUM(A:C)+SUM($D:F)+SUM(2:4)+SUM($5:7)',
            1,
            1,
        )).toBe('SUM(B:D)+SUM($D:G)+SUM(3:5)+SUM($5:8)');
    });

    it('translates shared whole axes with spacing and repeated qualifiers', () => {
        expect(translate_a1_formula("SUM(2 : $4,Data!$A:Data!C,'Q 1'!B : 'Q 1'!D)", 1, 2))
            .toBe("SUM(3 : $4,Data!$A:Data!E,'Q 1'!D : 'Q 1'!F)");
    });

    it('does not translate quoted text, sheet names, brackets, or function names', () => {
        expect(translate_a1_formula(
            '"A1"&\'Sheet A1\'!B2+[Book1]Sheet1!C3+LOG10(A1)',
            1,
            1,
        )).toBe('"A1"&\'Sheet A1\'!C3+[Book1]Sheet1!D4+LOG10(B2)');
    });

    it('turns a relative reference outside the worksheet into #REF!', () => {
        expect(translate_a1_formula('A1+$A$1', -1, 0)).toBe('#REF!+$A$1');
    });

    it('keeps unquoted sheet names that look like cells', () => {
        expect(translate_a1_formula('Q1!A2*2', 1, 0)).toBe('Q1!A3*2');
        expect(translate_a1_formula('FY2024!B3+A1', 1, 1)).toBe('FY2024!C4+B2');
        expect(translate_a1_formula('SUM(Q1:Q4!B2)', 1, 0)).toBe('SUM(Q1:Q4!B3)');
        expect(translate_a1_formula('[1]Q1!A2', 1, 0)).toBe('[1]Q1!A3');
        expect(translate_a1_formula('Q1!A1:Q1!B2', 1, 0)).toBe('Q1!A2:Q1!B3');
        expect(translate_a1_formula('AB!A:AB!B2', 0, 1)).toBe('AB!A:AB!C2');
        expect(translate_a1_formula('IFERROR(A1,#REF!)+#DIV/0!', 1, 0)).toBe('IFERROR(A2,#REF!)+#DIV/0!');
    });

    it("reads an apostrophe inside a table column name as an escape, not a quote", () => {
        expect(translate_a1_formula("COUNTIF(OrdersTable[Order '#],A2)", 1, 0))
            .toBe("COUNTIF(OrdersTable[Order '#],A3)");
        expect(translate_a1_formula("SUM(T[[#This Row],[Price ']x]])+B2", 1, 0))
            .toBe("SUM(T[[#This Row],[Price ']x]])+B3");
        expect(translate_a1_formula("T[It''s]+A1", 1, 0)).toBe("T[It''s]+A2");
        expect(translate_a1_formula("'It''s A1'!B2+C3", 1, 0)).toBe("'It''s A1'!B3+C4");
    });
});

describe('local_a1_formula_references', () => {
    it('finds cells and normalized ranges on the current sheet', () => {
        expect(local_a1_formula_references(
            '=A1+$B$2+SUM(D5:C3)+Sheet1!E7+\'Sheet1\'!F8',
            'Sheet1',
        )).toEqual([
            { firstRow: 0, firstColumn: 0, lastRow: 0, lastColumn: 0 },
            { firstRow: 1, firstColumn: 1, lastRow: 1, lastColumn: 1 },
            { firstRow: 2, firstColumn: 2, lastRow: 4, lastColumn: 3 },
            { firstRow: 6, firstColumn: 4, lastRow: 6, lastColumn: 4 },
            { firstRow: 7, firstColumn: 5, lastRow: 7, lastColumn: 5 },
        ]);
    });

    it('finds whole-column and whole-row ranges', () => {
        expect(local_a1_formula_references('=SUM(A:C)+SUM($4:$2)', 'Sheet1'))
            .toEqual([
                {
                    firstRow: 0,
                    firstColumn: 0,
                    lastRow: 1_048_575,
                    lastColumn: 2,
                },
                {
                    firstRow: 1,
                    firstColumn: 0,
                    lastRow: 3,
                    lastColumn: 16_383,
                },
            ]);
    });

    it('ignores text, names, structured references, external books, and other sheets', () => {
        expect(local_a1_formula_references(
            '=LOG10(A1)+"B2 and ""C3"""+Table1[D4]+[Book1]Sheet1!E5+Other!F6+G7',
            'Sheet1',
        )).toEqual([
            { firstRow: 0, firstColumn: 0, lastRow: 0, lastColumn: 0 },
            { firstRow: 6, firstColumn: 6, lastRow: 6, lastColumn: 6 },
        ]);
    });
});

describe('a1_formula_references', () => {
    it('retains cross-sheet qualifiers and decodes quoted apostrophes', () => {
        expect(a1_formula_references(
            '=Sheet2!A1+\'Sales Q1\'!B2+\'Director\'\'s Cut\'!C3+D4',
        )).toEqual([
            { sheetName: 'Sheet2', firstRow: 0, firstColumn: 0, lastRow: 0, lastColumn: 0 },
            { sheetName: 'Sales Q1', firstRow: 1, firstColumn: 1, lastRow: 1, lastColumn: 1 },
            {
                sheetName: "Director's Cut",
                firstRow: 2,
                firstColumn: 2,
                lastRow: 2,
                lastColumn: 2,
            },
            { firstRow: 3, firstColumn: 3, lastRow: 3, lastColumn: 3 },
        ]);
    });

    it('reads a reference followed by a letter outside the BMP as a name, not a cell', () => {
        expect(a1_formula_references('=売上!A1𠀋+A1𠀋+A:B𠀋+1:2𠀋')).toEqual([]);
        expect(a1_formula_references('=売上!A1+1')).toEqual([
            { sheetName: '売上', firstRow: 0, firstColumn: 0, lastRow: 0, lastColumn: 0 },
        ]);
    });

    it('ignores external workbooks and unsupported 3D references', () => {
        expect(a1_formula_references('=[Book.xlsx]Sheet2!A1+Sheet1:Sheet3!B2'))
            .toEqual([]);
    });

    it('does not interpret a trailing absolute-row marker as row zero', () => {
        expect(a1_formula_references('=A$')).toEqual([]);
        expect(a1_formula_references('=A1$')).toEqual([]);
        expect(a1_formula_references('=A:B$+1:2$')).toEqual([]);
        expect(translate_a1_formula('A1$', 1, 1)).toBe('A1$');
        expect(translate_a1_formula('A:B$+1:2$', 1, 1)).toBe('A:B$+1:2$');
    });

    it('scans malformed maximum-length quoted prefixes in linear time', () => {
        const malformed = `=${"'".repeat(8_192)}`;
        const started = performance.now();
        for (let iteration = 0; iteration < 16; iteration += 1) {
            expect(a1_formula_references(malformed)).toEqual([]);
        }
        // The former suffix parser rescanned from every apostrophe and took
        // well over a second for this loop. Offset parsing has ample CI margin.
        expect(performance.now() - started).toBeLessThan(500);
    });
});

describe('workbook_a1_formula_references', () => {
    it('resolves qualified names case-insensitively and drops unknown sheets', () => {
        expect(workbook_a1_formula_references(
            '=people!A1+Missing!B2+C3',
            1,
            ['People', 'Inventory'],
        )).toEqual([
            {
                sourceSheetIndex: 0,
                firstRow: 0,
                firstColumn: 0,
                lastRow: 0,
                lastColumn: 0,
            },
            {
                sourceSheetIndex: 1,
                firstRow: 2,
                firstColumn: 2,
                lastRow: 2,
                lastColumn: 2,
            },
        ]);
    });
});

describe('workbook_3d_formula_references', () => {
    const sheets = ['Sales', 'Rates', 'Orders', 'Totals'];
    const read = (formula: string) => [
        ...workbook_a1_formula_references(formula, 3, sheets),
        ...workbook_3d_formula_references(formula, 3, sheets),
    ]
        .map(({ sourceSheetIndex, firstRow, firstColumn, lastRow, lastColumn }) =>
            [sourceSheetIndex, firstRow, firstColumn, lastRow, lastColumn]);

    it('lists the cells once for each worksheet in the span, in tab order', () => {
        expect(read('=SUM(Sales:Orders!B2)')).toEqual([
            [0, 1, 1, 1, 1], [1, 1, 1, 1, 1], [2, 1, 1, 1, 1],
        ]);
        // Reversed ends, a quoted span and a range read the same worksheets.
        expect(read("=SUM('Orders:Rates'!B2:C3)")).toEqual([
            [1, 1, 1, 2, 2], [2, 1, 1, 2, 2],
        ]);
        expect(read('=SUM(Sales:Rates!B:B)+C3')).toEqual([
            [3, 2, 2, 2, 2], [0, 0, 1, 1_048_575, 1], [1, 0, 1, 1_048_575, 1],
        ]);
    });

    it('reads a span whose first worksheet is named like a cell', () => {
        const named = ['S1', 'Rates', 'Orders', 'Totals'];
        expect(workbook_3d_formula_references('=SUM(S1:Orders!B2)', 3, named)
            .map(({ sourceSheetIndex, firstRow, firstColumn }) => [sourceSheetIndex, firstRow, firstColumn]))
            .toEqual([[0, 1, 1], [1, 1, 1], [2, 1, 1]]);
    });

    it('reads a span between worksheets named with letters outside ASCII', () => {
        const named = ['Übersicht', 'Mitte', 'Abschluss', '売上'];
        expect(workbook_3d_formula_references('=SUM(Übersicht:Abschluss!B2)', 3, named)
            .map(({ sourceSheetIndex }) => sourceSheetIndex)).toEqual([0, 1, 2]);
    });

    it('covers every cell when the A1 text does not reach the end of the span', () => {
        expect(read('=SUM(Sales:Orders!A1 : B2)').filter(([sheet]) => sheet === 1))
            .toContainEqual([1, 0, 0, 1_048_575, 16_383]);
    });

    it('covers every worksheet when an end of the span is not one of them', () => {
        expect(read('=SUM(Sales:Missing!B2)').map(([sheet]) => sheet)).toEqual([0, 1, 2, 3]);
    });

    it('leaves formulas without a span as they were', () => {
        expect(read('=Sales!A1:B2+Rates!C3')).toEqual([
            [0, 0, 0, 1, 1], [1, 2, 2, 2, 2],
        ]);
        expect(read('="Sales:Orders!B2"')).toEqual([]);
    });
});

describe('sheet-name matching', () => {
    const names = ['Data', 'Ｄata', 'Da\u200bta', '\ufb00', 'Straße', 'F'];

    it('resolves a qualifier only to the sheet with the same name key', () => {
        const resolved = (formula: string) => workbook_a1_formula_references(formula, 5, names)
            .map((reference) => reference.sourceSheetIndex);
        expect(resolved("='Ｄata'!A1")).toEqual([1]);
        expect(resolved("='Da\u200bta'!A1")).toEqual([2]);
        expect(resolved("='ff'!A1")).toEqual([]);
        expect(resolved("='\ufb00'!A1")).toEqual([3]);
        expect(resolved("='STRASSE'!A1")).toEqual([]);
        expect(resolved("='STRAßE'!A1+data!A1")).toEqual([4, 0]);
        expect(local_a1_formula_references("='Ｄata'!A1", 'Data')).toEqual([]);
    });

    it('reads the sheet list once per workbook, not once per reference', () => {
        let reads = 0;
        const sheet_names = Array.from({ length: 64 }, (_, index) => `${'Q'.repeat(29)}${index}`);
        const counted = new Proxy(sheet_names, {
            get(target, property, receiver) {
                if (typeof property === 'string' && /^\d+$/.test(property)) reads += 1;
                return Reflect.get(target, property, receiver);
            },
        });
        const formula = `='${sheet_names[63]}'!A1+'${sheet_names[63]}'!B2`;
        for (let row = 0; row < 500; row += 1) {
            expect(workbook_a1_formula_references(formula, 0, counted)[0].sourceSheetIndex).toBe(63);
        }
        // A linear scan per reference read 64 names a thousand times.
        expect(reads).toBeLessThanOrEqual(2 * sheet_names.length);
    });

    it('moves cells only on the sheet the qualifier names', () => {
        const moves = [{ sheetIndex: 0, sourceRow: 0, sourceColumn: 0, destinationRow: 4, destinationColumn: 0 }];
        expect(retarget_moved_a1_formula("='Ｄata'!A1+DATA!A1", 5, names, moves))
            .toBe("='Ｄata'!A1+DATA!A5");
    });

    it('renames structured columns only on the named sheet', () => {
        const renames = [{ sheetIndex: 0, oldName: 'Revenue', newName: 'Sales' }];
        expect(retarget_renamed_structured_formula("='Ｄata'![Revenue]+data![revenue]", 5, names, renames))
            .toBe("='Ｄata'![Revenue]+data![Sales]");
    });
});

describe('formula reference tokenizer', () => {
    const shapes = (formula: string) => formula_reference_tokens(formula).references.map(
        (token) => ({
            kind: token.kind,
            text: formula.slice(token.start, token.end),
            sheet: token.sheetName,
            corners: token.corners.map((corner) => ({
                text: formula.slice(corner.start, corner.end),
                sheet: corner.sheet && formula.slice(corner.sheet.start, corner.sheet.end),
                row: corner.row && `${corner.row.absolute ? '$' : ''}${corner.row.value}`
                    + `@${formula.slice(corner.row.start, corner.row.end)}`,
                column: corner.column && `${corner.column.absolute ? '$' : ''}${corner.column.value}`
                    + `@${formula.slice(corner.column.start, corner.column.end)}`,
            })),
        }),
    );
    const issues = (formula: string) => formula_reference_tokens(formula).issues.map(
        (issue) => ({
            kind: issue.kind,
            text: formula.slice(issue.start, issue.end),
            worksheets: issue.worksheets,
        }),
    );

    it('keeps each corner, its spans, and its $ flags in authored order', () => {
        expect(shapes('=SUM($b5:A$2)+c3')).toEqual([
            {
                kind: 'range',
                text: '$b5:A$2',
                sheet: undefined,
                corners: [
                    { text: '$b5', sheet: undefined, row: '5@5', column: '$2@b' },
                    { text: 'A$2', sheet: undefined, row: '$2@2', column: '1@A' },
                ],
            },
            {
                kind: 'cell',
                text: 'c3',
                sheet: undefined,
                corners: [{ text: 'c3', sheet: undefined, row: '3@3', column: '3@c' }],
            },
        ]);
    });

    it('reads whole-row and whole-column references', () => {
        expect(shapes('=SUM(3:$5)+SUM($A:C)')).toEqual([
            {
                kind: 'rows',
                text: '3:$5',
                sheet: undefined,
                corners: [
                    { text: '3', sheet: undefined, row: '3@3', column: undefined },
                    { text: '$5', sheet: undefined, row: '$5@5', column: undefined },
                ],
            },
            {
                kind: 'columns',
                text: '$A:C',
                sheet: undefined,
                corners: [
                    { text: '$A', sheet: undefined, row: undefined, column: '$1@A' },
                    { text: 'C', sheet: undefined, row: undefined, column: '3@C' },
                ],
            },
        ]);
    });

    it('reads unquoted, quoted, and per-corner sheet qualifiers', () => {
        const formula = "=Sheet1!A1:Sheet1!B2+'Sales Q1'!C3+'It''s'!D4:E5+sheet1!1:SHEET1!2";
        expect(shapes(formula).map(({ kind, text, sheet, corners }) => ({
            kind,
            text,
            sheet,
            sheets: corners.map((corner) => corner.sheet),
        }))).toEqual([
            { kind: 'range', text: 'Sheet1!A1:Sheet1!B2', sheet: 'Sheet1', sheets: ['Sheet1!', 'Sheet1!'] },
            { kind: 'cell', text: "'Sales Q1'!C3", sheet: 'Sales Q1', sheets: ["'Sales Q1'!"] },
            { kind: 'range', text: "'It''s'!D4:E5", sheet: "It's", sheets: ["'It''s'!", undefined] },
            { kind: 'rows', text: 'sheet1!1:SHEET1!2', sheet: 'sheet1', sheets: ['sheet1!', 'SHEET1!'] },
        ]);
        const quoted = formula_reference_tokens("='Sales Q1'!C3").references[0].corners[0].sheet;
        expect(quoted).toEqual({ name: 'Sales Q1', quoted: true, start: 1, end: 12 });
    });

    it('skips strings, functions, names, external workbooks, and structured references', () => {
        expect(shapes(
            '="A1"&LOG10(2)&[1]Sheet1!A1:B2&\'[Book.xlsx]Data\'!C3&[Revenue]&[@Cost]'
            + '&Data![Revenue]&Table1[[#Data],[A1]]&Name1&TRUE&D4',
        ).map((token) => token.text)).toEqual(['D4']);
        expect(issues('=[Book.xlsx]Sheet1!A1:B2+[Book.xlsx]Sheet1![Revenue]')).toEqual([]);
    });

    it('skips structured references with escaped brackets and quotes', () => {
        for (const formula of ["=Table1[A']+B2]+C3", "=Table1[A'[B]+C3", '=Table1[A"B]+C3']) {
            expect(shapes(formula).map((token) => token.text)).toEqual(['C3']);
            expect(issues(formula)).toEqual([]);
        }
        expect(shapes("=Table1[[#Data],[x'] y]]+Data![a'[b]+'Q(1'![c]+D4").map((token) => token.text))
            .toEqual(['D4']);
    });

    it('reports a range operator with a non-reference operand', () => {
        expect(issues('=SUM(INDEX(A:A,1):B5)')).toEqual([
            { kind: 'rangeOperand', text: 'INDEX(A:A,1):B5', worksheets: [undefined] },
        ]);
        expect(shapes('=SUM(INDEX(A:A,1):B5)').map((token) => token.text)).toEqual(['A:A']);
        expect(issues('=SUM(B5:INDEX(Data!A:A,2))')).toEqual([
            { kind: 'rangeOperand', text: 'B5:INDEX(Data!A:A,2)', worksheets: [undefined, 'Data'] },
        ]);
        expect(issues('=INDEX(Data!A:A,MATCH(")",A:A,0)):B5')).toEqual([{
            kind: 'rangeOperand',
            text: 'INDEX(Data!A:A,MATCH(")",A:A,0)):B5',
            worksheets: ['Data', undefined],
        }]);
        expect(issues("=INDEX(Data!A:A,MATCH(1,'Da(ta'!A:A,0)):B5")).toEqual([{
            kind: 'rangeOperand',
            text: "INDEX(Data!A:A,MATCH(1,'Da(ta'!A:A,0)):B5",
            worksheets: ['Data', 'Da(ta', undefined],
        }]);
        // Parentheses inside quoted sheet names and structured references
        // do not nest, scanning forward or backward.
        expect(issues("=B5:INDEX('Da)ta'!A:A,1)+C3")).toEqual([{
            kind: 'rangeOperand',
            text: "B5:INDEX('Da)ta'!A:A,1)",
            worksheets: [undefined, 'Da)ta'],
        }]);
        expect(shapes("=B5:INDEX('Da(ta'!A:A,1)+C3").map((token) => token.text)).toEqual(['C3']);
        expect(issues('=INDEX(Data!A:A,MATCH(1,Table1[foo(bar],0)):B5')).toEqual([{
            kind: 'rangeOperand',
            text: 'INDEX(Data!A:A,MATCH(1,Table1[foo(bar],0)):B5',
            // A table may lie on any sheet.
            worksheets: [],
        }]);
        expect(issues('=SUM(A1:B2:Data!C3)')).toEqual([
            { kind: 'rangeOperand', text: 'A1:B2:Data!C3', worksheets: [undefined, 'Data'] },
        ]);
        // A sheet-scoped defined name may point at any sheet.
        expect(issues('=INDEX(Data!Total,1):B5')).toEqual([
            { kind: 'rangeOperand', text: 'INDEX(Data!Total,1):B5', worksheets: [] },
        ]);
        expect(issues("=INDEX(Data![Col],1):B5+INDEX('Da ta'!Total,1):B5")).toEqual([
            { kind: 'rangeOperand', text: 'INDEX(Data![Col],1):B5', worksheets: ['Data', undefined] },
            { kind: 'rangeOperand', text: "INDEX('Da ta'!Total,1):B5", worksheets: [] },
        ]);
        expect(issues('=SUM(Total:B5)')).toEqual([
            // A defined name may lie on any sheet.
            { kind: 'rangeOperand', text: 'Total:B5', worksheets: [] },
        ]);
        expect(shapes('=SUM(A1:B2:C3)')).toEqual([]);
    });

    it('reports a range operator between two function results', () => {
        expect(issues('=INDEX(Data!A:A,1):INDEX(Data!B:B,2)')).toEqual([{
            kind: 'rangeOperand',
            text: 'INDEX(Data!A:A,1):INDEX(Data!B:B,2)',
            worksheets: ['Data'],
        }]);
        expect(shapes('=INDEX(Data!A:A,1):INDEX(Data!B:B,2)').map((token) => token.text))
            .toEqual(['Data!A:A']);
        expect(issues('=SUM(INDEX(A:A,1) : B5)+SUM(B5 : INDEX(A:A,2))')).toEqual([
            { kind: 'rangeOperand', text: 'INDEX(A:A,1) : B5', worksheets: [undefined] },
            { kind: 'rangeOperand', text: 'B5 : INDEX(A:A,2)', worksheets: [undefined] },
        ]);
    });

    it('reads whitespace around a range colon as one reference', () => {
        expect(shapes("=SUM(A2 : $A5)+SUM(2 :3)+SUM(A: C)+Sheet1!B1 :'Sheet1'!B2")).toEqual([
            {
                kind: 'range',
                text: 'A2 : $A5',
                sheet: undefined,
                corners: [
                    { text: 'A2', sheet: undefined, row: '2@2', column: '1@A' },
                    { text: '$A5', sheet: undefined, row: '5@5', column: '$1@A' },
                ],
            },
            {
                kind: 'rows',
                text: '2 :3',
                sheet: undefined,
                corners: [
                    { text: '2', sheet: undefined, row: '2@2', column: undefined },
                    { text: '3', sheet: undefined, row: '3@3', column: undefined },
                ],
            },
            {
                kind: 'columns',
                text: 'A: C',
                sheet: undefined,
                corners: [
                    { text: 'A', sheet: undefined, row: undefined, column: '1@A' },
                    { text: 'C', sheet: undefined, row: undefined, column: '3@C' },
                ],
            },
            {
                kind: 'range',
                text: "Sheet1!B1 :'Sheet1'!B2",
                sheet: 'Sheet1',
                corners: [
                    { text: 'Sheet1!B1', sheet: 'Sheet1!', row: '1@1', column: '2@B' },
                    { text: "'Sheet1'!B2", sheet: "'Sheet1'!", row: '2@2', column: '2@B' },
                ],
            },
        ]);
        // A space without a colon is the intersection operator.
        expect(shapes('=A1:B2 B2:C3').map((token) => token.text)).toEqual(['A1:B2', 'B2:C3']);
    });

    it('reports ranges whose corners name different worksheets', () => {
        expect(issues('=SUM(Sheet1!A1:Sheet2!B2)+SUM(A1:Sheet2!B2)')).toEqual([
            { kind: 'mixedSheets', text: 'Sheet1!A1:Sheet2!B2', worksheets: ['Sheet1', 'Sheet2'] },
            // `A1:Sheet2!B2` may also be a 3D reference from a sheet named A1.
            { kind: 'mixedSheets', text: 'A1:Sheet2!B2', worksheets: [undefined, 'A1', 'Sheet2'] },
        ]);
    });

    it('reports 3D, spill, and R1C1 references', () => {
        expect(issues("=SUM(Sheet1:Sheet3!A1)+SUM('Jan:Mar'!B2:B4)")).toEqual([
            { kind: 'threeDimensional', text: 'Sheet1:Sheet3!A1', worksheets: ['Sheet1', 'Sheet3'] },
            { kind: 'threeDimensional', text: "'Jan:Mar'!B2:B4", worksheets: ['Jan', 'Mar'] },
        ]);
        // A cell- or column-shaped 3D prefix names its bounds by its text.
        expect(issues('=SUM(S1:S3!A1)+SUM(A:C!B2:B3)')).toEqual([
            { kind: 'threeDimensional', text: 'S1:S3!A1', worksheets: ['S1', 'S3'] },
            { kind: 'threeDimensional', text: 'A:C!B2:B3', worksheets: ['A', 'C'] },
        ]);
        expect(issues('=SUM(A1#)+Data!B2#')).toEqual([
            { kind: 'spill', text: 'A1#', worksheets: [undefined] },
            { kind: 'spill', text: 'Data!B2#', worksheets: ['Data'] },
        ]);
        expect(issues('=R1C1+R[1]C[-2]+RC+Data!R2C+C[1]')).toEqual([
            { kind: 'r1c1', text: 'R1C1', worksheets: [undefined] },
            { kind: 'r1c1', text: 'R[1]C[-2]', worksheets: [undefined] },
            { kind: 'r1c1', text: 'RC', worksheets: [undefined] },
            { kind: 'r1c1', text: 'Data!R2C', worksheets: ['Data'] },
            { kind: 'r1c1', text: 'C[1]', worksheets: [undefined] },
        ]);
        // `RC4` is an A1 cell, and `ROUND` is a function.
        expect(shapes('=RC4+ROUND(R2,0)').map((token) => token.text)).toEqual(['RC4', 'R2']);
        expect(issues('=RC4+ROUND(R2,0)')).toEqual([]);
    });

    it('finds the same references as the existing lexer wherever both read them', () => {
        for (const formula of [
            '=SUM(A1:B2)+$C$3+Sheet2!D4:E5',
            "='My Sheet'!A:A+1:3+XFD1048576",
            '=IF(A1>0,"B2",C3)&[Revenue]',
        ]) {
            expect(formula_reference_tokens(formula).references.map((token) => {
                const rows = token.corners.map((corner) => corner.row?.value);
                const columns = token.corners.map((corner) => corner.column?.value);
                return {
                    ...(token.sheetName === undefined ? {} : { sheetName: token.sheetName }),
                    firstRow: Math.min(...rows.map((row) => row ?? 1)) - 1,
                    firstColumn: Math.min(...columns.map((column) => column ?? 1)) - 1,
                    lastRow: Math.max(...rows.map((row) => row ?? 1_048_576)) - 1,
                    lastColumn: Math.max(...columns.map((column) => column ?? 16_384)) - 1,
                };
            })).toEqual(a1_formula_references(formula));
        }
    });
});

describe('which errors a formula catches', () => {
    const ref = (formula: string) => formula_error_catching(formula).catchesRefErrors;
    const reads = (formula: string) => formula_error_catching(formula).catchesReadErrors;

    it('covers IFERROR\'s first argument only', () => {
        expect(ref('=IFERROR(#REF!,0)')).toBe(true);
        expect(ref('=IFERROR(#REF!*2,0)')).toBe(true);
        expect(ref('=IFERROR(1,#REF!)')).toBe(false);
        // IFERROR protects nothing outside its call.
        expect(ref('=IFERROR(Data!A1,0)+#REF!')).toBe(false);
        expect(ref('=IFERROR(#REF!,0)+#REF!')).toBe(false);
        // An unrelated reference outside it doesn't stop it catching the #REF!.
        expect(ref('=IFERROR(#REF!,0)+A1')).toBe(true);
        expect(reads('=IFERROR(#REF!,0)+A1')).toBe(false);
    });

    it('covers every #REF! under an IFERROR, at any depth', () => {
        expect(ref('=IFERROR(SUM(IFERROR(#REF!,1),#REF!),0)')).toBe(true);
        expect(ref('=SUM(IFERROR(#REF!,1),#REF!)')).toBe(false);
        // The inner SUM's comma doesn't move IFERROR to its second argument.
        expect(ref('=IFERROR(SUM(1,#REF!),0)')).toBe(true);
        expect(ref('=IFERROR({1,2}+#REF!,0)')).toBe(true);
        expect(ref('=IFERROR((A1,#REF!),0)')).toBe(true);
    });

    it('covers every argument of a function that never returns an error', () => {
        for (const name of ['ISERROR', 'ISERR', 'ISREF', 'ISNA', 'ISBLANK', 'ISNUMBER', 'ISTEXT', 'ISNONTEXT', 'ISLOGICAL', 'ERROR.TYPE']) {
            expect(ref(`=${name}(#REF!)`), name).toBe(true);
            expect(reads(`=${name}(Data!C2)`), name).toBe(true);
        }
        expect(ref('=IF(ISERROR(#REF!),0,1)')).toBe(true);
        // The third argument of IF is outside ISERROR.
        expect(ref('=IF(ISERROR(#REF!),0,#REF!)')).toBe(false);
        expect(reads('=IF(ISERROR(B2),0,B2)')).toBe(false);
    });

    it('does not count IFNA, AGGREGATE, ISFORMULA, or ISEVEN as catching #REF!', () => {
        expect(ref('=IFNA(#REF!,0)')).toBe(false);
        expect(ref('=_xlfn.IFNA(#REF!,0)')).toBe(false);
        expect(ref('=_xlfn.AGGREGATE(9,6,#REF!)')).toBe(false);
        expect(ref('=_xlfn.ISFORMULA(#REF!)')).toBe(false);
        expect(ref('=ISEVEN(#REF!)')).toBe(false);
    });

    it('reads IFERROR( and #REF! inside strings and quoted sheet names as text', () => {
        expect(ref('="IFERROR("&#REF!')).toBe(false);
        expect(ref('=IFERROR(A1,"#REF!")+#REF!')).toBe(false);
        // A string holding a comma or parenthesis doesn't move the argument.
        expect(ref('=IFERROR(IF(A1="a,b)",1,#REF!),0)')).toBe(true);
        expect(ref("=IFERROR('IFERROR(,#REF!'!A1,0)+#REF!")).toBe(false);
        expect(ref("=IFERROR('Sales, (Q1)'!#REF!,0)")).toBe(true);
        // The only #REF! is text, so there is none to catch.
        expect(ref('=IFERROR("#REF!",0)')).toBe(false);
    });

    it('ignores case, _xlfn. prefixes, and spaces around arguments', () => {
        expect(ref('=iferror(#ref!,0)')).toBe(true);
        expect(ref('=_xlfn.IFERROR(#REF!,0)')).toBe(true);
        expect(ref('=_xlfn._xlws.ISERROR(#REF!)')).toBe(true);
        expect(ref('=IFERROR( #REF! * 2 , 0 )')).toBe(true);
        expect(ref('=IFERROR( 1 , #REF! )')).toBe(false);
        // A name that only ends in IFERROR is a different function.
        expect(ref('=MYIFERROR(#REF!,0)')).toBe(false);
    });

    it('counts every reference-like operand as reading cells', () => {
        expect(reads('=IFERROR(Data!C2*2,0)')).toBe(true);
        expect(reads("=IFERROR('Sales Q1'!C2,0)")).toBe(true);
        expect(reads('=IFERROR(VLOOKUP(B2,Sheet2!A:C,2,FALSE),"")')).toBe(true);
        expect(reads('=IFERROR(B2,0)+Total')).toBe(false);
        expect(reads('=IFERROR(B2,0)+[@Price]')).toBe(false);
        expect(reads('=IFERROR(B2,0)+SUM(1:3)')).toBe(false);
        expect(reads('=IFERROR(B2,0)+1.5E+3+TRUE')).toBe(true);
        // A formula that reads nothing has nothing to catch.
        expect(reads('=IFERROR(1,0)')).toBe(false);
        expect(reads('=Data!C2')).toBe(false);
    });
});

describe('retarget_moved_metadata_formula', () => {
    const sheets = ['S', 'T', 'R&D'];
    const move = (
        from: [number, number],
        to: [number, number],
        order = 0,
        sheetIndex = 0,
    ) => ({
        order,
        sheetIndex,
        sourceRow: from[0],
        sourceColumn: from[1],
        destinationRow: to[0],
        destinationColumn: to[1],
    });
    // A1 (row 0, column 0) cut to H8 (row 7, column 7).
    const a1_to_h8 = compile_metadata_move_index(sheets, [move([0, 0], [7, 7])]);

    it('moves fully absolute references and keeps their spelling', () => {
        expect(retarget_moved_metadata_formula('S!$A$1', -1, a1_to_h8, 'absolute')).toBe('S!$H$8');
        expect(retarget_moved_metadata_formula("'S'!$A$1:$A$1", -1, a1_to_h8, 'absolute')).toBe("'S'!$H$8:$H$8");
        expect(retarget_moved_metadata_formula('$A$1*2', 0, a1_to_h8, 'absolute')).toBe('$H$8*2');
        expect(retarget_moved_metadata_formula('=SUM(S!$A$1)+1', -1, a1_to_h8, 'absolute')).toBe('=SUM(S!$H$8)+1');
    });

    it('leaves relative and mixed references in a name, and unqualified ones with no scope', () => {
        for (const text of ['S!A1', 'S!$A1', 'S!A$1', '$A$1']) {
            expect(retarget_moved_metadata_formula(text, -1, a1_to_h8, 'absolute'), text).toBe(text);
        }
    });

    it('moves row-absolute references for a calculated column', () => {
        expect(retarget_moved_metadata_formula('A$1&[@Name]', 0, a1_to_h8, 'rows-absolute')).toBe('H$8&[@Name]');
        expect(retarget_moved_metadata_formula('$A1*2', 0, a1_to_h8, 'rows-absolute')).toBe('$A1*2');
    });

    it('reports references to moved cells it cannot follow', () => {
        const stranded = (text: string, eligibility: 'absolute' | 'rows-absolute' = 'absolute') => {
            let reported = false;
            const out = retarget_moved_metadata_formula(text, 0, a1_to_h8, eligibility, {
                patternRows: 3,
                onStranded: () => { reported = true; },
            });
            return { out, reported };
        };
        expect(stranded('S!A1')).toEqual({ out: 'S!A1', reported: true });
        expect(stranded('S!$A1')).toEqual({ out: 'S!$A1', reported: true });
        // The lexer reads a spaced range as one range, which moves only whole.
        expect(stranded('S!$A$1 : $A$3')).toEqual({ out: 'S!$A$1 : $A$3', reported: false });
        // A reference whose two corners name different sheets has no one area
        // to follow, so it stays as written in a cell (Excel can't compute
        // it as a range) and in a name alike.
        expect(stranded('S!$A$1:T!$A$3')).toEqual({ out: 'S!$A$1:T!$A$3', reported: false });
        expect(stranded('S!B1')).toEqual({ out: 'S!B1', reported: false });
        // Cut away and back, or onto itself: nothing moved, nothing stranded.
        for (const moves of [[move([0, 0], [0, 1], 1), move([0, 1], [0, 0], 2)], [move([0, 0], [0, 0])]]) {
            let back = false;
            expect(retarget_moved_metadata_formula('S!A1', 0, compile_metadata_move_index(sheets, moves), 'absolute', {
                onStranded: () => { back = true; },
            })).toBe('S!A1');
            expect(back).toBe(false);
        }
        expect(stranded('[1]S!A1')).toEqual({ out: '[1]S!A1', reported: false });
        // A calculated column's row-relative reference is a pattern, not stranded.
        expect(stranded('A1*2', 'rows-absolute')).toEqual({ out: 'A1*2', reported: false });
    });

    it('never rewrites part of a range spelling or another workbook', () => {
        const only_a1 = compile_metadata_move_index(sheets, [move([0, 0], [7, 7])]);
        for (const text of [
            'S!$A$1 : $A$3',
            '[1]S!$A$1',
            "'[Book.xlsx]S'!$A$1",
            'S:T!$A$1',
            '"S!$A$1"',
            'Table1[Name]',
        ]) {
            expect(retarget_moved_metadata_formula(text, 0, only_a1, 'absolute'), text).toBe(text);
        }
        for (const text of ['=[1]S!$A$1', '=[1]S!A1:B2', "='[Book.xlsx]S'!$A$1", '=Table1[Name]+[@Age]']) {
            expect(retarget_moved_a1_formula(text, 0, sheets, [move([0, 0], [7, 7])]), text).toBe(text);
        }
        // A range moves whole however it is spelled, or not at all.
        const f1_f2 = [move([0, 5], [7, 7]), move([1, 5], [8, 7])];
        expect(retarget_moved_a1_formula('=SUM(S!$F$1 : $F$2)', 1, sheets, f1_f2)).toBe('=SUM(S!$H$8 : $H$9)');
        expect(retarget_moved_a1_formula('=SUM(S!$F$1:S!$F$2)+F1', 0, sheets, f1_f2)).toBe('=SUM(S!$H$8:S!$H$9)+H8');
        expect(retarget_moved_a1_formula('=SUM(S!$F$1 : $F$2)', 1, sheets, [move([0, 5], [7, 7])])).toBe('=SUM(S!$F$1 : $F$2)');
        // A 3D reference whose sheets are named like cells never moves.
        const like_cells = ['S1', 'S2', 'S3'];
        const s1_s3 = [move([0, 18], [7, 7]), move([1, 18], [8, 7]), move([2, 18], [9, 7])].map((cut) => ({ ...cut, sheetIndex: 0 }));
        expect(retarget_moved_a1_formula('=SUM(S1:S3!A1)', 0, like_cells, s1_s3)).toBe('=SUM(S1:S3!A1)');
        expect(retarget_moved_a1_formula('=SUM(S1:S3)', 0, like_cells, s1_s3)).toBe('=SUM(H8:H10)');
        // `S1:Sheet3!A1` may be 3D from a sheet named S1: left whole.
        expect(retarget_moved_a1_formula('=SUM(S1:Sheet3!A1)', 0, ['S1', 'Sheet3'], [{ ...s1_s3[0] }])).toBe('=SUM(S1:Sheet3!A1)');
        // ...with the range after it, whose far corner is no cell of this sheet.
        const b2_h8 = [{ sheetIndex: 0, sourceRow: 1, sourceColumn: 1, destinationRow: 7, destinationColumn: 7 }];
        expect(retarget_moved_a1_formula('=SUM(S1:Sheet3!$A$1:$B$2)', 0, ['S1', 'Sheet3'], b2_h8)).toBe('=SUM(S1:Sheet3!$A$1:$B$2)');
        expect(retarget_moved_a1_formula('=SUM(S1:S3!$A$1:$B$2)+B2', 0, like_cells, b2_h8)).toBe('=SUM(S1:S3!$A$1:$B$2)+H8');
        // Nested range operands are scanned once each.
        let nested = 'C1';
        for (let depth = 0; depth < 1_280; depth += 1) nested = `(${nested}):D1`;
        const started = performance.now();
        for (let copy = 0; copy < 10; copy += 1) {
            retarget_moved_a1_formula(`=SUM(${nested})${' '.repeat(copy)}`, 0, sheets, [move([0, 2], [7, 7])]);
        }
        expect(performance.now() - started).toBeLessThan(500);
        // A cut onto itself leaves a range as written, case and all.
        expect(retarget_moved_a1_formula('=SUM($f$1 : $f$1)', 0, sheets, [move([0, 5], [0, 5])])).toBe('=SUM($f$1 : $f$1)');
        // Past a structured reference, a cell reference still moves.
        for (const [text, moved] of [['=Table1[a]+A1', '=Table1[a]+H8'], ["=T[[#This Row],[x ']y]]+A1", "=T[[#This Row],[x ']y]]+H8"]]) {
            expect(retarget_moved_a1_formula(text, 0, sheets, [move([0, 0], [7, 7])]), text).toBe(moved);
        }
        // A range moves only when its whole area moved.
        const column = compile_metadata_move_index(sheets, [
            move([0, 0], [0, 3]), move([1, 0], [1, 3]), move([2, 0], [2, 3]),
        ]);
        expect(retarget_moved_metadata_formula('S!$A$1:S!$A$3', -1, column, 'absolute')).toBe('S!$D$1:S!$D$3');
        // Only part of it moved: no change.
        expect(retarget_moved_metadata_formula('S!$A$1:S!$A$3', -1, only_a1, 'absolute')).toBe('S!$A$1:S!$A$3');
        expect(retarget_moved_metadata_formula('S!$A$1:$A$4', -1, column, 'absolute')).toBe('S!$A$1:$A$4');
    });

    it('reads a second qualifier named like a cell as a qualifier', () => {
        const named_like_cells = ['S1'];
        const column = compile_metadata_move_index(named_like_cells, [
            move([0, 0], [0, 4]), move([1, 0], [1, 4]), move([2, 0], [2, 4]),
        ]);
        expect(retarget_moved_metadata_formula('S1!$A$1:S1!$A$3', 0, column, 'absolute')).toBe('S1!$E$1:S1!$E$3');
        expect(retarget_moved_a1_formula('=SUM(S1!$A$1:S1!$A$3)', 0, named_like_cells, [
            move([0, 0], [0, 4]), move([1, 0], [1, 4]), move([2, 0], [2, 4]),
        ])).toBe('=SUM(S1!$E$1:S1!$E$3)');
    });

    it('reads a name ending in a combining mark outside the BMP as one name', () => {
        let reported = false;
        expect(retarget_moved_metadata_formula('Cost\u{1D185}A1', 0, a1_to_h8, 'absolute', { onStranded: () => { reported = true; } }))
            .toBe('Cost\u{1D185}A1');
        expect(reported).toBe(false);
    });

    it('checks nested range operands once, however many cuts there are', () => {
        let nested = 'S!$C$1';
        for (let depth = 0; depth < 1_280; depth += 1) nested = `(${nested}):S!$D$1`;
        const cuts = compile_metadata_move_index(sheets, Array.from({ length: 12 }, (_, order) => move([100 + order, 0], [100 + order, 1], order)));
        const started = performance.now();
        retarget_moved_metadata_formula(nested, 0, cuts, 'absolute');
        // The lexer's own reporting of nested operands is the floor here.
        expect(performance.now() - started).toBeLessThan(2_000);
    });

    it('follows chained cuts in order, on the right sheet', () => {
        const chained = compile_metadata_move_index(sheets, [
            move([0, 0], [0, 1], 1),
            move([0, 1], [0, 2], 2),
        ]);
        expect(retarget_moved_metadata_formula('S!$A$1', -1, chained, 'absolute')).toBe('S!$C$1');
        expect(retarget_moved_metadata_formula('T!$A$1', -1, chained, 'absolute')).toBe('T!$A$1');
        const quoted = compile_metadata_move_index(sheets, [move([0, 0], [1, 0], 0, 2)]);
        expect(retarget_moved_metadata_formula("'R&D'!$A$1", -1, quoted, 'absolute')).toBe("'R&D'!$A$2");
    });

    it('moves a calculated column pattern only when every data row moved together', () => {
        // Data rows 2-4 (rows 1-3); B2:B4 cut to E2:E4.
        const whole = compile_metadata_move_index(sheets, [1, 2, 3].map((row) => move([row, 1], [row, 4])));
        expect(retarget_moved_metadata_formula('B2*2+$F$1', 0, whole, 'rows-absolute', { patternRows: 3 })).toBe('E2*2+$F$1');
        // Only B2 cut: the pattern stays for the other rows.
        const one = compile_metadata_move_index(sheets, [move([1, 1], [1, 4])]);
        expect(retarget_moved_metadata_formula('B2*2', 0, one, 'rows-absolute', { patternRows: 3 })).toBe('B2*2');
        // Rows that moved by different amounts keep the pattern.
        const uneven = compile_metadata_move_index(sheets, [
            move([1, 1], [1, 4]), move([2, 1], [2, 4]), move([3, 1], [3, 5]),
        ]);
        expect(retarget_moved_metadata_formula('B2*2', 0, uneven, 'rows-absolute', { patternRows: 3 })).toBe('B2*2');
        // Unknown rows: a pattern the cut reaches is reported, not left.
        let unknown = false;
        expect(retarget_moved_metadata_formula('B2*2', 0, one, 'rows-absolute', { onStranded: () => { unknown = true; } })).toBe('B2*2');
        expect(unknown).toBe(true);
        // Rows past the sheet's end never moved.
        expect(retarget_moved_metadata_formula('B2*2', 0, whole, 'rows-absolute', { patternRows: 2_000_000 })).toBe('B2*2');
    });

    it('returns the same string when nothing moved, after bounded work', () => {
        const cuts = Array.from({ length: 5_000 }, (_, index) => move([1_000 + index, 10], [1_000 + index, 20], index));
        const index = compile_metadata_move_index(sheets, cuts);
        const before = metadata_move_lookups_for_tests();
        const text = 'S!$A$1+T!$B$2';
        for (let name = 0; name < 2_000; name += 1) {
            expect(retarget_moved_metadata_formula(text, -1, index, 'absolute')).toBe(text);
        }
        // Unrelated cuts on the same sheet cost a map lookup per token, not one per cut.
        expect(metadata_move_lookups_for_tests() - before).toBeLessThanOrEqual(2_000 * 4);
        // A whole-column pattern next to thousands of one-cell cuts on the same sheet.
        const column = compile_metadata_move_index(sheets, [
            ...Array.from({ length: 10_000 }, (_, row) => move([row + 1, 1], [row + 1, 4], 0)),
            ...cuts.map((cut) => ({ ...cut, order: cut.order + 1 })),
        ]);
        const start = metadata_move_lookups_for_tests();
        expect(retarget_moved_metadata_formula('B2*2', 0, column, 'rows-absolute', { patternRows: 10_000 })).toBe('E2*2');
        expect(metadata_move_lookups_for_tests() - start).toBeLessThanOrEqual(10);
        const chained = compile_metadata_move_index(sheets, [
            ...cuts,
            move([0, 0], [0, 1], 6_000),
            move([0, 1], [0, 2], 6_001),
        ]);
        expect(retarget_moved_metadata_formula('S!$A$1', -1, chained, 'absolute')).toBe('S!$C$1');
        // Cutting back and forth through one cell: each hop finds its next
        // gesture without rescanning the earlier ones.
        const back_and_forth = compile_metadata_move_index(sheets, Array.from({ length: 4_000 }, (_, order) =>
            order % 2 === 0 ? move([0, 0], [0, 1], order) : move([0, 1], [0, 0], order)));
        const hops = metadata_move_lookups_for_tests();
        expect(retarget_moved_metadata_formula('S!$A$1', -1, back_and_forth, 'absolute')).toBe('S!$A$1');
        expect(metadata_move_lookups_for_tests() - hops).toBeLessThanOrEqual(4_001);
    });
});
