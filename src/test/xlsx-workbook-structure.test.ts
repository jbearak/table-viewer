import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import CFB from 'cfb';
import {
    iter_worksheet_elements,
    MAX_STYLE_ELEMENTS,
    parse_styles,
    shared_string_allowance,
    parse_workbook_xml,
    parse_xlsx,
    parse_xlsx_streaming,
    worksheet_part_paths,
} from '../parse-xlsx';
import { write_xlsx_cell_edits } from '../xlsx-package';
import { ZipPackage } from '../zip-package';
import { MAX_WORKBOOK_CELLS } from '../spreadsheet-safety';
import {
    MAX_SHARED_FORMULA_EXPANSION_CHARACTERS,
    shared_formula_expansion,
} from '../shared-formula-budget';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const WORKSHEET_TYPE = `${REL}/worksheet`;

function worksheet(marker: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>`
        + `<worksheet xmlns="${MAIN}"><sheetData>`
        + `<row r="1"><c r="A1" t="inlineStr"><is><t>${marker}</t></is></c></row>`
        + `</sheetData></worksheet>`;
}

interface BookOptions {
    /** The `<sheet>` elements (and anything else) inside `<sheets>`. */
    readonly sheets: string;
    /** `<Relationship>` elements of xl/_rels/workbook.xml.rels. */
    readonly rels: string;
    readonly parts?: Readonly<Record<string, string>>;
    /** Replaces the whole workbook.xml when given. */
    readonly workbook?: string;
}

function book(options: BookOptions): Uint8Array {
    const file = CFB.utils.cfb_new();
    const add = (path: string, text: string) => CFB.utils.cfb_add(file, path, Buffer.from(text, 'utf8'));
    add('/[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?>'
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        + '</Types>');
    add('/_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${PKG}">`
        + `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    add('/xl/workbook.xml', options.workbook ?? `<?xml version="1.0" encoding="UTF-8"?>`
        + `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${options.sheets}</sheets></workbook>`);
    add('/xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?>`
        + `<Relationships xmlns="${PKG}">${options.rels}</Relationships>`);
    const parts = options.parts ?? {
        'xl/worksheets/sheet1.xml': worksheet('one'),
        'xl/worksheets/sheet2.xml': worksheet('two'),
    };
    for (const [path, text] of Object.entries(parts)) add(`/${path}`, text);
    return new Uint8Array(CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true }) as ArrayBuffer);
}

const TWO_RELS = `<Relationship Id="rId1" Type="${WORKSHEET_TYPE}" Target="worksheets/sheet1.xml"/>`
    + `<Relationship Id="rId2" Type="${WORKSHEET_TYPE}" Target="worksheets/sheet2.xml"/>`;

function part_text(bytes: Uint8Array, path: string): string {
    return new TextDecoder().decode(ZipPackage.open(bytes).read(path)!);
}

/** Every entry point that numbers worksheets must refuse the same file. */
async function expect_refused(bytes: Uint8Array, message: RegExp): Promise<void> {
    await expect(parse_xlsx(bytes)).rejects.toThrow(message);
    await expect(parse_xlsx_streaming(bytes)).rejects.toThrow(message);
    expect(() => worksheet_part_paths(bytes)).toThrow(message);
    expect(() => write_xlsx_cell_edits(bytes, 0, [{ row: 0, col: 0, value: 'MARK' }]))
        .toThrow(message);
}

describe('workbook structure: aliased worksheet parts', () => {
    it('refuses two sheets that share one relationship id', async () => {
        // 64 such sheets over one 250 MiB part inflated it 64 times on load, and an
        // edit to either sheet silently discarded the other's on save.
        const bytes = book({
            sheets: `<sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId1"/>`,
            rels: TWO_RELS,
        });
        await expect_refused(bytes, /same worksheet part/);
    });

    it('refuses two relationships whose targets name one part, case and dot segments aside', async () => {
        const bytes = book({
            sheets: `<sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId2"/>`,
            rels: `<Relationship Id="rId1" Type="${WORKSHEET_TYPE}" Target="worksheets/sheet1.xml"/>`
                + `<Relationship Id="rId2" Type="${WORKSHEET_TYPE}" Target="/XL/./Worksheets/Sheet1.xml"/>`,
        });
        await expect_refused(bytes, /same worksheet part/);
    });
});

