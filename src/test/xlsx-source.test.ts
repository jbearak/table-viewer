import { describe, it, expect, vi } from 'vitest';
import { worksheet_identity_key } from '../types';
import { readFileSync } from 'fs';
import { join } from 'path';
import { XlsxDataSource } from '../data-source/xlsx-source';
import { ExcelHeaderDataSource } from '../data-source/excel-header-source';
import { parse_xlsx } from '../parse-xlsx';
import type { RenderedCell } from '../data-source/interface';
import { transformed_window } from '../table-transform';
import { build_grid_cell } from '../webview/cell-renderer';
import { GridCellKind } from '../webview/glide-data-grid';

const load = (name: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', name)));

describe('XlsxDataSource', () => {
    it('reports sheet shape in meta', async () => {
        const ds = await XlsxDataSource.create(load('basic.xlsx'));
        const m = ds.meta();
        expect(m.sheets.length).toBeGreaterThan(0);
        expect(m.sheets[0].rowCount).toBeGreaterThan(0);
        expect(m.sheets[0].columnCount).toBeGreaterThan(0);
        expect(m.sheets[0].worksheetId).toBe(worksheet_identity_key('1', 'People'));

        const decorated = new ExcelHeaderDataSource(ds);
        expect(decorated.meta().sheets.map((sheet) => sheet.worksheetId))
            .toEqual(m.sheets.map((sheet) => sheet.worksheetId));
    });
    it('read_rows matches parse_xlsx cell values for the same window', async () => {
        const buf = load('basic.xlsx');
        const ds = await XlsxDataSource.create(buf);
        const w = ds.read_rows(0, 0, 5);
        // Compare against legacy parse for the same cells.
        const legacy = (await parse_xlsx(buf)).data.sheets[0].rows;
        for (let r = 0; r < w.rows.length; r++) {
            for (let c = 0; c < w.rows[r].length; c++) {
                expect(w.rows[r][c]?.formatted ?? null).toEqual(legacy[r]?.[c]?.formatted ?? null);
            }
        }
    });
    it('read_columns matches full-row raw types and formatting', async () => {
        const ds = await XlsxDataSource.create(load('basic.xlsx'));
        const full = ds.read_rows(0, 0, 3).rows;
        const selected = ds.read_columns(0, 0, 3, [3, 0]).rows;
        expect(selected).toEqual(full.map((row) => [row[3] ?? null, row[0] ?? null]));
    });
    it('read_rows_indexed preserves full-row values, order, and duplicates', async () => {
        const ds = await XlsxDataSource.create(load('basic.xlsx'));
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
    it('preserves merges in meta', async () => {
        const ds = await XlsxDataSource.create(load('merged.xlsx'));
        expect(ds.meta().sheets[0].merges.length).toBeGreaterThan(0);
    });
    it('preserves the survey workbook multiline B8:E8 INFORMATION NOTE merge', async () => {
        const ds = await XlsxDataSource.create(
            load('undesa_pd_2024_wcu_country_data_survey-based.xlsx'),
        );
        const sheet_index = ds.meta().sheets.findIndex(
            (sheet) => sheet.name === 'INFORMATION NOTE',
        );
        expect(sheet_index).toBeGreaterThanOrEqual(0);
        const sheet = ds.meta().sheets[sheet_index];
        expect(sheet.merges).toContainEqual({
            startRow: 7,
            startCol: 1,
            endRow: 7,
            endCol: 4,
        });

        const row = ds.read_rows(sheet_index, 7, 1).rows[0];
        expect(row[1]?.formatted)
            .toMatch(/\r?\n\r?\nThe data set contains survey-based estimates/);
        expect(row[1]?.formatted).toContain('Oficina Nacional de Estadísticas, Cuba)');
        expect(row.slice(2, 5)).toEqual([null, null, null]);

        const formatting_off = build_grid_cell(row[1], false) as unknown as {
            kind: unknown;
            allowWrapping?: boolean;
        };
        expect(formatting_off.kind).toBe(GridCellKind.Text);
        expect(formatting_off.allowWrapping).toBe(true);
    }, 30_000);
    it('preserves bold/italic flags', async () => {
        const ds = await XlsxDataSource.create(load('styled.xlsx'));
        const w = ds.read_rows(0, 0, 50);
        const anyStyled = w.rows.flat().some((c: RenderedCell | null) => c != null && (c.bold || c.italic));
        expect(anyStyled).toBe(true);
    });
    it('auto-promotes the basic workbook headers through the shared decorator', async () => {
        const physical = await XlsxDataSource.create(load('basic.xlsx'));
        const ds = new ExcelHeaderDataSource(physical);
        const people = ds.meta().sheets[0];
        const inventory = ds.meta().sheets[1];
        expect(people.columnNames).toEqual(['Name', 'Age', 'Active', 'Joined']);
        expect(people.copyRawNumbers).toBe(true);
        expect(people.rowCount).toBe(2);
        expect(inventory.columnNames).toEqual(['Product', 'Price', 'Quantity']);
        expect(ds.read_rows(0, 0, 1).rows[0][0]?.raw).toBe('Alice');
        expect(ds.read_rows(0, 0, 1).rows[0][3]?.rawType).toBe('date');
        expect(ds.read_columns(0, 0, 1, [3, 0]).rows[0].map((value) => value?.raw))
            .toEqual([ds.read_rows(0, 0, 1).rows[0][3]?.raw, 'Alice']);

        ds.set_override('People', 'off');
        expect(ds.meta().sheets[0].copyRawNumbers).toBe(true);
        expect(ds.meta().sheets[0].rowCount).toBe(3);
        expect(ds.read_rows(0, 0, 1).rows[0][0]?.raw).toBe('Name');
    });

    it('inherits the simple vertical merge anchors on worksheet row 9', async () => {
        const physical = await XlsxDataSource.create(load(
            'undesa_pd_2024_wcu_country_data_survey-based.xlsx',
        ));
        const ds = new ExcelHeaderDataSource(physical);
        const cases = [
            {
                sheetName: 'By methods',
                expectedNames: [
                    'Country or area',
                    'ISO code',
                    'Survey\r\nstart year',
                    'Survey\r\nend year',
                    'Age group',
                    'Any method',
                    'Any modern method',
                ],
            },
            {
                sheetName: 'By marital status and age',
                expectedNames: [
                    'Country or area',
                    'ISO code',
                    'Survey\r\nstart year',
                    'Survey\r\nend year',
                    'Marital status',
                    'Age group',
                    'Age group standardised',
                    'Indicator',
                    'Data value',
                    'Source',
                    'DataCatalog ID',
                ],
            },
        ];

        for (const { sheetName, expectedNames } of cases) {
            const input = ds.planning_input_for_header_source(sheetName, 8)!;
            const sheet = input.sheets.find((entry) => entry.name === sheetName)!;
            expect(sheet).toMatchObject({
                manualHeaderRow: 8,
                manualHeaderSourceRow: 8,
            });
            expect(sheet.manualColumnNames?.slice(0, expectedNames.length))
                .toEqual(expectedNames);
        }
    // Heavy test; CI runners are slower.
    }, 60_000);
});
