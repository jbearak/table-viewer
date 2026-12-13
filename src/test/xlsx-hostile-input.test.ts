// Hostile or malformed workbook parts: scan cost, element caps, reference
// casing, package references, part encodings, and table headers.
import { describe, expect, it, vi } from 'vitest';
import CFB from 'cfb';
import { build_fixture_xlsx, cell } from './helpers/xlsx-structure-fixture';
import { remove_formula_cached_values } from '../xlsx-cell-write';
import { scan_xlsx_structural_support } from '../xlsx-structural-support';
import { create_xlsx_append_style_dependency_fingerprinter, write_xlsx_workbook_cell_edits, type XlsxWorksheetCellEdits } from '../xlsx-package';
import { MAX_STYLE_ELEMENTS, parse_workbook_xml, parse_xlsx } from '../parse-xlsx';
import { MAX_SHEET_MERGES, MAX_WORKBOOK_SHEETS } from '../spreadsheet-safety';
import { scan_worksheet_hyperlinks } from '../xlsx-hyperlink-write';
import { restructure_worksheet, WorksheetStructureRefusalError } from '../ooxml-surgery/worksheet-structure';
import { insert_rows, source_column_layout, source_row_layout } from '../worksheet-layout';
import { ZipPackage } from '../zip-package';
import { MAX_PART_RELATIONSHIPS, parse_relationships } from '../ooxml-relationships';

const ROWS = `<row r="1">${cell('A1', 'name')}${cell('B1', 1)}</row>`
    + `<row r="2">${cell('A2', 2)}${cell('B2', 3)}</row>`;

function workbook(body: string): Uint8Array {
    return build_fixture_xlsx({ sheets: [{ name: 'S', body }] });
}

/** Replace (or add) whole parts of a package. */
function with_parts(raw: Uint8Array, parts: Record<string, string | Uint8Array | null>): Uint8Array {
    const file = CFB.read(raw, { type: 'buffer' });
    for (const [path, content] of Object.entries(parts)) {
        const existing = CFB.find(file, path);
        if (content === null) {
            if (existing) CFB.utils.cfb_del(file, path);
            continue;
        }
        const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
        if (existing) {
            existing.content = bytes;
            existing.size = bytes.length;
        } else {
            CFB.utils.cfb_add(file, path, bytes);
        }
    }
    const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
    return new Uint8Array(written as ArrayBufferLike);
}

function part_text(raw: Uint8Array, path: string): string | null {
    const entry = CFB.find(CFB.read(raw, { type: 'buffer' }), path);
    return entry?.content ? Buffer.from(entry.content as Uint8Array).toString('utf8') : null;
}

function part_bytes(raw: Uint8Array, path: string): Buffer | null {
    const entry = CFB.find(CFB.read(raw, { type: 'buffer' }), path);
    return entry?.content ? Buffer.from(entry.content as Uint8Array) : null;
}

function save(raw: Uint8Array, worksheets: XlsxWorksheetCellEdits[]): Uint8Array {
    return write_xlsx_workbook_cell_edits(raw, worksheets);
}

function fastest_ms(run: () => unknown, repeats = 3): number {
    let best = Infinity;
    for (let i = 0; i < repeats; i++) {
        const start = performance.now();
        run();
        best = Math.min(best, performance.now() - start);
    }
    return best;
}

/**
 * Time at n and 8n, after a warm-up. Linear work grows about 8x, quadratic
 * about 64x; the bound sits well between them, and a floor on the small
 * size keeps a sub-millisecond baseline from turning noise into a ratio.
 */
function expect_linear(build: (n: number) => () => unknown, n: number): void {
    const small = build(n);
    const large = build(8 * n);
    small();
    large();
    const ratio = fastest_ms(large) / Math.max(fastest_ms(small), 2);
    expect(ratio).toBeLessThan(24);
}

describe('quadratic scans over malformed worksheets', () => {
    it('end tags followed by junk rather than > do not rescan the rest of the part', () => {
        expect_linear((n) => {
            const raw = workbook(`<sheetData><row r="1"><c r="A1"><v>1</v>${'</c '.repeat(n)}</c></row></sheetData>`);
            return () => {
                scan_xlsx_structural_support(raw);
                save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: 'x' }] }]);
            };
        }, 4000);
    });

    it('runs of < with no tag name are scanned once', () => {
        expect_linear((n) => {
            const raw = workbook(`<sheetData>${ROWS}<row r="4"><c r="A4"><v>1</v></c>${'<a'.repeat(n)}</row></sheetData>`);
            return () => {
                scan_xlsx_structural_support(raw);
                save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: 'x' }] }]);
            };
        }, 4000);
    });

    it('unclosed <f> openers are scanned once', () => {
        expect_linear((n) => {
            const raw = workbook(`<sheetData><row r="1"><c r="A1"><v>1</v></c>${'<f a="1">'.repeat(n)}</row></sheetData>`);
            return () => scan_xlsx_structural_support(raw);
        }, 3000);
    });

    it('unclosed prefixed <f> openers are scanned once, under one prefix or many', () => {
        const opener = (i: number): string => `<x:f xmlns:x="${MAIN}">`.replace(/x(?=:f|=)/g, `p${i}`);
        for (const many of [false, true]) {
            expect_linear((n) => {
                const openers = Array.from({ length: n }, (_, i) => opener(many ? i : 0)).join('');
                const raw = workbook(`<sheetData><row r="1"><c r="A1"><v>1</v></c>${openers}</row></sheetData>`);
                return () => scan_xlsx_structural_support(raw);
            }, 1000);
        }
        const unclosed = workbook(`<sheetData><row r="1"><c r="A1">${opener(0)}1<v>1</v></c></row></sheetData>`);
        expect(scan_xlsx_structural_support(unclosed).map((sheet) => sheet.rows.supported)).toEqual([false]);
    });

    it('nested <f> elements are scanned once', () => {
        expect_linear((n) => {
            const raw = workbook(`<sheetData><row r="1"><c r="A1">${'<f>'.repeat(n)}1${'</f>'.repeat(n)}<v>1</v></c></row></sheetData>`);
            return () => scan_xlsx_structural_support(raw);
        }, 2000);
    });

    it('an empty xmlns: attribute does not stand in for the default namespace', () => {
        const rels = '<Relationships xmlns:="urn:x" xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + '<Relationship Id="r1" Type="t" Target="x.xml"/></Relationships>';
        expect([...parse_relationships(rels).keys()]).toEqual(['r1']);
    });

    it('formulas in one cell read the owning cell tag once, prefixed or not', () => {
        for (const prefix of ['', 'x:']) {
            const xmlns = prefix === '' ? '' : ` xmlns:x="${MAIN}"`;
            expect_linear((n) => {
                const padding = Array.from({ length: n }, (_, i) => ` a${i}="1"`).join('');
                const raw = workbook(`<sheetData${xmlns}><row r="1"><${prefix}c r="A1"${padding}>${`<${prefix}f/>`.repeat(n)}<${prefix}v>1</${prefix}v></${prefix}c></row></sheetData>`);
                return () => scan_xlsx_structural_support(raw);
            }, 600);
        }
    });

    it('relationships inheriting the root namespace read the root tag once, under one prefix or many', () => {
        const ns = 'http://schemas.openxmlformats.org/package/2006/relationships';
        for (const many of [false, true]) {
            expect_linear((n) => {
                const prefix = (i: number): string => many ? `p${i}:` : '';
                const declarations = many
                    ? Array.from({ length: n }, (_, i) => ` xmlns:p${i}="${ns}"`).join('')
                    : Array.from({ length: n }, (_, i) => ` a${i}="1"`).join('');
                const rels = `<Relationships${declarations} xmlns="${ns}">${Array.from({ length: n }, (_, i) =>
                    `<${prefix(i)}Relationship Id="r${i}" Type="t" Target="x${i}.xml"/>`).join('')}</Relationships>`;
                return () => expect(parse_relationships(rels).size).toBe(n);
            }, 1000);
        }
    });

    it('worksheet children inheriting root namespaces read the root tag once', () => {
        expect_linear((n) => {
            const decls = Array.from({ length: n }, (_, i) => ` xmlns:p${i}="urn:x${i}"`).join('');
            const children = Array.from({ length: n }, (_, i) => `<p${i}:ext/>`).join('');
            const raw = with_parts(workbook(''), {
                '/xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"${decls}><sheetData>${ROWS}</sheetData>${children}</worksheet>`,
            });
            return () => expect(scan_xlsx_structural_support(raw)[0].rows.supported).toBe(false);
        }, 1000);
    });

    it('a formula nested in another refuses structural edits on every sheet', () => {
        const raw = build_fixture_xlsx({ sheets: [
            { name: 'S', body: `<sheetData><row r="1"><c r="A1"><f>T!<f>A1</f></f><v>1</v></c></row></sheetData>` },
            { name: 'T', body: `<sheetData>${ROWS}</sheetData>` },
        ] });
        const support = scan_xlsx_structural_support(raw);
        expect(support.map((sheet) => sheet.rows.supported)).toEqual([false, false]);
    });

    it('hyperlink namespace bindings are read once per scan', () => {
        expect_linear((n) => {
            const decls = Array.from({ length: n }, (_, i) => ` xmlns:p${i}="u"`).join('');
            const raw = with_parts(workbook(''), {
                '/xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"${decls}><sheetData>${ROWS}</sheetData><hyperlinks>${
    '<hyperlink ref="A1" location="S!A1"/>'.repeat(n)}</hyperlinks></worksheet>`,
            });
            return () => {
                save(raw, [{ sheetIndex: 0, edits: [], link_edits: [{ row: 0, col: 1, link: { kind: 'external', target: 'https://example.com/' } }] }]);
            };
        }, 200);
    });
});

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

function sheet_xml(body: string): Buffer {
    return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN}">${body}</worksheet>`, 'utf8');
}

function restructure(xml: Uint8Array): unknown {
    const row_layout = insert_rows(source_row_layout(1, 2), { kind: 'source', sourceRow: 1 } as never, 'after', ['p1' as never]);
    if (!row_layout.ok) throw new Error('layout');
    return restructure_worksheet({
        worksheet_xml: xml,
        layout: { bodyStart: 1, rowLayout: row_layout.layout, columnLayout: source_column_layout(2) },
        inserted_row_formats: new Map([['p1' as never, { cellStyleIndexes: [null, null] }]]),
        appended_row_formats: [],
        inserted_column_formats: new Map(),
    } as never);
}

describe('element counts past what a sheet can hold', () => {
    const links = (n: number): string => `<sheetData>${ROWS}</sheetData><hyperlinks>${
        '<hyperlink ref="A1" location="S!A1"/>'.repeat(n)}</hyperlinks>`;

    it('reads up to 65,530 hyperlinks and refuses more', () => {
        expect(scan_worksheet_hyperlinks(sheet_xml(links(65_530)))).toHaveLength(65_530);
        expect(() => scan_worksheet_hyperlinks(sheet_xml(links(65_531)))).toThrow(/more than 65,530 <hyperlink>/);
    });

    it('refuses to open a workbook past the hyperlink limit', async () => {
        await expect(parse_xlsx(workbook(links(65_531)))).rejects.toThrow(/more than 65,530 <hyperlink>/);
    });

    it('reads a .rels part up to the relationship cap and refuses more', () => {
        const rels = (n: number): string => '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + Array.from({ length: n }, (_, i) => `<Relationship Id="r${i}" Type="t" Target="x${i}.xml"/>`).join('')
            + '</Relationships>';
        expect(parse_relationships(rels(MAX_PART_RELATIONSHIPS)).size).toBe(MAX_PART_RELATIONSHIPS);
        expect(() => parse_relationships(rels(MAX_PART_RELATIONSHIPS + 1))).toThrow(/more than 131,072 relationships/);
        // Non-relationship children count too: each is a span the scan keeps.
        expect(() => parse_relationships(rels(MAX_PART_RELATIONSHIPS).replace('</Relationships>', '<x/></Relationships>')))
            .toThrow(/more than 131,072 relationships/);
    });

    it('refuses to open a workbook whose sheet .rels is past the relationship cap', async () => {
        const raw = with_parts(workbook(`<sheetData>${ROWS}</sheetData>`), {
            '/xl/worksheets/_rels/sheet1.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                + '<Relationship Id="r" Type="t" Target="x.xml"/>'.repeat(MAX_PART_RELATIONSHIPS + 1) + '</Relationships>',
        });
        await expect(parse_xlsx(raw)).rejects.toThrow(/more than 131,072 relationships/);
    });

    it('opens a sheet at the hyperlink limit with a relationship per link', async () => {
        const n = 65_530;
        const sheet_links = `<sheetData>${ROWS}</sheetData><hyperlinks>${Array.from({ length: n }, (_, i) =>
            `<hyperlink ref="A1" r:id="rL${i}"/>`).join('')}</hyperlinks>`;
        const raw = with_parts(build_fixture_xlsx({ sheets: [{ name: 'S', body: sheet_links }] }), {
            '/xl/worksheets/_rels/sheet1.xml.rels': '<?xml version="1.0" encoding="UTF-8"?>'
                + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                + Array.from({ length: n }, (_, i) => '<Relationship Id="rL' + i + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"'
                    + ` Target="https://example.com/${i}" TargetMode="External"/>`).join('')
                + '</Relationships>',
        });
        const cell = (await parse_xlsx(raw)).data.sheets[0].rows[0][0] as { hyperlink?: unknown };
        expect(cell.hyperlink).toEqual({ kind: 'external', target: `https://example.com/${n - 1}` });
    });

    it('restructures up to 16,384 <col> elements and refuses more', () => {
        const cols = (n: number): string => `<cols>${'<col min="1" max="1" width="9"/>'.repeat(n)}</cols><sheetData>${ROWS}</sheetData>`;
        expect(() => restructure(sheet_xml(cols(16_384)))).not.toThrow();
        expect(() => restructure(sheet_xml(cols(16_385)))).toThrow(WorksheetStructureRefusalError);
        expect(() => restructure(sheet_xml(cols(16_385)))).toThrow(/more than 16,384 <col>/);
    });

    it('the reader stops at the merge cap while enumerating, as the writer does, before allocating ranges', async () => {
        // Unreadable refs allocate nothing but still count, so only a count
        // taken during enumeration refuses this; duplicates of one readable
        // ref used to allocate a range each before the cap was checked.
        const merges = (n: number, ref: string): Uint8Array =>
            workbook(`<sheetData>${ROWS}</sheetData><mergeCells count="${n}">${`<mergeCell ref="${ref}"/>`.repeat(n)}</mergeCells>`);
        await expect(parse_xlsx(merges(MAX_SHEET_MERGES + 1, 'bad'))).rejects.toThrow(/more than 10,000 <mergeCell>/);
        expect(() => save(merges(MAX_SHEET_MERGES + 1, 'bad'), [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: 'x' }] }]))
            .toThrow(/more than 10,000 <mergeCell>/);
        await expect(parse_xlsx(merges(MAX_SHEET_MERGES, 'C5:D6'))).resolves.toBeDefined();
    });

    it('enforces the merge cap in the structural scan, restructure, and save', () => {
        const merges = (n: number): string => `<sheetData>${ROWS}</sheetData><mergeCells>${
            Array.from({ length: n }, (_, i) => `<mergeCell ref="D${i + 1}:E${i + 1}"/>`).join('')}</mergeCells>`;
        const at_cap = workbook(merges(10_000));
        const over = workbook(merges(10_001));
        expect(scan_xlsx_structural_support(at_cap)).toHaveLength(1);
        expect(() => scan_xlsx_structural_support(over)).toThrow(/more than 10,000 <mergeCell>/);
        expect(() => restructure(sheet_xml(merges(10_000)))).not.toThrow();
        expect(() => restructure(sheet_xml(merges(10_001)))).toThrow(/more than 10,000 <mergeCell>/);
        const edit = [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: 'x' }] }];
        expect(() => save(at_cap, edit)).not.toThrow();
        expect(() => save(over, edit)).toThrow(/more than 10,000 <mergeCell>/);
    });
});