describe('workbook structure: duplicate sheet names', () => {
    it('refuses sheet names that differ only in case', async () => {
        const bytes = book({
            sheets: `<sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="DATA" sheetId="2" r:id="rId2"/>`,
            rels: TWO_RELS,
        });
        await expect_refused(bytes, /two sheets named/);
    });

    it('refuses names that collide only beyond ASCII', async () => {
        const bytes = book({
            sheets: `<sheet name="ΟΣ" sheetId="1" r:id="rId1"/><sheet name="οσ" sheetId="2" r:id="rId2"/>`,
            rels: TWO_RELS,
        });
        await expect_refused(bytes, /two sheets named/);
    });
});

describe('workbook structure: <sheet> markup that is not live', () => {
    for (const [label, ghost] of [
        ['comment', `<!-- <sheet name="Ghost" sheetId="9" r:id="rId2"/> -->`],
        ['CDATA section', `<![CDATA[<sheet name="Ghost" sheetId="9" r:id="rId2"/>]]>`],
        ['processing instruction', `<?vendor <sheet name="Ghost" sheetId="9" r:id="rId2"/> ?>`],
    ] as const) {
        it(`ignores a <sheet> inside a ${label}`, async () => {
            const bytes = book({
                sheets: `${ghost}<sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId2"/>`,
                rels: TWO_RELS,
            });
            const { data } = await parse_xlsx(bytes);
            expect(data.sheets.map((sheet) => sheet.name)).toEqual(['A', 'B']);
            expect(worksheet_part_paths(bytes)).toEqual([
                'xl/worksheets/sheet1.xml',
                'xl/worksheets/sheet2.xml',
            ]);
        });
    }

    it('ignores a commented-out workbookPr date1904', () => {
        const xml = `<workbook xmlns="${MAIN}"><!-- <workbookPr date1904="1"/> --><sheets/></workbook>`;
        expect(parse_workbook_xml(xml).datemode).toBe(0);
    });
});

describe('workbook structure: relationship id by namespace', () => {
    it('reads the id under the prefix bound to the relationships namespace, not a rebound r:', async () => {
        // `r:` here names some other namespace; the real id is under `rel:`. Read
        // literally, sheet A pointed at sheet2.xml and an edit to A landed in B.
        const bytes = book({
            sheets: `<sheet name="A" sheetId="1" r:id="rId2" xmlns:r="urn:other" rel:id="rId1" xmlns:rel="${REL}"/>`
                + `<sheet name="B" sheetId="2" r:id="rId2"/>`,
            rels: TWO_RELS,
        });
        expect(worksheet_part_paths(bytes)).toEqual([
            'xl/worksheets/sheet1.xml',
            'xl/worksheets/sheet2.xml',
        ]);
        const { data } = await parse_xlsx(bytes);
        expect(data.sheets[0].rows[0][0]!.raw).toBe('one');
        const out = write_xlsx_cell_edits(bytes, 0, [{ row: 0, col: 0, value: 'MARK' }]);
        expect(part_text(out, 'xl/worksheets/sheet1.xml')).toContain('MARK');
        expect(part_text(out, 'xl/worksheets/sheet2.xml')).not.toContain('MARK');
    });

    it('reads an id under any prefix bound to the relationships namespace', async () => {
        const bytes = book({
            sheets: `<sheet name="A" sheetId="1" rel:id="rId1" xmlns:rel="${REL}"/>`
                + `<sheet name="B" sheetId="2" r:id="rId2"/>`,
            rels: TWO_RELS,
        });
        const { data } = await parse_xlsx(bytes);
        expect(data.sheets.map((sheet) => sheet.rows[0][0]!.raw)).toEqual(['one', 'two']);
    });

    it('refuses a workbook part written with prefixed SpreadsheetML elements', async () => {
        const bytes = book({
            sheets: '',
            rels: TWO_RELS,
            workbook: `<x:workbook xmlns:x="${MAIN}" xmlns:r="${REL}"><x:sheets>`
                + `<x:sheet name="A" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>`,
        });
        await expect(parse_xlsx(bytes)).rejects.toThrow(/namespace prefix/);
        expect(() => worksheet_part_paths(bytes)).toThrow(/namespace prefix/);
    });

    it('refuses a shared-strings part written with prefixed elements rather than show blanks', async () => {
        const bytes = book({
            sheets: `<sheet name="A" sheetId="1" r:id="rId1"/>`,
            rels: `<Relationship Id="rId1" Type="${WORKSHEET_TYPE}" Target="worksheets/sheet1.xml"/>`,
            parts: {
                'xl/worksheets/sheet1.xml': `<worksheet xmlns="${MAIN}"><sheetData>`
                    + `<row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>`,
                'xl/sharedStrings.xml': `<x:sst xmlns:x="${MAIN}" count="1" uniqueCount="1">`
                    + `<x:si><x:t>hello</x:t></x:si></x:sst>`,
            },
        });
        await expect(parse_xlsx(bytes)).rejects.toThrow(/namespace prefix/);
    });
});

