// Hostile or malformed workbook parts: scan cost, element caps, reference
// casing, package references, part encodings, and table headers.
import { describe, expect, it } from 'vitest';
import CFB from 'cfb';
import { build_fixture_xlsx, cell } from './helpers/xlsx-structure-fixture';
import { scan_xlsx_structural_support } from '../xlsx-structural-support';
import { write_xlsx_workbook_cell_edits, type XlsxWorksheetCellEdits } from '../xlsx-package';
import { parse_xlsx } from '../parse-xlsx';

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

    it('nested <f> elements are scanned once', () => {
        expect_linear((n) => {
            const raw = workbook(`<sheetData><row r="1"><c r="A1">${'<f>'.repeat(n)}1${'</f>'.repeat(n)}<v>1</v></c></row></sheetData>`);
            return () => scan_xlsx_structural_support(raw);
        }, 2000);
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

export { part_text, part_bytes, parse_xlsx };