describe('exact duplicate merges', () => {
    it('neither refuses nor multiplies them on a structural save', () => {
        const body = `<sheetData>${ROWS}</sheetData><mergeCells count="2"><mergeCell ref="C1:D1"/><mergeCell ref="C1:D1"/></mergeCells>`;
        expect(scan_xlsx_structural_support(workbook(body))[0].rows.supported).toBe(true);
        const result = restructure(sheet_xml(body)) as { worksheet_xml: Uint8Array };
        const text = Buffer.from(result.worksheet_xml).toString('utf8');
        expect(text.match(/<mergeCell /g)).toHaveLength(2);
    });
});

describe('lowercase cell references', () => {
    it('refuses an edit to a follower of a lowercase merge', () => {
        const raw = workbook(`<sheetData>${ROWS}</sheetData><mergeCells count="1"><mergeCell ref="a1:b1"/></mergeCells>`);
        expect(() => save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: 'x' }] }]))
            .toThrow(/covered by a merged cell/);
        expect(() => save(raw, [{ sheetIndex: 0, edits: [{ row: 1, col: 1, value: 'x' }] }])).not.toThrow();
    });

    it('shows a lowercase merge in the grid, as the writer enforces it', async () => {
        const raw = workbook(`<sheetData>${ROWS}</sheetData><mergeCells count="1"><mergeCell ref="a1:b1"/></mergeCells>`);
        const parsed = await parse_xlsx(raw);
        expect(parsed.data.sheets[0].merges).toEqual([{ startRow: 0, startCol: 0, endRow: 0, endCol: 1 }]);
    });

    it('refuses an edit to a follower of a lowercase array formula', () => {
        const raw = workbook(`<sheetData><row r="1">${cell('A1', 1)}<c r="B1"><f t="array" ref="b1:b2">A1:A2*2</f><v>2</v></c></row>`
            + `<row r="2">${cell('A2', 2)}${cell('B2', 4)}</row></sheetData>`);
        expect(() => save(raw, [{ sheetIndex: 0, edits: [{ row: 1, col: 1, value: '5' }] }])).toThrow(/array formula/);
    });

    it('reads, replaces, and clears a lowercase hyperlink ref without duplicating it', async () => {
        const raw = build_fixture_xlsx({ sheets: [{
            name: 'S',
            body: `<sheetData>${ROWS}<row r="3">${cell('C3', 'link')}</row></sheetData><hyperlinks><hyperlink ref="c3" r:id="rId1"/></hyperlinks>`,
            relationships: [{ id: 'rId1', type: 'hyperlink', target: 'https://old.example/', external: true }],
        }] });
        const parsed = await parse_xlsx(raw);
        expect(JSON.stringify(parsed.data.sheets[0])).toContain('https://old.example/');
        const replaced = save(raw, [{ sheetIndex: 0, edits: [], link_edits: [{ row: 2, col: 2, link: { kind: 'external', target: 'https://new.example/' } }] }]);
        const sheet = part_text(replaced, '/xl/worksheets/sheet1.xml')!;
        expect(sheet.match(/<hyperlink /g)).toHaveLength(1);
        expect(part_text(replaced, '/xl/worksheets/_rels/sheet1.xml.rels')).not.toContain('old.example');
        const cleared = save(raw, [{ sheetIndex: 0, edits: [], link_edits: [{ row: 2, col: 2, link: null }] }]);
        expect(part_text(cleared, '/xl/worksheets/sheet1.xml')).not.toContain('<hyperlink ');
    });

    it('refuses to restructure a sheet with lowercase merge or hyperlink refs', () => {
        for (const tail of ['<mergeCells count="1"><mergeCell ref="a1:b1"/></mergeCells>',
            '<hyperlinks><hyperlink ref="c1" location="S!A1"/></hyperlinks>']) {
            const body = `<sheetData>${ROWS}</sheetData>${tail}`;
            expect(scan_xlsx_structural_support(workbook(body))[0].rows.supported).toBe(false);
            expect(() => restructure(sheet_xml(body))).toThrow(WorksheetStructureRefusalError);
        }
    });

    it('opens a sheet to a lowercase dimension as to an uppercase one', async () => {
        const sheet = (ref: string): Uint8Array => workbook(`<dimension ref="${ref}"/><sheetData>${ROWS}</sheetData>`);
        const upper = (await parse_xlsx(sheet('A1:C100'))).data.sheets[0];
        const lower = (await parse_xlsx(sheet('a1:c100'))).data.sheets[0];
        expect(upper.rows.length).toBe(100);
        expect([lower.rows.length, lower.rows[0].length]).toEqual([upper.rows.length, upper.rows[0].length]);
    });

    it('widens a lowercase dimension instead of leaving it stale', () => {
        const raw = workbook(`<dimension ref="a1:b2"/><sheetData>${ROWS}</sheetData>`);
        const saved = save(raw, [{ sheetIndex: 0, edits: [{ row: 4, col: 3, value: 'far' }] }]);
        expect(part_text(saved, '/xl/worksheets/sheet1.xml')).toContain('<dimension ref="A1:D5"/>');
    });
});