describe('workbook structure: external worksheet relationships', () => {
    it('does not treat a TargetMode="External" worksheet relationship as a package part', async () => {
        const bytes = book({
            sheets: `<sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId2"/>`,
            rels: `<Relationship Id="rId1" Type="${WORKSHEET_TYPE}" Target="worksheets/sheet1.xml"/>`
                + `<Relationship Id="rId2" Type="${WORKSHEET_TYPE}" Target="/xl/worksheets/sheet2.xml" TargetMode="External"/>`,
        });
        const { data } = await parse_xlsx(bytes);
        expect(data.sheets.map((sheet) => sheet.name)).toEqual(['A']);
        expect(worksheet_part_paths(bytes)).toEqual(['xl/worksheets/sheet1.xml']);
    });
});

describe('workbook structure: styles markup that is not live', () => {
    const live = '<numFmts count="1"><numFmt numFmtId="164" formatCode="0.000"/></numFmts>'
        + '<fonts count="1"><font><b/></font></fonts>'
        + '<cellXfs count="2"><xf numFmtId="0" fontId="0"/><xf numFmtId="164" fontId="0"/></cellXfs>';

    for (const [label, wrap] of [
        ['comment', (text: string) => `<!-- ${text} -->`],
        ['CDATA section', (text: string) => `<![CDATA[${text}]]>`],
        ['processing instruction', (text: string) => `<?vendor ${text} ?>`],
    ] as const) {
        it(`ignores numFmts, fonts and cellXfs inside a ${label}`, () => {
            const ghost = wrap('<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>'
                + '<fonts count="1"><font><i/></font></fonts>'
                + '<cellXfs count="1"><xf numFmtId="14" fontId="0"/></cellXfs>');
            const styles = parse_styles(`<styleSheet xmlns="${MAIN}">${ghost}${live}</styleSheet>`);
            expect(styles.format_map.get(164)).toBe('0.000');
            expect(styles.xfs).toEqual([
                { font_index: 0, format_index: 0 },
                { font_index: 0, format_index: 164 },
            ]);
            expect(styles.fonts).toEqual([{ bold: true, italic: false }]);
        });
    }

    it('ignores a commented entry inside a live section', () => {
        const styles = parse_styles(`<styleSheet xmlns="${MAIN}">`
            + '<numFmts count="1"><numFmt numFmtId="164" formatCode="0.000"/>'
            + '<!-- <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/> --></numFmts>'
            + '<cellXfs count="1"><!-- <xf numFmtId="14"/> --><xf numFmtId="164"/></cellXfs>'
            + '</styleSheet>');
        expect(styles.format_map.get(164)).toBe('0.000');
        expect(styles.xfs).toEqual([{ font_index: 0, format_index: 164 }]);
    });
});

