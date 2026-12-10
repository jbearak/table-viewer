import CFB from 'cfb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ColumnarStore } from '../data-source/columnar-store';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { MergeIndex } from '../webview/merge-index';
import { MAX_WORKBOOK_MERGED_CELLS } from '../spreadsheet-safety';
import { parse_xlsx } from '../parse-xlsx';
import { write_xlsx_workbook_cell_edits } from '../xlsx-package';

/** A workbook with one worksheet part per entry of `sheet_bodies`. */
function build_workbook(sheet_bodies: string[]): Uint8Array {
    const cfb_file = CFB.utils.cfb_new();
    const overrides = sheet_bodies.map((_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    ).join('');
    CFB.utils.cfb_add(cfb_file, '/[Content_Types].xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}
</Types>`));
    CFB.utils.cfb_add(cfb_file, '/_rels/.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`));
    const sheets = sheet_bodies.map((_, i) =>
        `<sheet name="S${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
    ).join('');
    CFB.utils.cfb_add(cfb_file, '/xl/workbook.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>${sheets}</sheets>
</workbook>`));
    const rels = sheet_bodies.map((_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    ).join('');
    CFB.utils.cfb_add(cfb_file, '/xl/_rels/workbook.xml.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`));
    sheet_bodies.forEach((body, i) => {
        CFB.utils.cfb_add(cfb_file, `/xl/worksheets/sheet${i + 1}.xml`, Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${body}</worksheet>`));
    });
    const out = CFB.write(cfb_file, { type: 'buffer', fileType: 'zip', compression: true });
    return out instanceof Uint8Array ? out : new Uint8Array(out as ArrayBufferLike);
}

const num = (ref: string, value: number) => `<c r="${ref}"><v>${value}</v></c>`;
const row = (r: number, ...cells: string[]) => `<row r="${r}">${cells.join('')}</row>`;
const merges = (...refs: string[]) =>
    `<mergeCells count="${refs.length}">${refs.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`;

const OriginalBuilder = ColumnarStore.Builder;

/** Total cells the opened workbook's stores were sized for. */
function count_store_cells(): { cells: number } {
    const counter = { cells: 0 };
    ColumnarStore.Builder = class extends OriginalBuilder {
        constructor(rows: number, cols: number) {
            super(rows, cols);
            counter.cells += rows * cols;
        }
    };
    return counter;
}

const BLANK = { raw: '', formatted: '', bold: false, italic: false, rawType: 'empty' };

afterEach(() => {
    ColumnarStore.Builder = OriginalBuilder;
});

describe('sparse worksheet extent', () => {
    it('opens a stretched dimension at the cost of the cells present, not rows x columns', async () => {
        const store = count_store_cells();
        const source = await XlsxDataSource.create(build_workbook([
            `<dimension ref="A1:IV195312"/><sheetData>${row(1, num('A1', 1))}${row(195312, num('IV195312', 2))}</sheetData>`,
        ]));

        const sheet = source.meta().sheets[0];
        expect([sheet.rowCount, sheet.columnCount]).toEqual([195312, 256]);
        // Two populated rows of 256 columns; the dense store was 50M cells.
        expect(store.cells).toBeLessThanOrEqual(2 * 256);
        expect(source.read_rows(0, 0, 1).rows[0][0]).toMatchObject({ raw: '1', rawType: 'number' });
        expect(source.read_rows(0, 0, 1).rows[0][1]).toEqual(BLANK);
        const middle = source.read_rows(0, 100_000, 2).rows;
        expect(middle).toHaveLength(2);
        expect(middle[0]).toHaveLength(256);
        expect(middle[0].every((cell) => JSON.stringify(cell) === JSON.stringify(BLANK))).toBe(true);
        expect(source.read_rows(0, 195311, 5).rows[0][255]).toMatchObject({ raw: '2' });
        expect(source.read_columns(0, 195310, 2, [255, 0]).rows).toEqual([
            [BLANK, BLANK],
            [expect.objectContaining({ raw: '2' }), BLANK],
        ]);
        expect(source.read_rows_indexed(0, [195311, 7, 0]).rows.map((r) => r[0]?.raw))
            .toEqual(['', '', '1']);
    });

    it('takes the extent from the cells when the dimension exceeds the sheet caps', async () => {
        const source = await XlsxDataSource.create(build_workbook([
            `<dimension ref="A1:XFD1048576"/><sheetData>${row(1, num('A1', 1))}${row(3, num('B3', 2))}</sheetData>`,
        ]));
        const sheet = source.meta().sheets[0];
        expect([sheet.rowCount, sheet.columnCount]).toEqual([3, 2]);
        expect(source.read_rows(0, 2, 1).rows[0][1]).toMatchObject({ raw: '2' });
    });

    it('takes the extent from the cells when the dimension would spend the workbook cell budget', async () => {
        // Each dimension is within the per-sheet caps, but two of them exceed 50M cells.
        const body = `<dimension ref="A1:IV100000"/><sheetData>${row(1, num('A1', 1))}</sheetData>`;
        const source = await XlsxDataSource.create(build_workbook([body, body, body]));
        expect(source.meta().sheets.map((s) => s.rowCount)).toEqual([100_000, 1, 1]);
    });

    it('still refuses cells past the row cap', async () => {
        await expect(XlsxDataSource.create(build_workbook([
            `<sheetData>${row(1_000_001, num('A1000001', 1))}</sheetData>`,
        ]))).rejects.toThrow('too many rows');
    });
});

describe('merged ranges', () => {
    it('keeps a large merge as a range', async () => {
        const store = count_store_cells();
        const source = await XlsxDataSource.create(build_workbook([
            `<dimension ref="A1:IV195312"/><sheetData>${row(1, num('A1', 1))}</sheetData>${merges('A1:IV19531')}`,
        ]));
        const sheet = source.meta().sheets[0];
        expect(sheet.merges).toEqual([{ startRow: 0, startCol: 0, endRow: 19530, endCol: 255 }]);
        expect(store.cells).toBeLessThanOrEqual(256);
        const [first] = source.read_rows(0, 0, 1).rows;
        expect(first[0]).toMatchObject({ raw: '1' });
        expect(first.slice(1).every((cell) => cell === null)).toBe(true);
        expect(source.read_rows(0, 19530, 1).rows[0].every((cell) => cell === null)).toBe(true);
        expect(source.read_rows(0, 19531, 1).rows[0].every((cell) => cell?.rawType === 'empty')).toBe(true);
    });

    it('refuses a sheet-sized merge past the merged-cell budget', async () => {
        await expect(XlsxDataSource.create(build_workbook([
            `<dimension ref="A1:IV195312"/><sheetData>${row(1, num('A1', 1))}</sheetData>${merges('A1:IV195312')}`,
        ]))).rejects.toThrow('too many merged cells');
    });

    it('nulls covered cells in unpopulated rows and hides values under a merge', async () => {
        const source = await XlsxDataSource.create(build_workbook([
            `<dimension ref="A1:D6"/><sheetData>${row(1, num('A1', 1))}${row(4, num('C4', 9))}${row(6, num('D6', 3))}</sheetData>${merges('B2:C5')}`,
        ]));
        const rows = source.read_rows(0, 0, 6).rows;
        const shape = rows.map((r) => r.map((cell) => cell === null ? 'x' : cell.raw === '' ? '.' : cell.raw).join(''));
        expect(shape).toEqual(['1...', '..x.', '.xx.', '.xx.', '.xx.', '...3']);
    });

    it('finds the merges on an unpopulated row once, not once per column', async () => {
        // 255 disjoint vertical merges, one per column B..IV, down rows 2..300.
        const refs = Array.from({ length: 255 }, (_, i) => {
            const column = String.fromCharCode(...(i + 1 < 26 ? [65 + i + 1] : [64 + Math.floor((i + 1) / 26), 65 + (i + 1) % 26]));
            return `${column}2:${column}300`;
        });
        const source = await XlsxDataSource.create(build_workbook([
            `<dimension ref="A1:IV300"/><sheetData>${row(1, num('A1', 1))}</sheetData>${merges(...refs)}`,
        ]));
        const lookups = vi.spyOn(MergeIndex.prototype, 'row_lookup');
        const covered = vi.spyOn(MergeIndex.prototype, 'is_covered');
        try {
            const rows = source.read_rows(0, 2, 16).rows;
            expect(rows).toHaveLength(16);
            expect(rows.every((r) => r[0]?.rawType === 'empty' && r.slice(1).every((cell) => cell === null))).toBe(true);
            expect(lookups).toHaveBeenCalledTimes(16);
            expect(covered).not.toHaveBeenCalled();
        } finally {
            lookups.mockRestore();
            covered.mockRestore();
        }
    });

    it('refuses overlapping merges', async () => {
        await expect(XlsxDataSource.create(build_workbook([
            `<sheetData>${row(1, num('A1', 1))}${row(4, num('D4', 1))}</sheetData>${merges('A1:B2', 'B2:C3')}`,
        ]))).rejects.toThrow('overlapping merged ranges');
        await expect(XlsxDataSource.create(build_workbook([
            `<sheetData>${row(1, num('A1', 1))}</sheetData>${merges('A1:B1', 'A1:B1', 'A1:C1')}`,
        ]))).rejects.toThrow('overlapping merged ranges');
    });

    it('reads an exact duplicate merge once, and saves past it', async () => {
        const raw = build_workbook([
            `<sheetData>${row(1, num('A1', 1))}${row(4, num('D4', 1))}</sheetData>${merges('A1:B2', 'A1:B2')}`,
        ]);
        const { data } = await parse_xlsx(raw);
        expect(data.sheets[0].merges).toEqual([{ startRow: 0, startCol: 0, endRow: 1, endCol: 1 }]);
        const source = await XlsxDataSource.create(raw);
        expect(source.read_rows(0, 0, 2).rows.map((r) => r.slice(0, 3).map((cell) => cell === null ? 'x' : cell.raw)))
            .toEqual([['1', 'x', ''], ['x', 'x', '']]);
        expect(() => write_xlsx_workbook_cell_edits(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 1, value: 'x' }] }]))
            .toThrow(/covered by a merged cell/);
        const saved = write_xlsx_workbook_cell_edits(raw, [{ sheetIndex: 0, edits: [{ row: 0, col: 2, value: 'x' }] }]);
        expect((await parse_xlsx(saved)).data.sheets[0].merges).toHaveLength(1);
    });

    it('accepts merges that only touch', async () => {
        const source = await XlsxDataSource.create(build_workbook([
            `<sheetData>${row(1, num('A1', 1))}${row(4, num('D4', 1))}</sheetData>${merges('A1:B2', 'C1:D2', 'A3:D4')}`,
        ]));
        expect(source.meta().sheets[0].merges).toHaveLength(3);
    });

    it('charges merge area against one budget for the whole workbook', async () => {
        const rows = Math.ceil(MAX_WORKBOOK_MERGED_CELLS / 2 / 256);
        const body = `<dimension ref="A1:IV${rows}"/><sheetData>${row(1, num('A1', 1))}</sheetData>${merges(`A1:IV${rows}`)}`;
        // One such sheet is fine...
        await expect(XlsxDataSource.create(build_workbook([body]))).resolves.toBeDefined();
        // ...but its area counts again on every sheet.
        await expect(XlsxDataSource.create(build_workbook([body, body])))
            .rejects.toThrow('too many merged cells');
        // The budget is per workbook, not per process.
        await expect(XlsxDataSource.create(build_workbook([body]))).resolves.toBeDefined();
    });
});