describe('workbook sheet count', () => {
    const many_sheets = (count: number, declarations = 0): string => {
        const xmlns = Array.from({ length: declarations }, (_, i) => ` xmlns:n${i}="urn:n${i}"`).join('');
        const sheets = Array.from({ length: count }, (_, i) => `<sheet name="S${i}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('');
        return `<?xml version="1.0"?><workbook xmlns="${MAIN}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"${xmlns}>`
            + `<sheets>${sheets}</sheets></workbook>`;
    };

    it('stops enumerating sheets at the limit, on read and on save', () => {
        expect(parse_workbook_xml(many_sheets(MAX_WORKBOOK_SHEETS)).sheets).toHaveLength(MAX_WORKBOOK_SHEETS);
        expect(() => parse_workbook_xml(many_sheets(MAX_WORKBOOK_SHEETS + 1, 5_000))).toThrow(/too many sheets/);
        const raw = with_parts(workbook(`<sheetData>${ROWS}</sheetData>`), { '/xl/workbook.xml': many_sheets(2_000) });
        expect(() => save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: 'x' }] }])).toThrow(/too many sheets/);
    });
});

describe('style tables the append path materializes', () => {
    for (const [section, element] of [['fills', 'fill'], ['borders', 'border'], ['cellStyleXfs', 'xf']] as const) {
        it(`refuses more ${section} than Excel allows`, () => {
            const styles = (n: number): string => `<?xml version="1.0"?><styleSheet xmlns="${MAIN}">`
                + `<${section}>${`<${element}/>`.repeat(n)}</${section}><cellXfs><xf/></cellXfs></styleSheet>`;
            const raw = (n: number): Uint8Array => with_parts(workbook(`<sheetData>${ROWS}</sheetData>`), { '/xl/styles.xml': styles(n) });
            expect(() => create_xlsx_append_style_dependency_fingerprinter(raw(MAX_STYLE_ELEMENTS))).not.toThrow();
            expect(() => create_xlsx_append_style_dependency_fingerprinter(raw(MAX_STYLE_ELEMENTS + 1)))
                .toThrow(new RegExp(`more than [\\d,]+ ${section}`));
        });
    }
});

describe('calculation chain removal', () => {
    const CALC_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain';
    const base = (): Uint8Array => build_fixture_xlsx({
        sheets: [{ name: 'S', body: `<sheetData><row r="1">${cell('A1', 1)}${cell('B1', { f: 'A1*2', v: 2 })}</row></sheetData>` }],
        calcChain: [{ sheet: 0, ref: 'B1' }],
    });
    /** Overwrites B1's formula, which makes the chain stale. */
    const stale_save = (raw: Uint8Array): Uint8Array => save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: '5' }] }]);
    const patched = (edits: Array<[string, string, string]>, extra: Record<string, string | null> = {}): Uint8Array => {
        const raw = base();
        const parts: Record<string, string | null> = { ...extra };
        for (const [path, from, to] of edits) {
            const text = parts[path] ?? part_text(raw, path)!;
            expect(text).toContain(from);
            parts[path] = text.replace(from, to);
        }
        return with_parts(raw, parts);
    };
    const expect_gone = (out: Uint8Array, path: string): void => {
        expect(part_bytes(out, path)).toBeNull();
        expect(part_text(out, '/[Content_Types].xml')!.toLowerCase()).not.toContain('calc');
        expect(part_text(out, '/xl/_rels/workbook.xml.rels')).not.toContain(CALC_TYPE);
    };

    it('removes an override whose part name differs only in case', () => {
        expect_gone(stale_save(patched([['/[Content_Types].xml', 'PartName="/xl/calcChain.xml"', 'PartName="/xl/CALCCHAIN.xml"']])), '/xl/calcChain.xml');
    });

    it('removes a relationship whose target is percent-encoded', () => {
        expect_gone(stale_save(patched([['/xl/_rels/workbook.xml.rels', 'Target="calcChain.xml"', 'Target="calc%43hain.xml"']])), '/xl/calcChain.xml');
    });

    it('finds a chain stored at another path through its relationship', () => {
        const raw = base();
        const chain = part_text(raw, '/xl/calcChain.xml')!;
        const moved = patched([
            ['/[Content_Types].xml', 'PartName="/xl/calcChain.xml"', 'PartName="/xl/calc/chain.xml"'],
            ['/xl/_rels/workbook.xml.rels', 'Target="calcChain.xml"', 'Target="calc/chain.xml"'],
        ], { '/xl/calcChain.xml': null, '/xl/calc/chain.xml': chain });
        expect(part_text(moved, '/xl/calc/chain.xml')).toBe(chain);
        expect_gone(stale_save(moved), '/xl/calc/chain.xml');
    });

    it('keeps a chain that another relationship still names, and every relationship to it', () => {
        const raw = base();
        const chain = part_text(raw, '/xl/calcChain.xml')!;
        const moved = patched([
            ['/[Content_Types].xml', 'PartName="/xl/calcChain.xml"', 'PartName="/xl/calc/chain.xml"'],
            ['/xl/_rels/workbook.xml.rels', 'Target="calcChain.xml"', 'Target="calc/chain.xml"'],
        ], { '/xl/calcChain.xml': null, '/xl/calc/chain.xml': chain });
        const sheet_rels = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + '<Relationship Id="rId7" Type="urn:custom" Target="../CALC/Chain.xml"/></Relationships>';
        const from_sheet = stale_save(with_parts(moved, { '/xl/worksheets/_rels/sheet1.xml.rels': sheet_rels }));
        expect(part_text(from_sheet, '/xl/calc/chain.xml')).toBe(chain);
        expect(part_text(from_sheet, '/xl/worksheets/_rels/sheet1.xml.rels')).toBe(sheet_rels);

        const rels = part_text(moved, '/xl/_rels/workbook.xml.rels')!
            .replace('</Relationships>', '<Relationship Id="rId99" Type="urn:custom" Target="calc/chain.xml"/></Relationships>');
        const from_workbook = stale_save(with_parts(moved, { '/xl/_rels/workbook.xml.rels': rels }));
        expect(part_text(from_workbook, '/xl/calc/chain.xml')).toBe(chain);
        expect(part_text(from_workbook, '/xl/_rels/workbook.xml.rels')).toContain('Id="rId99"');
    });

    it('refuses a calcChain relationship that points at a part that is not a chain', () => {
        const raw = patched([['/xl/_rels/workbook.xml.rels', 'Target="calcChain.xml"', 'Target="worksheets/sheet1.xml"']]);
        expect(() => stale_save(raw)).toThrow(/not a calculation chain/);
    });

    it('checks every candidate even when xl/calcChain.xml is not a chain', () => {
        const raw = patched(
            [['/xl/_rels/workbook.xml.rels', 'Target="calcChain.xml"', 'Target="worksheets/sheet1.xml"']],
            { '/xl/calcChain.xml': `<?xml version="1.0"?><other xmlns="${MAIN}"/>` },
        );
        expect(() => stale_save(raw)).toThrow(/not a calculation chain/);
    });

    it('finds the chain root past a long comment and a whitespace run in the prolog', () => {
        const raw = base();
        const chain = part_text(raw, '/xl/calcChain.xml')!;
        const root = chain.indexOf('<calcChain');
        const padded = `${chain.slice(0, root)}<!--${'x'.repeat(8_000)}-->${' '.repeat(5_000)}${chain.slice(root)}`;
        expect_gone(stale_save(with_parts(raw, { '/xl/calcChain.xml': padded })), '/xl/calcChain.xml');
    });

    it('refuses, without backtracking, a prolog whose whitespace runs into a non-tag byte', () => {
        // The old root regex took time exponential in the run before the `x`.
        const raw = with_parts(base(), { '/xl/calcChain.xml': `<?xml version="1.0"?>${' '.repeat(4_000)}x<calcChain xmlns="${MAIN}"/>` });
        expect(() => stale_save(raw)).toThrow(/not a calculation chain/);
    });

    it('refuses a calcChain root in a foreign namespace', () => {
        const raw = with_parts(base(), { '/xl/calcChain.xml': '<?xml version="1.0"?><x:calcChain xmlns:x="urn:other"/>' });
        expect(() => stale_save(raw)).toThrow(/not a calculation chain/);
    });

    it('content-type overrides inheriting root namespaces read the root tag once', () => {
        expect_linear((n) => {
            const types = part_text(base(), '/[Content_Types].xml')!;
            const decls = Array.from({ length: n }, (_, i) => ` xmlns:p${i}="urn:x${i}"`).join('');
            const overrides = Array.from({ length: n }, (_, i) =>
                `<p${i}:Override PartName="/xl/x${i}.xml" ContentType="application/xml"/>`).join('');
            const raw = with_parts(base(), {
                '/[Content_Types].xml': types
                    .replace(/<Types\b/, `<Types${decls}`)
                    .replace('</Types>', `${overrides}</Types>`),
            });
            return () => expect_gone(stale_save(raw), '/xl/calcChain.xml');
        }, 500);
    });

    it('keeps the chain when another .rels part is past the relationship cap', () => {
        const raw = with_parts(base(), {
            '/xl/drawings/_rels/drawing1.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                + '<Relationship Id="r" Type="t" Target="x.xml"/>'.repeat(MAX_PART_RELATIONSHIPS + 1) + '</Relationships>',
        });
        const out = stale_save(raw);
        expect(part_text(out, '/xl/calcChain.xml')).toBe(part_text(raw, '/xl/calcChain.xml'));
    });

    it('refuses when a reference to the removed chain would remain', () => {
        const raw = patched([['/[Content_Types].xml', '</Types>',
            '<x:Override xmlns:x="urn:other" PartName="/xl/calcChain.xml" ContentType="application/xml"/></Types>']]);
        expect(() => stale_save(raw)).toThrow(/could not be removed safely/);
    });
});

describe('parts not encoded as UTF-8', () => {
    const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
    const LINK_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink';
    const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');
    const link_edit = { row: 0, col: 0, link: { kind: 'external' as const, target: 'https://example.com/new' } };

    it('refuses to edit a worksheet declared as ISO-8859-1', () => {
        const raw = with_parts(workbook(''), {
            '/xl/worksheets/sheet1.xml': latin1(`<?xml version="1.0" encoding="ISO-8859-1"?><worksheet xmlns="${MAIN}"><sheetData>`
                + '<row r="1"><c r="A1"><v>1</v></c><c r="B1" t="inlineStr"><is><t>café</t></is></c></row></sheetData></worksheet>'),
        });
        expect(() => save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: 'héllo' }] }]))
            .toThrow(/xl\/worksheets\/sheet1\.xml is encoded as ISO-8859-1/);
    });

    it('reads the encoding from a declaration padded past its first few hundred bytes', () => {
        const raw = with_parts(workbook(''), {
            '/xl/worksheets/sheet1.xml': latin1(`<?xml version="1.0"${' '.repeat(1_000)}encoding="ISO-8859-1"?><worksheet xmlns="${MAIN}"><sheetData>`
                + '<row r="1"><c r="A1"><v>1</v></c><c r="B1" t="inlineStr"><is><t>café</t></is></c></row></sheetData></worksheet>'),
        });
        expect(() => save(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: 'héllo' }] }]))
            .toThrow(/encoded as ISO-8859-1/);
    });

    it('refuses to rewrite a Latin-1 or UTF-16 worksheet .rels', () => {
        const rels = `<Relationships xmlns="${RELS_NS}"><Relationship Id="rId9" Type="${LINK_TYPE}" Target="https://example.com/café" TargetMode="External"/></Relationships>`;
        const sheet = { '/xl/worksheets/sheet1.xml': sheet_xml(`<sheetData>${ROWS}</sheetData><hyperlinks><hyperlink ref="B2" r:id="rId9" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></hyperlinks>`) };
        const as_latin1 = with_parts(workbook(''), { ...sheet,
            '/xl/worksheets/_rels/sheet1.xml.rels': latin1(`<?xml version="1.0" encoding="iso-8859-1"?>${rels}`) });
        expect(() => save(as_latin1, [{ sheetIndex: 0, edits: [], link_edits: [link_edit] }])).toThrow(/encoded as iso-8859-1/);
        const as_utf16 = with_parts(workbook(''), { ...sheet,
            '/xl/worksheets/_rels/sheet1.xml.rels': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`<?xml version="1.0" encoding="UTF-16"?>${rels}`, 'utf16le')]) });
        expect(() => save(as_utf16, [{ sheetIndex: 0, edits: [], link_edits: [link_edit] }])).toThrow();
    });

    it('refuses to rewrite Latin-1 content types when removing the calc chain', () => {
        const raw = build_fixture_xlsx({
            sheets: [{ name: 'S', body: `<sheetData><row r="1">${cell('A1', 1)}${cell('B1', { f: 'A1*2', v: 2 })}</row></sheetData>` }],
            calcChain: [{ sheet: 0, ref: 'B1' }],
        });
        const types = part_text(raw, '/[Content_Types].xml')!.replace('encoding="UTF-8"', 'encoding="ISO-8859-1"');
        const latin_types = with_parts(raw, { '/[Content_Types].xml': latin1(types) });
        expect(() => save(latin_types, [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: '5' }] }])).toThrow(/\[Content_Types\]\.xml is encoded/);
    });

    it('refuses a structural save of a worksheet holding a byte that is not UTF-8', () => {
        // The structural stage decoded the part to text, so an untouched
        // `<!--café-->` came back as `<!--caf�-->`.
        const raw = with_parts(workbook(''), {
            '/xl/worksheets/sheet1.xml': latin1(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN}">`
                + `<sheetData>${ROWS}</sheetData><!--café--></worksheet>`),
        });
        const inserted = insert_rows(source_row_layout(1, 1), { kind: 'source', sourceRow: 1 } as never, 'after', ['p1' as never]);
        if (!inserted.ok) throw new Error('layout');
        const write = (): Uint8Array => write_xlsx_workbook_cell_edits(raw, [], {
            structure: {
                anchors: [{
                    target: { sheetIndex: 0, sheetName: 'S' } as never,
                    name: 'S',
                    bodyStart: 1,
                    sourceRowCount: 2,
                    sourceColumnCount: 2,
                    changes: { appendedRows: [], tailRemovals: [], rowLayout: inserted.layout } as never,
                }],
                worksheets: [{
                    sheetIndex: 0,
                    layout: { bodyStart: 1, rowLayout: inserted.layout, columnLayout: source_column_layout(2) },
                    insertedRowFormats: new Map([['p1' as never, { cellStyleIndexes: [null, null] }]]),
                    appendedRowFormats: [],
                    insertedColumnFormats: new Map(),
                }],
            },
        });
        expect(write).toThrow(/xl\/worksheets\/sheet1\.xml is not valid UTF-8/);
    });

    it('moves defined names with a cut after a row insert in the same save shifts them', () => {
        // `Here` names A2. A row inserted above it moves the name to A3,
        // and cut coordinates are post-insert ones.
        const write = (definedNames: string, source_row: number, workbook_comment = ''): Uint8Array => {
            const raw = build_fixture_xlsx({
                sheets: [{ name: 'S', body: `<sheetData>${ROWS}</sheetData>` }],
                definedNames,
            });
            const patched = workbook_comment === '' ? raw : (() => {
                const file = CFB.read(raw, { type: 'buffer' });
                const entry = CFB.find(file, '/xl/workbook.xml')!;
                const text = Buffer.from(entry.content as Uint8Array);
                const at = text.indexOf('<bookViews>');
                entry.content = Buffer.concat([text.subarray(0, at), Buffer.from(workbook_comment, 'latin1'), text.subarray(at)]);
                entry.size = entry.content.length;
                const written = CFB.write(file, { type: 'buffer', fileType: 'zip', compression: true });
                return written instanceof Uint8Array ? written : new Uint8Array(written as ArrayBufferLike);
            })();
            const inserted = insert_rows(source_row_layout(1, 1), { kind: 'source', sourceRow: 1 } as never, 'before', ['p1' as never]);
            if (!inserted.ok) throw new Error('layout');
            return write_xlsx_workbook_cell_edits(patched, [{
                sheetIndex: 0,
                edits: [
                    { row: source_row, col: 0, value: '' },
                    { row: source_row, col: 2, value: '2', movedFrom: { row: source_row, col: 0 } },
                ],
            }], {
                structure: {
                    anchors: [{
                        target: { sheetIndex: 0, sheetName: 'S' } as never,
                        name: 'S',
                        bodyStart: 1,
                        sourceRowCount: 2,
                        sourceColumnCount: 2,
                        changes: { appendedRows: [], tailRemovals: [], rowLayout: inserted.layout } as never,
                    }],
                    worksheets: [{
                        sheetIndex: 0,
                        layout: { bodyStart: 1, rowLayout: inserted.layout, columnLayout: source_column_layout(2) },
                        insertedRowFormats: new Map([['p1' as never, { cellStyleIndexes: [null, null] }]]),
                        appendedRowFormats: [],
                        insertedColumnFormats: new Map(),
                    }],
                },
            });
        };
        const here = '<definedName name="Here">S!$A$2</definedName>';
        expect(part_text(write(here, 1), '/xl/workbook.xml')).toContain('<definedName name="Here">S!$A$3</definedName>');
        expect(part_text(write(here, 2), '/xl/workbook.xml')).toContain('<definedName name="Here">S!$C$3</definedName>');
        // The insert reads a name's character data as the cut does: a
        // comment is dropped, CDATA shifts, and `&amp;` stays one character.
        expect(part_text(write('<definedName name="Here">S!$A$2<!-- c --></definedName>', 2), '/xl/workbook.xml'))
            .toContain('<definedName name="Here">S!$C$3</definedName>');
        expect(part_text(write('<definedName name="Here"><![CDATA[S!$A$2]]></definedName>', 2), '/xl/workbook.xml'))
            .toContain('<definedName name="Here">S!$C$3</definedName>');
        expect(part_text(write('<definedName name="Here">S!$A$2&amp;"&amp;"</definedName>', 2), '/xl/workbook.xml'))
            .toContain('<definedName name="Here">S!$C$3&amp;"&amp;"</definedName>');
        // A name holding markup can't be rewritten: the insert that would
        // shift it is refused rather than leaving it on the new row.
        expect(() => write('<definedName name="Here">S!$A$2<x/></definedName>', 1))
            .toThrow(/Can't save these row and column changes/);
        // A byte that is not UTF-8 elsewhere in the workbook part refuses
        // the rewrite, even though the insert decoded the part first.
        expect(() => write(here, 2, '<!-- caf\xe9 -->')).toThrow(/xl\/workbook\.xml is not valid UTF-8/);
    });

    it('drops cached results that read a defined name a cut moved', () => {
        // NamedTotal = S!$A$1 + SUM(S!$B$1:$B$2): cutting A1 (10) onto the
        // empty B1 moves the name to S!$B$1, which it now counts twice.
        const raw = build_fixture_xlsx({
            sheets: [
                { name: 'S', body: `<sheetData><row r="1">${cell('A1', 10)}</row></sheetData>` },
                { name: 'T', body: '<sheetData><row r="1">'
                    + `${cell('A1', { f: 'NamedTotal*2', v: 20 })}${cell('B1', { f: 'A1+1', v: 21 })}${cell('C1', { f: '1+1', v: 2 })}`
                    + `${cell('D1', { f: 'Via', v: 10 })}${cell('E1', { f: 'INDIRECT("NamedTotal")', v: 10 })}`
                    + `${cell('G1', { f: 'Text', v: 10 })}`
                    + '<c r="H1"><f><![CDATA[NamedTotal*3]]></f><v>30</v></c><c r="I1"><f>Named<!-- x -->Total*4</f><v>40</v></c>'
                    + '</row></sheetData>' },
            ],
            definedNames: '<definedName name="NamedTotal">S!$A$1+SUM(S!$B$1:$B$2)</definedName>'
                + '<definedName name="Via">NamedTotal</definedName>'
                + '<definedName name="Text">INDIRECT("NamedTotal")</definedName>',
        });
        const out = write_xlsx_workbook_cell_edits(raw, [{
            sheetIndex: 0,
            edits: [
                { row: 0, col: 0, value: '' },
                { row: 0, col: 1, value: '10', movedFrom: { row: 0, col: 0 } },
            ],
        }]);
        expect(part_text(out, '/xl/workbook.xml')).toContain('<definedName name="NamedTotal">S!$B$1+SUM(S!$B$1:$B$2)</definedName>');
        const t = part_text(out, '/xl/worksheets/sheet2.xml')!;
        expect(t).toContain('<c r="A1"><f>NamedTotal*2</f></c>');
        expect(t).toContain('<c r="B1"><f>A1+1</f></c>');
        expect(t).toContain('<c r="D1"><f>Via</f></c>');
        expect(t).toContain('<c r="E1"><f>INDIRECT("NamedTotal")</f></c>');
        expect(t).toContain('<c r="G1"><f>Text</f></c>');
        expect(t).not.toContain('<v>30</v>');
        expect(t).not.toContain('<v>40</v>');
        expect(t).toContain('<c r="C1"><f>1+1</f><v>2</v></c>');
    });

    it('drops caches that read a moved name through an alias chain or an array formula', () => {
        // Alias_N reads Alias_(N-1), stored in reverse; only Alias_1 moves.
        const aliases = Array.from({ length: 2_000 }, (_, index) => 2_000 - index).map((number) => number === 1
            ? '<definedName name="Alias_1">S!$A$1</definedName>'
            : `<definedName name="Alias_${number}">Alias_${number - 1}</definedName>`).join('');
        const raw = build_fixture_xlsx({
            sheets: [
                { name: 'S', body: `<sheetData><row r="1">${cell('A1', 10)}</row></sheetData>` },
                { name: 'T', body: '<sheetData><row r="1">'
                    + `${cell('A1', { f: 'Alias_2000', v: 10 })}`
                    + '<c r="C1"><f t="array" ref="C1:D1">Alias_1*{1,2}</f><v>10</v></c><c r="D1"><v>20</v></c>'
                    + `${cell('E1', { f: 'D1+1', v: 21 })}${cell('F1', { f: '1+1', v: 2 })}</row></sheetData>` },
            ],
            definedNames: aliases,
        });
        const t = part_text(write_xlsx_workbook_cell_edits(raw, [{
            sheetIndex: 0,
            edits: [
                { row: 0, col: 0, value: '' },
                { row: 0, col: 1, value: '10', movedFrom: { row: 0, col: 0 } },
            ],
        }]), '/xl/worksheets/sheet2.xml')!;
        expect(t).toContain('<c r="A1"><f>Alias_2000</f></c>');
        expect(t).toContain('<c r="E1"><f>D1+1</f></c>');
        expect(t).toContain('<c r="F1"><f>1+1</f><v>2</v></c>');
    });

    it('drops caches past an array formula that reads a moved name, through chained arrays', () => {
        const raw = build_fixture_xlsx({
            sheets: [
                { name: 'S', body: `<sheetData><row r="1">${cell('A1', 10)}</row></sheetData>` },
                { name: 'T', body: '<sheetData><row r="1">'
                    + `${cell('A1', { f: 'NamedTotal', v: 10 })}`
                    + '<c r="B1"><f t="array" ref="B1:C1">A1*{1,2}</f><v>10</v></c><c r="C1"><v>20</v></c>'
                    + '<c r="D1"><f t="array" ref="D1:E1">C1*{1,1}</f><v>20</v></c><c r="E1"><v>20</v></c>'
                    + `${cell('F1', { f: 'E1+1', v: 21 })}${cell('G1', { f: '1+1', v: 2 })}</row></sheetData>` },
            ],
            definedNames: '<definedName name="NamedTotal">S!$A$1+SUM(S!$B$1:$B$2)</definedName>',
        });
        const t = part_text(write_xlsx_workbook_cell_edits(raw, [{
            sheetIndex: 0,
            edits: [
                { row: 0, col: 0, value: '' },
                { row: 0, col: 1, value: '10', movedFrom: { row: 0, col: 0 } },
            ],
        }]), '/xl/worksheets/sheet2.xml')!;
        expect(t).toContain('<c r="F1"><f>E1+1</f></c>');
        expect(t).toContain('<c r="G1"><f>1+1</f><v>2</v></c>');
    });

    it('drops every formula cache when an array that reads a moved name is too large to follow', () => {
        // XlsxWriter fills the entire array. This sparse group needs
        // explicit caches only at the two ends and a literal just outside.
        // No writer emits a bogus extension claiming A200 owns B201.
        const raw = build_fixture_xlsx({
            sheets: [
                { name: 'S', body: `<sheetData><row r="1">${cell('A1', 10)}</row></sheetData>` },
                { name: 'T', body: '<sheetData><row r="1">'
                    + '<c r="A1"><f t="array" ref="A1:XFD100">NamedTotal*1</f><v>10</v></c>'
                    + `${cell('B1', 22)}</row><row r="100">${cell('XFD100', 33)}</row><row r="101">${cell('B101', 44)}`
                    + `</row><row r="200">${cell('A200', { f: 'B50+1', v: 11 })}${cell('B200', { f: '1+1', v: 2 })}`
                    + '<c r="C200"><f t="dataTable" ref="C200:C201" dt2D="0" dtr="0" r1="A1"/><v>5</v></c></row>'
                    + `<row r="201">${cell('B201', 55)}${cell('C201', 66)}</row></sheetData>`
                    + '<extLst><ext uri="vendor"><f t="array" ref="A200:B201">1</f></ext></extLst>' },
            ],
            definedNames: '<definedName name="NamedTotal">S!$A$1+SUM(S!$B$1:$B$2)</definedName>',
        });
        const t = part_text(write_xlsx_workbook_cell_edits(raw, [{
            sheetIndex: 0,
            edits: [
                { row: 0, col: 0, value: '' },
                { row: 0, col: 1, value: '10', movedFrom: { row: 0, col: 0 } },
            ],
        }]), '/xl/worksheets/sheet2.xml')!;
        expect(t).toContain('<c r="A200"><f>B50+1</f></c>');
        expect(t).toContain('<c r="B200"><f>1+1</f></c>');
        expect(t).not.toContain('<v>22</v>');
        expect(t).not.toContain('<v>33</v>');
        expect(t).toContain('<c r="B101"><v>44</v></c>');
        expect(t).toContain('<c r="B201"><v>55</v></c>');
        expect(t).not.toContain('<v>66</v>');
        expect(t).not.toContain('<v>5</v>');
    });

    it('saves an unrelated cut in linear time past names nested beyond Excel\'s limit', () => {
        const nested = (depth: number) => {
            let text = 'S!$D$1';
            for (let level = 0; level < depth; level += 1) text = `(${text}:S!$D$1)`;
            return text;
        };
        const time = (depth: number) => {
            const raw = build_fixture_xlsx({
                sheets: [{ name: 'S', body: `<sheetData><row r="1">${cell('A1', 10)}</row></sheetData>` }],
                definedNames: Array.from({ length: 10 }, (_, index) => `<definedName name="N${index}">${nested(depth)}</definedName>`).join(''),
            });
            const started = performance.now();
            write_xlsx_workbook_cell_edits(raw, [{
                sheetIndex: 0,
                edits: [{ row: 0, col: 0, value: '' }, { row: 0, col: 1, value: '10', movedFrom: { row: 0, col: 0 } }],
            }]);
            return performance.now() - started;
        };
        time(400);
        expect(time(800)).toBeLessThan(250);
        // Brackets don't count as nesting, nor hide it.
        const bracketed = build_fixture_xlsx({
            sheets: [{ name: 'S', body: `<sheetData><row r="1">${cell('A1', 10)}</row></sheetData>` }],
            definedNames: `<definedName name="Cols">${'T[a(b]+'.repeat(70)}S!$A$1</definedName>`,
        });
        expect(part_text(write_xlsx_workbook_cell_edits(bracketed, [{
            sheetIndex: 0,
            edits: [{ row: 0, col: 0, value: '' }, { row: 0, col: 1, value: '10', movedFrom: { row: 0, col: 0 } }],
        }]), '/xl/workbook.xml')).toContain(`${'T[a(b]+'.repeat(70)}S!$B$1`);
        // Past the limit, a name the cut would change is refused, as before.
        const deep = build_fixture_xlsx({
            sheets: [{ name: 'S', body: `<sheetData><row r="1">${cell('A1', 10)}</row></sheetData>` }],
            definedNames: `<definedName name="Deep">${'('.repeat(70)}S!$A$1${')'.repeat(70)}</definedName>`,
        });
        expect(() => write_xlsx_workbook_cell_edits(deep, [{
            sheetIndex: 0,
            edits: [{ row: 0, col: 0, value: '' }, { row: 0, col: 1, value: '10', movedFrom: { row: 0, col: 0 } }],
        }])).toThrow(/defined name "Deep" refers to cells it moves/);
    });

    describe('a grouped formula tag that no cell owns', () => {
        const sheet = (body: string, after = '') => build_fixture_xlsx({
            sheets: [{ name: 'S', body: `<sheetData>${body}</sheetData>${after}` }],
        });
        const edit_a1 = (raw: Uint8Array) =>
            part_text(write_xlsx_workbook_cell_edits(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 0, value: '11' }] }]), '/xl/worksheets/sheet1.xml')!;

        it('keeps plain cells with extension or foreign formulas intact on open, edit and cut', async () => {
            for (const payload of [
                '<extLst><ext uri="urn:x"><f t="array" ref="B1:C1">A1</f></ext></extLst>',
                '<extLst><ext uri="urn:x"><f>A1</f></ext></extLst>',
                '<f xmlns="urn:vendor" t="array" ref="B1:C1">A1</f>',
                '<f xmlns="urn:vendor" t="shared" ref="B1:C1" si="0">A1</f>',
            ]) {
                const plain = `<c r="B1"><v>20</v>${payload}</c>${cell('C1', 42)}`;
                const raw = sheet(`<row r="1">${cell('A1', 10)}${plain}${cell('D1', 0)}</row>`);
                const opened = (await parse_xlsx(raw)).data.sheets[0];
                expect(opened.rows[0][1]?.formula).toBeUndefined();
                const path = '/xl/worksheets/sheet1.xml';
                const xml = part_bytes(raw, path)!;
                expect(remove_formula_cached_values(xml, [{ row: 0, column: 1 }])).toEqual(xml);
                for (const edits of [
                    [{ row: 0, col: 0, value: '15' }],
                    [{ row: 0, col: 0, value: '' }, { row: 0, col: 3, value: '10', movedFrom: { row: 0, col: 0 } }],
                ]) {
                    expect(part_text(save(raw, [{ sheetIndex: 0, edits }]), path)).toContain(plain);
                }
            }
            for (const branch of ['Choice', 'Fallback']) {
                const raw = sheet('<row r="1"><c r="A1">'
                    + '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
                    + `<mc:${branch}><f>1+1</f></mc:${branch}></mc:AlternateContent><v>2</v></c></row>`);
                expect((await parse_xlsx(raw)).data.sheets[0].rows[0][0]?.formula).toBe('=1+1');
            }
        });

        it('reads a plain cell value from its own v, not one inside a vendor formula', async () => {
            const raw = sheet('<row r="1"><c r="B1"><f xmlns="urn:vendor"><v>999</v></f><v>20</v></c></row>');
            const b1 = (await parse_xlsx(raw)).data.sheets[0].rows[0][1];
            expect(b1?.formula).toBeUndefined();
            expect(b1?.raw).toBe(20);
        });

        it('saves a cut of a styled blank cell that holds a vendor or extension formula', () => {
            for (const payload of ['<f xmlns="urn:vendor">A1</f>', '<extLst><ext uri="urn:x"><f>A1</f></ext></extLst>']) {
                const raw = sheet(`<row r="1"><c r="A1" s="1">${payload}</c></row>`);
                // A blank source carries no clear of its own, as the grid sends it.
                const edits = [{ row: 0, col: 3, value: '', movedFrom: { row: 0, col: 0 } }];
                expect(() => save(raw, [{ sheetIndex: 0, edits }])).not.toThrow();
            }
        });

        it('reads formulas through a few wrappers but stops at a deep nesting', async () => {
            const nested = (depth: number) => {
                let open = '', close = '';
                for (let i = 0; i < depth; i++) {
                    open += `<mc:AlternateContent xmlns:p${i}="urn:p${i}"><mc:Choice Requires="p${i}">`;
                    close = `</mc:Choice></mc:AlternateContent>${close}`;
                }
                return build_fixture_xlsx({
                    sheets: [{ name: 'S', body: '<sheetData><row r="1"><c r="A1" '
                        + 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
                        + `${open}<f>1+1</f>${close}<v>2</v></c></row></sheetData>` }],
                });
            };
            expect((await parse_xlsx(nested(3))).data.sheets[0].rows[0][0]?.formula).toBe('=1+1');
            expect((await parse_xlsx(nested(40))).data.sheets[0].rows[0][0]?.formula).toBeUndefined();
        });

        it('never erases a plain value for an array tag in an extension, a vendor element, or a copied cell', () => {
            const plain = `<row r="1">${cell('A1', 10)}${cell('D1', { f: 'A1*2', v: 20 })}${cell('E1', 42)}</row>`;
            for (const raw of [
                sheet(plain, '<extLst><ext uri="{x}"><f t="array" ref="D1:E1"/></ext></extLst>'),
                sheet(plain, '<extLst><ext uri="{x}"><c r="D1"><f t="array" ref="D1:E1">A1*2</f></c></ext></extLst>'),
                sheet(`<row r="1">${cell('A1', 10)}<c r="D1"><f>A1*2</f><v>20</v>`
                    + '<extLst xmlns:v="urn:v"><v:x><f t="array" ref="D1:E1"/></v:x></extLst></c>'
                    + `${cell('E1', 42)}</row>`),
                // Unpaired tags inside the cell confirm nothing.
                sheet(`<row r="1">${cell('A1', 10)}<c r="D1"><f>A1*2</f><v>20</v>`
                    + '<extLst><f t="array" ref="D1:E1"/></ext></c>'
                    + `${cell('E1', 42)}</row>`),
            ]) {
                const out = edit_a1(raw);
                expect(out).toContain('<c r="E1"><v>42</v></c>');
                // D1's own cache is still dropped.
                expect(out).toMatch(/<c r="D1"><f>A1\*2<\/f>(<extLst|<\/c>)/);
            }
        });

        it('still clears a real array\'s followers, with markup before its formula or a zero-padded range', () => {
            for (const cell_markup of [
                '<c r="D1"><f t="array" ref="D1:E1">A1*{1,2}</f><v>10</v></c>',
                '<c r="D1"><f t="array" ref="D01:E01">A1*{1,2}</f><v>10</v></c>',
                '<c r="D1" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:v="urn:v" mc:Ignorable="v">'
                    + '<v:note/><f t="array" ref="D1:E1">A1*{1,2}</f><v>10</v></c>',
            ]) {
                const out = edit_a1(sheet(`<row r="1">${cell('A1', 10)}${cell_markup}<c r="E1"><v>20</v></c></row>`));
                expect(out, cell_markup).not.toContain('<v>20</v>');
                expect(out, cell_markup).not.toContain('<v>10</v></c>');
            }
        });

        it('follows the cell a reader keeps and the content markup compatibility says to read', () => {
            const MC = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:v="urn:v" mc:Ignorable="v"';
            const follower = '<c r="E1"><v>20</v></c>';
            for (const [label, body] of [
                ['inside a wrapper mc:ProcessContent names',
                    `<row r="1">${cell('A1', 10)}<c r="D1" ${MC} mc:ProcessContent="v:wrap"><v:wrap><f t="array" ref="D1:E1">A1*{1,2}</f></v:wrap><v>10</v></c>${follower}</row>`],
                ['after nested ignorable wrappers',
                    `<row r="1">${cell('A1', 10)}<c r="D1" ${MC}><v:wrap><v:wrap>x</v:wrap><f>A1+9</f></v:wrap><f t="array" ref="D1:E1">A1*{1,2}</f><v>10</v></c>${follower}</row>`],
                ['inside seventeen nested wrappers, named with an escaped colon',
                    `<row r="1">${cell('A1', 10)}<c r="D1" ${MC} mc:ProcessContent="v&#58;wrap">${'<v:wrap>'.repeat(17)}`
                    + `<f t="array" ref="D1:E1">A1*{1,2}</f>${'</v:wrap>'.repeat(17)}<v>10</v></c>${follower}</row>`],
                ['beside a copy of the anchor cell inside ignored markup later in the row',
                    `<row r="1">${cell('A1', 10)}<c r="D1"><f t="array" ref="D1:E1">A1*{1,2}</f><v>10</v></c>${follower}`
                    + `<v:ignored ${MC}><c r="D1"/></v:ignored></row>`],
                ['in the last of two cells at the anchor',
                    `<row r="1">${cell('A1', 10)}<c r="D1"><f t="array" ref="D1:D1">A1</f><v>10</v></c></row>`
                    + `<row r="1"><c r="D1"><f t="array" ref="D1:E1">A1*{1,2}</f><v>10</v></c>${follower}</row>`],
            ] as const) {
                expect(edit_a1(sheet(body)), label).not.toContain('<v>20</v>');
            }
            // An ignorable wrapper nothing says to read stays ignored.
            const ignored = edit_a1(sheet(`<row r="1">${cell('A1', 10)}<c r="D1" ${MC}><f>A1*2</f><v>20</v>`
                + '<v:wrap><f t="array" ref="D1:E1"/></v:wrap></c><c r="E1"><v>42</v></c></row>'));
            expect(ignored).toContain('<c r="E1"><v>42</v></c>');
        });

        it('reads thousands of formula tags in one anchor cell in linear time', () => {
            const MC = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:v="urn:v" mc:Ignorable="v"';
            const raw = sheet(`<row r="1">${cell('A1', 10)}<c r="D1" ${MC}><v:wrap>${'<f t="array" ref="D1:E1">A1*{1,2}</f>'.repeat(4_000)}</v:wrap>`
                + '<v>10</v></c><c r="E1"><v>20</v></c></row>');
            const started = performance.now();
            expect(edit_a1(raw)).not.toContain('<v>20</v>');
            expect(performance.now() - started).toBeLessThan(1_500);
        });

        it('keeps the owned range when a stray tag names another one from the same anchor', () => {
            const out = edit_a1(sheet(`<row r="1">${cell('A1', 10)}<c r="D1"><f t="array" ref="D1:E1">A1*{1,2}</f><v>10</v></c>`
                + '<c r="E1"><v>20</v></c><c r="F1"><v>42</v></c></row>',
            '<extLst><ext uri="{x}"><f t="array" ref="D1:F1"/></ext></extLst>'));
            expect(out).not.toContain('<v>20</v>');
            expect(out).toContain('<c r="F1"><v>42</v></c>');
        });

        it('still clears a real data table\'s results', () => {
            const out = edit_a1(sheet(`<row r="1">${cell('A1', 10)}</row><row r="3">`
                + '<c r="B3"><f t="dataTable" ref="B3:B4" dt2D="0" dtr="0" r1="A1"/><v>7</v></c></row>'
                + '<row r="4"><c r="B4"><v>8</v></c></row>'));
            expect(out).not.toContain('<v>7</v>');
            expect(out).not.toContain('<v>8</v>');
        });

        it('still refuses an edit inside any range a tag names', () => {
            const raw = sheet(`<row r="1">${cell('A1', 10)}<c r="D1"><f t="array" ref="D1:E1">A1*{1,2}</f><v>10</v></c><c r="E1"><v>20</v></c></row>`);
            expect(() => write_xlsx_workbook_cell_edits(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 4, value: '5' }] }]))
                .toThrow();
        });
    });

    it('refuses to rewrite content types holding a byte that is not UTF-8 under no declared encoding', () => {
        const raw = build_fixture_xlsx({
            sheets: [{ name: 'S', body: `<sheetData><row r="1">${cell('A1', 1)}${cell('B1', { f: 'A1*2', v: 2 })}</row></sheetData>` }],
            calcChain: [{ sheet: 0, ref: 'B1' }],
        });
        const types = part_text(raw, '/[Content_Types].xml')!
            .replace(/^<\?xml[^?]*\?>/, '')
            .replace('</Types>', '<!-- café --></Types>');
        const latin_types = with_parts(raw, { '/[Content_Types].xml': latin1(types) });
        expect(() => save(latin_types, [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: '5' }] }]))
            .toThrow(/\[Content_Types\]\.xml is not valid UTF-8/);
    });

    it('still saves when only parts it does not rewrite are Latin-1', () => {
        const raw = workbook(`<sheetData>${ROWS}</sheetData>`);
        const styles = part_text(raw, '/xl/styles.xml')!.replace('encoding="UTF-8"', 'encoding="ISO-8859-1"');
        const latin_styles = with_parts(raw, { '/xl/styles.xml': latin1(styles) });
        const out = save(latin_styles, [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: 'x' }] }]);
        expect(part_bytes(out, '/xl/styles.xml')).toEqual(latin1(styles));
        expect(() => save(raw, [{ sheetIndex: 0, edits: [], link_edits: [link_edit] }])).not.toThrow();
    });
});