describe('worksheet element scan cost', () => {
    it('searches for a missing close tag once, not once per unclosed element', () => {
        // An unclosed `<mergeCells>` repeated through a part rescanned to its end for
        // each one: 696 KB took 9.4 s.
        const searches = (count: number) => {
            const xml = Buffer.from(`<worksheet>${'<mergeCells>'.repeat(count)}</worksheet>`);
            const diagnostics = { close_searches: 0 };
            let seen = 0;
            iter_worksheet_elements(xml, 'mergeCells', () => { seen += 1; }, diagnostics);
            expect(seen).toBe(0);
            return diagnostics.close_searches;
        };
        expect(searches(1_000)).toBe(1);
        expect(searches(4_000)).toBe(1);
    });
});

describe('element counts against what the file can hold', () => {
    function sst_book(items: number): Uint8Array {
        return book({
            sheets: `<sheet name="A" sheetId="1" r:id="rId1"/>`,
            rels: `<Relationship Id="rId1" Type="${WORKSHEET_TYPE}" Target="worksheets/sheet1.xml"/>`,
            parts: {
                'xl/worksheets/sheet1.xml': worksheet('one'),
                'xl/sharedStrings.xml': `<sst xmlns="${MAIN}">${'<si/>'.repeat(items)}</sst>`,
            },
        });
    }

    it('refuses more shared strings than a part its compressed size can hold', async () => {
        // A few KB of deflated `<si/>` claiming over a million strings.
        const bytes = sst_book(shared_string_allowance(0) + 1);
        expect(ZipPackage.open(bytes).compressed_size('xl/sharedStrings.xml')!).toBeLessThan(1 << 20);
        await expect(parse_xlsx(bytes)).rejects.toThrow(/shared strings list more than/);
    });

    it('still reads a part at the allowance', async () => {
        const { data } = await parse_xlsx(sst_book(1_000));
        expect(data.sheets[0].rows[0][0]!.raw).toBe('one');
    });

    it('scales the allowance with compressed size, capped by the cell limit', () => {
        expect(shared_string_allowance(0)).toBe(1 << 20);
        expect(shared_string_allowance(5_000_000)).toBe(5_000_000);
        expect(shared_string_allowance(Number.MAX_SAFE_INTEGER)).toBe(MAX_WORKBOOK_CELLS);
    });

    for (const [what, section] of [
        ['cell formats', (n: number) => `<cellXfs>${'<xf/>'.repeat(n)}</cellXfs>`],
        ['fonts', (n: number) => `<fonts>${'<font/>'.repeat(n)}</fonts>`],
        ['number formats', (n: number) => `<numFmts>${'<numFmt numFmtId="164" formatCode="0"/>'.repeat(n)}</numFmts>`],
    ] as const) {
        it(`refuses more ${what} than Excel allows`, () => {
            const styles = (n: number) => `<styleSheet xmlns="${MAIN}">${section(n)}</styleSheet>`;
            expect(() => parse_styles(styles(MAX_STYLE_ELEMENTS))).not.toThrow();
            expect(() => parse_styles(styles(MAX_STYLE_ELEMENTS + 1)))
                .toThrow(new RegExp(`more than [\\d,]+ ${what}`));
        });
    }
});

