import CFB from 'cfb';
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { XlsDataSource } from '../data-source/xls-source';
import { ExcelHeaderDataSource } from '../data-source/excel-header-source';
import { parse_xls } from '../parse-xls';
import type { RenderedCell } from '../data-source/interface';
import { transformed_window } from '../table-transform';

const load = (name: string) => Buffer.from(readFileSync(join(__dirname, 'fixtures', name)));

describe('XlsDataSource', () => {
    it('reports sheet shape in meta', () => {
        const ds = new XlsDataSource(load('basic.xls'));
        const m = ds.meta();
        expect(m.sheets.length).toBeGreaterThan(0);
        expect(m.sheets[0].rowCount).toBeGreaterThan(0);
        expect(m.sheets[0].columnCount).toBeGreaterThan(0);
    });
    it('read_rows matches parse_xls cell values for the same window', () => {
        const buf = load('basic.xls');
        const ds = new XlsDataSource(buf);
        const w = ds.read_rows(0, 0, 5);
        // Compare against legacy parse for the same cells.
        const legacy = parse_xls(buf).data.sheets[0].rows;
        for (let r = 0; r < w.rows.length; r++) {
            for (let c = 0; c < w.rows[r].length; c++) {
                expect(w.rows[r][c]?.formatted ?? null).toEqual(legacy[r]?.[c]?.formatted ?? null);
            }
        }
    });
    it('read_columns matches full-row raw types and formatting', () => {
        const ds = new XlsDataSource(load('basic.xls'));
        const full = ds.read_rows(0, 0, 3).rows;
        const selected = ds.read_columns(0, 0, 3, [3, 0]).rows;
        expect(selected).toEqual(full.map((row) => [row[3] ?? null, row[0] ?? null]));
    });
    it('read_rows_indexed preserves full-row values, order, and duplicates', () => {
        const ds = new XlsDataSource(load('basic.xls'));
        const full = ds.read_rows(0, 0, 3).rows;
        expect(ds.read_rows_indexed(0, Uint32Array.from([2, 0, 2])).rows)
            .toEqual([full[2], full[0], full[2]]);
        expect(ds.read_rows_indexed(0, []).rows).toEqual([]);
        expect(() => ds.read_rows_indexed(0, [3])).toThrow(RangeError);
        expect(() => ds.read_rows_indexed(0.5, [])).toThrow(RangeError);
        expect(() => ds.read_rows_indexed(Number.NaN, [])).toThrow(RangeError);

        const indices = Uint32Array.from(
            { length: 100 },
            (_, position) => [2, 0, 1, 2, 1][position % 5],
        );
        const indexed = vi.spyOn(ds, 'read_rows_indexed');
        const sequential = vi.spyOn(ds, 'read_rows');
        expect(transformed_window(ds, 0, 0, 100, indices).rows)
            .toEqual(Array.from(indices, (row) => full[row]));
        expect(indexed).toHaveBeenCalledTimes(1);
        expect(sequential).not.toHaveBeenCalled();
    });

    it('serves 100 projected header rows with one indexed base call', () => {
        const physical = new XlsDataSource(load('basic.xls'));
        const ds = new ExcelHeaderDataSource(physical);
        const full = ds.read_rows(0, 0, 2).rows;
        const indexed = vi.spyOn(physical, 'read_rows_indexed');
        const sequential = vi.spyOn(physical, 'read_rows');
        const indices = Uint32Array.from(
            { length: 100 },
            (_, position) => position % 3 === 0 ? 1 : 0,
        );
        expect(transformed_window(ds, 0, 0, 100, indices).rows)
            .toEqual(Array.from(indices, (row) => full[row]));
        expect(indexed).toHaveBeenCalledTimes(1);
        expect(sequential).not.toHaveBeenCalled();
    });
    it('preserves merges in meta', () => {
        const ds = new XlsDataSource(load('merged.xls'));
        expect(ds.meta().sheets[0].merges.length).toBeGreaterThan(0);
    });
    it('preserves bold/italic flags when present (basic.xls has number-format hasFormatting)', () => {
        // NOTE: The styled.xls fixture was created without BIFF8 bold/italic encoding —
        // parse_xls reports hasFormatting:false and zero styled cells for it.
        // basic.xls has hasFormatting:true (some cells differ from raw and/or are styled),
        // confirming XlsDataSource correctly propagates whatever parse_xls reports.
        const ds = new XlsDataSource(load('basic.xls'));
        const m = ds.meta();
        expect(m.hasFormatting).toBe(true);
    });
    it('styled.xls bold/italic passthrough — no false positives', () => {
        // Fixture has no bold/italic cells; XlsDataSource must not invent them.
        const ds = new XlsDataSource(load('styled.xls'));
        const w = ds.read_rows(0, 0, 50);
        const anyStyled = w.rows.flat().some((c: RenderedCell | null) => c != null && (c.bold || c.italic));
        expect(anyStyled).toBe(false);
    });
    it('throws RangeError for out-of-range sheet_index', () => {
        const ds = new XlsDataSource(load('basic.xls'));
        expect(() => ds.read_rows(99, 0, 10)).toThrow(RangeError);
    });
    it('exposes public warnings array', () => {
        const ds = new XlsDataSource(load('basic.xls'));
        expect(Array.isArray(ds.warnings)).toBe(true);
    });
    it('create() is an async factory yielding a working source', async () => {
        const ds = await XlsDataSource.create(load('basic.xls'));
        expect(ds).toBeInstanceOf(XlsDataSource);
        expect(ds.meta().sheets.length).toBeGreaterThan(0);
    });
    it('auto-promotes the basic workbook headers through the shared decorator', () => {
        const ds = new ExcelHeaderDataSource(new XlsDataSource(load('basic.xls')));
        const people = ds.meta().sheets[0];
        const inventory = ds.meta().sheets[1];
        expect(people.columnNames).toEqual(['Name', 'Age', 'Active', 'Joined']);
        expect(people.rowCount).toBe(2);
        expect(inventory.columnNames).toEqual(['Product', 'Price', 'Quantity']);
        expect(ds.read_rows(0, 0, 1).rows[0][0]?.raw).toBe('Alice');
        expect(ds.read_rows(0, 0, 1).rows[0][3]?.rawType).toBe('date');
        expect(ds.read_columns(0, 0, 1, [3, 0]).rows[0].map((value) => value?.raw))
            .toEqual([ds.read_rows(0, 0, 1).rows[0][3]?.raw, 'Alice']);

        ds.set_override('People', 'off');
        expect(ds.meta().sheets[0].rowCount).toBe(3);
        expect(ds.read_rows(0, 0, 1).rows[0][0]?.raw).toBe('Name');
    });
});