describe('formula string results', () => {
    it('decode _xHHHH_ escapes as shared and inline strings do', async () => {
        const raw = workbook('<sheetData><row r="1">'
            + '<c r="A1" t="str"><f>"x"</f><v>a_x000D_b</v></c>'
            + '<c r="B1" t="str"><f>"x"</f><v>_x005F_x000D_</v></c>'
            + '</row></sheetData>');
        const row = (await parse_xlsx(raw)).data.sheets[0].rows[0];
        expect(row.slice(0, 2).map((value) => (value as { raw: unknown }).raw)).toEqual(['a\rb', '_x000D_']);
    });
});

describe('parts stored under another case', () => {
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const LINK = `${R}/hyperlink`;

    it('reads and saves hyperlinks through a worksheet .rels stored under another case', async () => {
        const raw = with_parts(
            workbook(`<sheetData>${ROWS}</sheetData><hyperlinks><hyperlink ref="B2" r:id="rId9" xmlns:r="${R}"/></hyperlinks>`),
            {
                '/xl/worksheets/_rels/SHEET1.XML.RELS': '<?xml version="1.0" encoding="UTF-8"?>'
                    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                    + `<Relationship Id="rId9" Type="${LINK}" Target="https://example.com/old" TargetMode="External"/></Relationships>`,
            },
        );
        const read = (await parse_xlsx(raw)).data.sheets[0].rows[1][1] as { hyperlink?: unknown };
        expect(read.hyperlink).toEqual({ kind: 'external', target: 'https://example.com/old' });
        const out = save(raw, [{
            sheetIndex: 0,
            edits: [],
            link_edits: [{ row: 0, col: 0, link: { kind: 'external', target: 'https://example.com/new' } }],
        }]);
        const rels = ZipPackage.open(out).part_names().filter((name) => /\.rels$/i.test(name) && /worksheets/i.test(name));
        expect(rels).toEqual(['xl/worksheets/_rels/SHEET1.XML.RELS']);
        const text = part_text(out, '/xl/worksheets/_rels/SHEET1.XML.RELS')!;
        expect(text).toContain('https://example.com/old');
        expect(text).toContain('https://example.com/new');
    });

    it('reads sheets whose part names differ only in non-ASCII case as two parts', async () => {
        const zip = ZipPackage.open(build_fixture_xlsx({ sheets: [
            { name: 'Upper', body: `<sheetData><row r="1">${cell('A1', 1)}</row></sheetData>` },
            { name: 'Lower', body: `<sheetData><row r="1">${cell('A1', 2)}</row></sheetData>` },
        ] }));
        const rename = (from: string, to: string): void => {
            zip.add(to, zip.read(from)!);
            zip.remove(from);
        };
        rename('xl/worksheets/sheet1.xml', 'xl/worksheets/\u00c9.xml');
        rename('xl/worksheets/sheet2.xml', 'xl/worksheets/\u00e9.xml');
        for (const part of ['xl/_rels/workbook.xml.rels', '[Content_Types].xml']) {
            zip.replace(part, Buffer.from(zip.read_text(part)!
                .replace('sheet1.xml', '\u00c9.xml').replace('sheet2.xml', '\u00e9.xml'), 'utf8'));
        }
        // ZIP lookup folds ASCII case only, as OPC does, so these are two parts.
        const sheets = (await parse_xlsx(zip.write())).data.sheets;
        expect(sheets.map((sheet) => sheet.rows[0][0])).toMatchObject([{ raw: 1 }, { raw: 2 }]);
    });

    it('reads a drawing, table or pivot cache named under several case spellings no more than under one', () => {
        const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
        const spellings = (name: string, count: number): string[] => Array.from({ length: count }, (_, i) =>
            name.replace(/[a-z]/g, (letter, at: number) => ((i >> at) & 1 ? letter.toUpperCase() : letter)));
        const rels = (targets: string[]): string => '<?xml version="1.0" encoding="UTF-8"?>'
            + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + targets.join('') + '</Relationships>';
        const reads_with = (count: number): Record<string, number> => {
            const drawing = spellings('drawing', count).map((name, i) =>
                `<Relationship Id="rD${i}" Type="${REL}/drawing" Target="../drawings/${name}1.xml"/>`);
            const table = spellings('table', count).map((name, i) =>
                `<Relationship Id="rT${i}" Type="${REL}/table" Target="../tables/${name}1.xml"/>`);
            const pivot = spellings('pivot', count).map((name, i) =>
                `<Relationship Id="rP${i}" Type="${REL}/pivotCacheDefinition" Target="pivotCache/${name}1.xml"/>`);
            const base = build_fixture_xlsx({ sheets: [
                { name: 'S', body: `<sheetData>${ROWS}</sheetData>` },
                { name: 'T', body: `<sheetData>${ROWS}</sheetData>` },
            ] });
            const workbook_rels = part_text(base, '/xl/_rels/workbook.xml.rels')!;
            const raw = with_parts(base, {
                '/xl/_rels/workbook.xml.rels': workbook_rels.replace('</Relationships>', `${pivot.join('')}</Relationships>`),
                '/xl/pivotCache/pivot1.xml': `<?xml version="1.0"?><pivotCacheDefinition xmlns="${MAIN}"><cacheSource type="worksheet"><worksheetSource sheet="S" ref="A1:B2"/></cacheSource></pivotCacheDefinition>`,
                '/xl/worksheets/_rels/sheet1.xml.rels': rels([...drawing, ...table]),
                '/xl/worksheets/_rels/sheet2.xml.rels': rels(table),
                '/xl/drawings/drawing1.xml': '<?xml version="1.0"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"/>',
                '/xl/tables/table1.xml': `<?xml version="1.0"?><table xmlns="${MAIN}" id="1" name="T1" ref="A1:B2"><tableColumns count="1"><tableColumn id="1" name="a"><calculatedColumnFormula>T!A1</calculatedColumnFormula></tableColumn></tableColumns></table>`,
            });
            const read = vi.spyOn(ZipPackage.prototype, 'read');
            try {
                // The table's formula names T and the pivot cache reads S.
                expect(scan_xlsx_structural_support(raw).map((sheet) => sheet.rows.supported)).toEqual([false, false]);
                const reads = (part: string): number => read.mock.calls
                    .filter(([path]) => path.replace(/^\/+/, '').toLowerCase() === part).length;
                return {
                    drawing: reads('xl/drawings/drawing1.xml'),
                    table: reads('xl/tables/table1.xml'),
                    pivot: reads('xl/pivotcache/pivot1.xml'),
                };
            } finally {
                read.mockRestore();
            }
        };
        expect(reads_with(16)).toEqual(reads_with(1));
    });

    it('classifies a worksheet stored under another case as the worksheet the rels name', () => {
        const raw = workbook(`<sheetData><row r="1">${cell('A1', 1)}<c r="B1"><f>S!A1</f><v>1</v></c></row></sheetData>`);
        const zip = ZipPackage.open(raw);
        const sheet = zip.read('xl/worksheets/sheet1.xml')!;
        zip.remove('xl/worksheets/sheet1.xml');
        zip.add('xl/worksheets/SHEET1.XML', sheet);
        const renamed = zip.write();
        const supported = (bytes: Uint8Array): boolean[] => scan_xlsx_structural_support(bytes).map((sheet) => sheet.rows.supported);
        expect(supported(raw)).toEqual([true]);
        expect(supported(renamed)).toEqual([true]);
    });

    it('reads and edits a workbook whose workbook .rels is stored under another case', async () => {
        const raw = workbook(`<sheetData>${ROWS}</sheetData>`);
        const rels = part_text(raw, '/xl/_rels/workbook.xml.rels')!;
        const renamed = with_parts(raw, { '/xl/_rels/workbook.xml.rels': null, '/XL/_RELS/WORKBOOK.XML.RELS': rels });
        expect((await parse_xlsx(renamed)).data.sheets[0].rows[1][1]).toMatchObject({ raw: 3 });
        const out = save(renamed, [{ sheetIndex: 0, edits: [{ row: 1, col: 1, value: '7' }] }]);
        expect(part_text(out, '/xl/worksheets/sheet1.xml')).toContain('<c r="B2"><v>7</v></c>');
    });
});