describe('shared formula follower expansion', () => {
    function shared_book(master_text: string, followers: number): Uint8Array {
        const rows = [`<row r="1"><c r="A1"><f t="shared" ref="A1:A${followers + 1}" si="0">${master_text}</f><v>1</v></c>`
            + `<c r="B1"><v>1</v></c></row>`];
        for (let r = 2; r <= followers + 1; r += 1) {
            rows.push(`<row r="${r}"><c r="A${r}"><f t="shared" si="0"/><v>1</v></c></row>`);
        }
        return book({
            sheets: `<sheet name="A" sheetId="1" r:id="rId1"/>`,
            rels: `<Relationship Id="rId1" Type="${WORKSHEET_TYPE}" Target="worksheets/sheet1.xml"/>`,
            parts: {
                'xl/worksheets/sheet1.xml': `<worksheet xmlns="${MAIN}"><sheetData>${rows.join('')}</sheetData></worksheet>`,
            },
        });
    }

    // A long string literal keeps the per-follower reference count at one, so the
    // existing reference budget never trips: only the text length does.
    const long_master = `"${'a'.repeat(8_000)}"&amp;B1`;

    it('refuses before translating when master length × followers is too large', async () => {
        const followers = Math.ceil(MAX_SHARED_FORMULA_EXPANSION_CHARACTERS / 8_000) + 1;
        const bytes = shared_book(long_master, followers);
        await expect(parse_xlsx(bytes)).rejects.toThrow(/expand to too much formula text/);
        await expect(parse_xlsx_streaming(bytes)).rejects.toThrow(/expand to too much formula text/);
        // The writer translates the same followers to plan recalculation.
        expect(() => write_xlsx_cell_edits(bytes, 0, [{ row: 0, col: 1, value: '2' }]))
            .toThrow(/expand to too much formula text/);
    });

    it('still reads ordinary shared formulas', async () => {
        const { data } = await parse_xlsx(shared_book('B1*2', 50));
        expect(data.sheets[0].rows[50][0]!.formula).toBe('=B51*2');
    });

    it('counts the expansion as master length times followers', () => {
        expect(shared_formula_expansion([
            { type: 'shared', reference: 'A1:A3', sharedIndex: '0', text: 'B1*2' },
            { type: 'shared', reference: null, sharedIndex: '0', text: '' },
            { type: 'shared', reference: null, sharedIndex: '0', text: '' },
            { type: 'shared', reference: null, sharedIndex: '9', text: '' },
        ])).toBe(8);
    });
});

describe('style and workbook section lookup cost', () => {
    it('finds a live section after many near-miss openers in one pass', () => {
        // `find_element_section` rebuilt its comment ranges for every `<cellXfsX`
        // candidate: 8,000 of them took 0.9 s, so 40,000 would take ~25 s and fail
        // this test by its timeout alone. One pass takes milliseconds.
        const misses = '<cellXfsX/>'.repeat(40_000);
        const styles = parse_styles(`<styleSheet xmlns="${MAIN}">${misses}`
            + '<cellXfs count="1"><xf numFmtId="14"/></cellXfs></styleSheet>');
        expect(styles.xfs).toEqual([{ font_index: 0, format_index: 14 }]);
        const sheets = parse_workbook_xml(`<workbook xmlns="${MAIN}" xmlns:r="${REL}">`
            + `${'<sheetsX/>'.repeat(40_000)}<sheets><sheet name="A" sheetId="1" r:id="rId1"/></sheets></workbook>`).sheets;
        expect(sheets.map((sheet) => sheet.rId)).toEqual(['rId1']);
    });
});

describe('writer style tables index live markup only', () => {
    it('takes a rich run base font from the live font, not a commented one before it', () => {
        // The writer's font list for run bases was comment-blind while
        // `parse_styles` is not, so font 0 was the commented `Ghost` to one side
        // and the live `Calibri` to the other.
        const file = CFB.read(readFileSync('src/test/fixtures/formatted.xlsx'), { type: 'buffer' });
        const entry = CFB.find(file, '/xl/styles.xml')!;
        const styles = Buffer.from(entry.content as Uint8Array).toString('utf8');
        const patched = styles.replace(
            '<fonts count="1" x14ac:knownFonts="1">',
            '<fonts count="1" x14ac:knownFonts="1"><!-- <font><name val="Ghost"/></font> -->',
        );
        expect(patched).not.toBe(styles);
        entry.content = Buffer.from(patched, 'utf8');
        entry.size = entry.content.length;
        const raw = new Uint8Array(CFB.write(file, { type: 'buffer', fileType: 'zip' }) as ArrayBuffer);
        const out = write_xlsx_cell_edits(raw, 0, [{
            row: 0, col: 0, value: 'plain bold',
            runs: [{ text: 'plain ' }, { text: 'bold', style: { bold: true } }],
        }]);
        const sheet = part_text(out, 'xl/worksheets/sheet1.xml');
        expect(sheet).toContain('<rFont val="Calibri"/>');
        expect(sheet).not.toContain('Ghost');
    });
});