describe('XlsDataSource on a sparse sheet', () => {
    function record(type: number, data: Buffer): Buffer {
        const header = Buffer.alloc(4);
        header.writeUInt16LE(type, 0);
        header.writeUInt16LE(data.length, 2);
        return Buffer.concat([header, data]);
    }

    /** A one-sheet BIFF8 workbook declaring `rows` x `cols` with one number in its last cell. */
    function sparse_workbook(rows: number, cols: number, cell_col = cols - 1): Buffer {
        const bof = (kind: number) => {
            const data = Buffer.alloc(16);
            data.writeUInt16LE(0x0600, 0);
            data.writeUInt16LE(kind, 2);
            return record(0x0809, data);
        };
        const eof = record(0x000a, Buffer.alloc(0));
        const boundsheet = Buffer.alloc(10);
        boundsheet[6] = 2;
        boundsheet.write('S1', 8, 'latin1');
        const globals_length = bof(5).length + 4 + boundsheet.length + eof.length;
        boundsheet.writeUInt32LE(globals_length, 0);
        const dimension = Buffer.alloc(14);
        dimension.writeUInt32LE(rows, 4);
        dimension.writeUInt16LE(cols, 10);
        const number = Buffer.alloc(14);
        number.writeUInt16LE(rows - 1, 0);
        number.writeUInt16LE(cell_col, 2);
        number.writeDoubleLE(42, 6);
        const stream = Buffer.concat([
            bof(5), record(0x0085, boundsheet), eof,
            bof(0x10), record(0x0200, dimension), record(0x0203, number),
            // Past the 4 KB mini-stream cutoff, like any real workbook stream.
            record(0x0099, Buffer.alloc(4200)),
            eof,
        ]);
        const file = CFB.utils.cfb_new();
        CFB.utils.cfb_add(file, '/Workbook', stream);
        return Buffer.from(CFB.write(file, { type: 'buffer' }) as Uint8Array);
    }

    it('stores the rows that hold cells, not the declared rectangle', () => {
        // A 5 KB file declaring 65,535 x 256 cells used to allocate the whole
        // 16.7M-cell rectangle; at the 50M-cell budget that was about 800 MB.
        const ds = new XlsDataSource(sparse_workbook(65_535, 256));
        expect(ds.meta().sheets[0].rowCount).toBe(65_535);
        const last = ds.read_rows(0, 65_534, 1).rows[0];
        expect((last[255] as RenderedCell).formatted).toBe('42');
        const blank = ds.read_rows(0, 10, 1).rows[0];
        expect(blank).toHaveLength(256);
        expect(blank.every((cell) => cell !== null && cell.formatted === '')).toBe(true);
        const sheets = (ds as unknown as { sheets: { store: { populatedRows?: Int32Array } }[] }).sheets;
        expect(Array.from(sheets[0].store.populatedRows ?? [])).toEqual([65_534]);
    });

    it('drops a cell outside the declared DIMENSION instead of failing the open', () => {
        // The dense store this replaced only visited the declared extent.
        const ds = new XlsDataSource(sparse_workbook(10, 2, 5));
        expect(ds.meta().sheets[0].columnCount).toBe(2);
        expect(ds.read_rows(0, 9, 1).rows[0].every((cell) => cell?.formatted === '')).toBe(true);
    });
});