describe('Excel table header cells', () => {
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const body = `<sheetData><row r="1">${cell('A1', 'year')}${cell('B1', 'births')}</row>`
        + `<row r="2">${cell('A2', 2021)}${cell('B2', 120)}</row><row r="3">${cell('A3', 2022)}${cell('B3', 98)}</row></sheetData>`;
    const with_table = (options: { part?: string; header_rows?: string; ref?: string; rels?: boolean } = {}): Uint8Array => {
        const raw = workbook(`${body}${options.part ?? '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>'}`);
        return with_parts(raw, {
            '/xl/tables/table1.xml': `<?xml version="1.0" encoding="UTF-8"?><table xmlns="${MAIN}" id="1" name="Births" displayName="Births" ref="${options.ref ?? 'A1:B3'}"`
                + `${options.header_rows === undefined ? '' : ` headerRowCount="${options.header_rows}"`}><tableColumns count="2">`
                + '<tableColumn id="1" name="year"/><tableColumn id="2" name="births"/></tableColumns></table>',
            '/xl/worksheets/_rels/sheet1.xml.rels': options.rels === false ? null
                : `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
                + `<Relationship Id="rId1" Type="${R}/table" Target="../tables/table1.xml"/></Relationships>`,
        });
    };
    const edit = (raw: Uint8Array, row: number, col: number, value: string): Uint8Array =>
        save(raw, [{ sheetIndex: 0, edits: [{ row, col, value }] }]);

    it('refuses a value or formula edit to a header cell', () => {
        const raw = with_table();
        expect(() => edit(raw, 0, 1, 'deaths')).toThrow(/B1: it is a header of the Excel table "Births"/);
        expect(() => edit(raw, 0, 0, '=1+1')).toThrow(/A1: it is a header/);
        expect(() => edit(raw, 0, 0, '')).toThrow(/A1: it is a header/);
    });

    it('still edits body cells, cells outside the table, and appended rows', () => {
        const raw = with_table();
        expect(part_text(edit(raw, 1, 1, '7'), '/xl/worksheets/sheet1.xml')).toContain('<c r="B2"><v>7</v></c>');
        expect(() => edit(raw, 0, 3, 'note')).not.toThrow();
        expect(() => edit(raw, 5, 0, '2030')).not.toThrow();
    });

    it('allows header-row edits when the table has no header row', () => {
        expect(() => edit(with_table({ header_rows: '0' }), 0, 1, 'x')).not.toThrow();
    });

    it('matches the tablePart relationship id by namespace and the ref in any case', () => {
        const raw = with_table({ part: `<tableParts count="1"><tablePart xmlns:x="${R}" x:id="rId1"/></tableParts>`, ref: 'a1:b3' });
        expect(() => edit(raw, 0, 1, 'deaths')).toThrow(/it is a header/);
    });

    it('finds a table whose tablePart sits inside mc:AlternateContent', () => {
        const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
        const raw = with_table({
            part: `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="x14"><tableParts count="1"><tablePart r:id="rId1"/></tableParts></mc:Choice>`
                + '<mc:Fallback><tableParts count="1"><tablePart r:id="rId1"/></tableParts></mc:Fallback></mc:AlternateContent>',
        });
        expect(() => edit(raw, 0, 1, 'deaths')).toThrow(/B1: it is a header of the Excel table "Births"/);
        expect(part_text(edit(raw, 1, 1, '7'), '/xl/worksheets/sheet1.xml')).toContain('<c r="B2"><v>7</v></c>');
    });

    it('follows a worksheet .rels stored under another case, and refuses a nested tablePart it cannot follow', () => {
        const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
        const part = `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="x14"><tableParts count="1"><tablePart r:id="rId1"/></tableParts></mc:Choice></mc:AlternateContent>`;
        const raw = with_table({ part });
        const rels = part_text(raw, '/xl/worksheets/_rels/sheet1.xml.rels')!;
        const renamed = with_parts(raw, { '/xl/worksheets/_rels/sheet1.xml.rels': null, '/xl/worksheets/_rels/SHEET1.XML.RELS': rels });
        expect(() => edit(renamed, 0, 1, 'deaths')).toThrow(/B1: it is a header of the Excel table "Births"/);
        expect(() => edit(with_table({ part, rels: false }), 1, 1, '7')).toThrow(/cannot tell which cells are table headers/);
    });

    it('checks repeated tableParts without copying the inherited namespaces for each', () => {
        // Each tablePart copied every binding in scope: n bindings x n parts.
        expect_linear((n) => {
            const bindings = Array.from({ length: n }, (_, i) => ` xmlns:n${i}="urn:n${i}"`).join('');
            const raw = with_table({ part: `<tableParts count="${n}"${bindings}>${'<tablePart r:id="rId1"/>'.repeat(n)}</tableParts>` });
            return () => edit(raw, 1, 1, '7');
        }, 400);
    });

    it('checks edits against table headers without visiting every edit once per table', () => {
        // Tables at H:I, edits in column B below them: no edit is a header.
        const reads_with = (tables: number): number => {
            const ids = Array.from({ length: tables }, (_, i) => i + 1);
            const parts: Record<string, string> = {
                '/xl/worksheets/_rels/sheet1.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
                    + ids.map((i) => `<Relationship Id="rId${i}" Type="${R}/table" Target="../tables/table${i}.xml"/>`).join('')
                    + '</Relationships>',
            };
            for (const i of ids) {
                parts[`/xl/tables/table${i}.xml`] = `<?xml version="1.0" encoding="UTF-8"?><table xmlns="${MAIN}" id="${i}" name="T${i}" displayName="T${i}" ref="H${3 * i}:I${3 * i + 1}">`
                    + '<tableColumns count="2"><tableColumn id="1" name="a"/><tableColumn id="2" name="b"/></tableColumns></table>';
            }
            const raw = with_parts(workbook(`${body}<tableParts count="${tables}">${ids.map((i) => `<tablePart r:id="rId${i}"/>`).join('')}</tableParts>`), parts);
            let reads = 0;
            const edits = Array.from({ length: 200 }, (_, i) => ({
                get row() { reads += 1; return i + 1; },
                col: 1,
                value: String(i),
            }));
            save(raw, [{ sheetIndex: 0, edits }]);
            return reads;
        };
        // One pass over the edits for the guard, whatever the table count;
        // the rest of the save reads each edit's row a fixed number of times.
        expect(reads_with(40) - reads_with(1)).toBeLessThan(200);
    });

    it('finds a header edit in a later table, at the edges of a two-row header', () => {
        const table = (i: number, ref: string, extra = ''): string => `<?xml version="1.0" encoding="UTF-8"?><table xmlns="${MAIN}" id="${i}" name="T${i}" displayName="T${i}" ref="${ref}"${extra}>`
            + '<tableColumns count="2"><tableColumn id="1" name="a"/><tableColumn id="2" name="b"/></tableColumns></table>';
        const raw = with_parts(workbook(`${body}<tableParts count="2"><tablePart r:id="rId1"/><tablePart r:id="rId2"/></tableParts>`), {
            '/xl/worksheets/_rels/sheet1.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
                + `<Relationship Id="rId1" Type="${R}/table" Target="../tables/table1.xml"/><Relationship Id="rId2" Type="${R}/table" Target="../tables/table2.xml"/></Relationships>`,
            '/xl/tables/table1.xml': table(1, 'D1:E3'),
            '/xl/tables/table2.xml': table(2, 'H5:I9', ' headerRowCount="2"'),
        });
        const at = (row: number, col: number) => () => save(raw, [{ sheetIndex: 0, edits: [{ row, col, value: 'x' }] }]);
        expect(at(5, 8)).toThrow(/I6: it is a header of the Excel table "T2"/);
        expect(at(4, 7)).toThrow(/H5: it is a header of the Excel table "T2"/);
        expect(at(6, 7)).not.toThrow();
        expect(at(4, 9)).not.toThrow();
        expect(at(3, 7)).not.toThrow();
        expect(at(0, 4)).toThrow(/E1: it is a header of the Excel table "T1"/);
        expect(at(0, 5)).not.toThrow();
    });

    it('names the first edited header cell of the first table it sits in', () => {
        const raw = with_table();
        expect(() => save(raw, [{ sheetIndex: 0, edits: [
            { row: 1, col: 1, value: '7' }, { row: 0, col: 1, value: 'x' }, { row: 0, col: 0, value: 'y' },
        ] }])).toThrow(/B1: it is a header of the Excel table "Births"/);
    });

    it('still edits a sheet that only mentions tablePart without a table', () => {
        const empty = workbook(`${body}<tableParts count="0"/>`);
        expect(part_text(edit(empty, 1, 1, '7'), '/xl/worksheets/sheet1.xml')).toContain('<c r="B2"><v>7</v></c>');
        const text = workbook(`<sheetData><row r="1">${cell('A1', 'tablePart')}</row></sheetData>`);
        expect(() => edit(text, 0, 0, 'x')).not.toThrow();
    });

    it('refuses a nested tablePart it cannot follow beside a direct table it can', () => {
        const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
        const raw = with_table({
            part: '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>'
                + `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="x14"><tableParts count="1"><tablePart r:id="rId2"/></tableParts></mc:Choice></mc:AlternateContent>`,
        });
        expect(() => edit(raw, 1, 1, '7')).toThrow(/cannot tell which cells are table headers/);
    });

    it('refuses a tablePart the container walk cannot reach', () => {
        // The outer AlternateContent ends at the inner one's close tag, so its
        // Choice never closes in range and the walk stopped before rId2.
        const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
        const hidden = with_table({
            part: '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>'
                + `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="x14">`
                + '<tableParts count="1"><tablePart r:id="rId2"/></tableParts>'
                + '<mc:AlternateContent><mc:Fallback/></mc:AlternateContent></mc:Choice></mc:AlternateContent>',
        });
        expect(() => edit(hidden, 1, 1, '7')).toThrow(/cannot tell which cells are table headers/);
        const elsewhere = with_table({
            part: '<tableParts count="1"><tablePart r:id="rId1"/></tableParts><extLst><ext uri="x"><x:tablePart xmlns:x="urn:x" r:id="rId2"/></ext></extLst>',
        });
        expect(() => edit(elsewhere, 1, 1, '7')).toThrow(/cannot tell which cells are table headers/);
    });

    it('refuses a tablePart whose attributes cannot be read, without rescanning them', () => {
        // An attribute name with no `=` was rescanned from each of its characters.
        const raw = with_table({ part: `<tableParts count="1"><tablePart r:id="rId1" ${'a'.repeat(16_000)}/></tableParts>` });
        expect(() => edit(raw, 1, 1, '7')).toThrow(/cannot tell which cells are table headers/);
    });

    it('reads a table part once however many relationships name it', () => {
        const ids = Array.from({ length: 12 }, (_, i) => `rId${i + 1}`);
        const raw = with_parts(with_table({
            part: `<tableParts count="12">${ids.map((id) => `<tablePart r:id="${id}"/>`).join('')}</tableParts>`,
        }), {
            '/xl/worksheets/_rels/sheet1.xml.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                + ids.map((id) => `<Relationship Id="${id}" Type="${R}/table" Target="../tables/table1.xml"/>`).join('')
                + '</Relationships>',
        });
        const read = vi.spyOn(ZipPackage.prototype, 'read');
        try {
            edit(raw, 1, 1, '7');
            expect(read.mock.calls.filter(([path]) => /table1\.xml$/.test(path))).toHaveLength(1);
        } finally {
            read.mockRestore();
        }
    });

    it('refuses edits when a table part cannot be followed', () => {
        expect(() => edit(with_table({ rels: false }), 1, 1, '7')).toThrow(/cannot tell which cells are table headers/);
        const unbound = with_table({ part: '<tableParts count="1"><tablePart id="rId1"/></tableParts>' });
        expect(() => edit(unbound, 1, 1, '7')).toThrow(/cannot tell which cells are table headers/);
    });
});

describe('Header Row renames beside an Excel table', () => {
    // Rates has a Header Row (B1 = Amount) and, below it, the Excel table
    // SalesDetail at A5:C7 with its own Amount column. Inside the table,
    // `[Amount]` names the table's column, so renaming the Header Row column
    // must leave it alone.
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const f = (ref: string, formula: string, shared?: { si: number; ref?: string }): string =>
        cell(ref, { f: formula, ...(shared === undefined ? {} : { shared }) });
    const follower = (ref: string, si: number): string => `<c r="${ref}"><f t="shared" si="${si}"/></c>`;
    const rates_rows = (cells: { c4?: string; c6?: string; c7?: string } = {}): string => '<sheetData>'
        + `<row r="1">${cell('A1', 'Team')}${cell('B1', 'Amount')}${cell('C1', 'Twice')}</row>`
        + `<row r="2">${cell('A2', 'North')}${cell('B2', 3)}${f('C2', 'SUM([Amount])')}</row>`
        + `<row r="4">${cells.c4 ?? ''}</row>`
        + `<row r="5">${cell('A5', 'Team')}${cell('B5', 'Amount')}${cell('C5', 'Twice')}</row>`
        + `<row r="6">${cell('A6', 'East')}${cell('B6', 4)}${cells.c6 ?? f('C6', 'SUM([Amount])')}${f('D6', 'SUM([Amount])')}</row>`
        + `<row r="7">${cell('A7', 'West')}${cell('B7', 6)}${cells.c7 ?? f('C7', '[@Amount]*2+SUM(Rates![Amount])')}</row>`
        + '</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts>';
    const rates = (options: { rows?: string; header_rows?: string; rels?: boolean } = {}): Uint8Array => with_parts(build_fixture_xlsx({ sheets: [
        { name: 'Rates', body: options.rows ?? rates_rows() },
        { name: 'Other', body: '<sheetData><row r="1">'
            + `${f('A1', 'SUM(Rates![Amount])')}${f('B1', 'SUM(SalesDetail[Amount])')}</row></sheetData>` },
    ] }), {
        '/xl/tables/table1.xml': `<?xml version="1.0" encoding="UTF-8"?><table xmlns="${MAIN}" id="1" name="SalesDetail" displayName="SalesDetail" ref="A5:C7"`
            + `${options.header_rows === undefined ? '' : ` headerRowCount="${options.header_rows}"`}><tableColumns count="3">`
            + '<tableColumn id="1" name="Team"/><tableColumn id="2" name="Amount"/><tableColumn id="3" name="Twice"/></tableColumns></table>',
        '/xl/worksheets/_rels/sheet1.xml.rels': options.rels === false ? null
            : `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
            + `<Relationship Id="rId1" Type="${R}/table" Target="../tables/table1.xml"/></Relationships>`,
    });
    const rename = (raw: Uint8Array, edits: XlsxWorksheetCellEdits['edits'] = []): Uint8Array => write_xlsx_workbook_cell_edits(raw, [{
        sheetIndex: 0,
        edits: [{ row: 0, col: 1, value: 'Budget', force_text: true }, ...edits],
    }], { structuredColumnRenames: [{ sheetIndex: 0, oldName: 'Amount', newName: 'Budget' }] });
    const formulas = (raw: Uint8Array, sheet = 1): string[] => [
        ...(part_text(raw, `/xl/worksheets/sheet${sheet}.xml`) ?? '').matchAll(/<c r="([A-Z]+\d+)"[^>]*><f[^>]*>([^<]*)<\/f>/g),
    ].map(([, ref, text]) => `${ref} ${text}`);

    it('leaves the table\'s own column references alone and renames the rest', () => {
        const out = rename(rates());
        expect(formulas(out)).toEqual([
            'C2 SUM([Budget])',
            'C6 SUM([Amount])',
            'D6 SUM([Budget])',
            // A sheet-qualified reference names the Header Row column even in a table cell.
            'C7 [@Amount]*2+SUM(Rates![Budget])',
        ]);
        // A table-qualified reference on another sheet names the table, not the Header Row.
        expect(formulas(out, 2)).toEqual(['A1 SUM(Rates![Budget])', 'B1 SUM(SalesDetail[Amount])']);
        expect(part_text(out, '/xl/tables/table1.xml')).toContain('<tableColumn id="2" name="Amount"/>');
    });

    it('writes an ordinary formula after a Header Row rename', () => {
        const out = rename(rates({ rows: rates_rows({ c4: f('C4', 'INDEX(TRANSPOSE([Amount]),1)') }) }));
        expect(formulas(out)).toContain('C4 INDEX(TRANSPOSE([Budget]),1)');
        expect(part_text(out, '/xl/worksheets/sheet1.xml')).not.toContain('<!--');
    });

    it('keeps a formula typed into a table cell on the table\'s column', () => {
        const out = rename(rates(), [
            { row: 5, col: 2, value: '=MAX([Amount])' },
            { row: 1, col: 2, value: '=MAX([Amount])' },
        ]);
        expect(formulas(out)).toContain('C6 MAX([Amount])');
        expect(formulas(out)).toContain('C2 MAX([Budget])');
    });

    it('treats every row of a table without a header row as the table', () => {
        expect(formulas(rename(rates({ header_rows: '0' })))).toContain('C6 SUM([Amount])');
    });

    it('keeps a shared formula inside the table and refuses one that reaches into it', () => {
        const inside = rename(rates({ rows: rates_rows({
            c6: f('C6', 'SUM([Amount])', { si: 0, ref: 'C6:C7' }),
            c7: follower('C7', 0),
        }) }));
        expect(part_text(inside, '/xl/worksheets/sheet1.xml')).toMatch(/<c r="C6"><f t="shared"[^>]*>SUM\(\[Amount\]\)<\/f>/);
        expect(() => rename(rates({ rows: rates_rows({
            c4: f('C4', 'SUM([Amount])', { si: 0, ref: 'C4:C6' }),
            c6: follower('C6', 0),
        }) }))).toThrow(/C4.*Excel table "SalesDetail"/);
    });

    it('refuses a rename whose formulas sit on a sheet with a table it cannot read', () => {
        const raw = rates({ rels: false });
        // No edit lands on Rates, so only the rename reads its table.
        const rename_only = (old_name: string): Uint8Array => write_xlsx_workbook_cell_edits(raw, [{
            sheetIndex: 1,
            edits: [{ row: 3, col: 0, value: 'note' }],
        }], { structuredColumnRenames: [{ sheetIndex: 0, oldName: old_name, newName: 'Renamed' }] });
        expect(() => rename_only('Amount')).toThrow(
            /worksheet "Rates" contains an Excel table Table Viewer cannot read, so it cannot tell which formulas belong to the table/,
        );
        // No formula names Team, so the unreadable table does not matter.
        expect(() => rename_only('Team')).not.toThrow();
    });
});
