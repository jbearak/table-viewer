import { afterEach, describe, expect, it, vi } from 'vitest';
import { XlsDataSource } from '../data-source/xls-source';
import { parse_xls } from '../parse-xls';
import { build_store_old_way } from './helpers/build-store-old-way';
import {
    biff8_workbook,
    blank_cell,
    boolerr_cell,
    dense_mulrk_workbook,
    dimension,
    font,
    formula_cell,
    formula_string,
    label_cell,
    merge_cells,
    mulrk_cells,
    number_cell,
    number_format,
    rk_cell,
    shared_string_cell,
    shared_strings,
    xf,
} from './helpers/biff8-workbook';

// Fonts 0-3 plain (index 4 is never written), 5 bold, 6 italic. XFs: 0 plain,
// 1 bold, 2 italic, 3 a date, 4 a custom "0.00", 5 a percent, 6 a missing font.
const GLOBALS = [
    font(false, false), font(false, false), font(false, false), font(false, false),
    font(true, false), font(false, true),
    xf(0, 0), xf(5, 0), xf(6, 0), xf(0, 14), xf(0, 164), xf(0, 10), xf(999, 0),
    number_format(164, '0.00'),
    shared_strings(['a', 'bb', '']),
];

const WORKBOOKS: Record<string, Buffer> = {
    'every cell record kind': biff8_workbook(GLOBALS, [{ name: 'A', records: [
        dimension(6, 8),
        number_cell(0, 0, 1.5), rk_cell(0, 1, 7, 1), shared_string_cell(0, 2, 1, 2), shared_string_cell(0, 3, 99),
        label_cell(1, 0, 'label', 1), boolerr_cell(1, 1, 1, false), boolerr_cell(1, 2, 0, false, 2),
        boolerr_cell(1, 3, 0x07, true), boolerr_cell(1, 4, 0x99, true), blank_cell(1, 5), blank_cell(1, 6, 1),
        formula_cell(2, 0, { number: 3.25 }, 3), formula_cell(2, 1, 'string', 1), formula_string('result'),
        formula_cell(2, 2, { boolean: true }), formula_cell(2, 3, { error: 0x2A }), formula_cell(2, 4, 'empty'),
        number_cell(3, 0, 45000, 3), number_cell(3, 1, 0.1 + 0.2), number_cell(3, 2, 1.005, 4),
        number_cell(3, 3, 0.25, 5), number_cell(3, 4, 3, 6), number_cell(3, 5, Number.NaN), number_cell(3, 6, -0),
        mulrk_cells(4, 0, [1, 2, 3, 4, 5, 6, 7, 8], 1), mulrk_cells(5, 2, [9, 10, 11]),
    ] }, { name: 'B', records: [dimension(2, 2), shared_string_cell(1, 1, 0)] }]),
    // The last record of a cell wins, a STRING included, however the cell was
    // written before; a STRING with no FORMULA before it writes nothing.
    'cells written more than once': biff8_workbook(GLOBALS, [{ name: 'A', records: [
        dimension(5, 5),
        number_cell(0, 0, 1), number_cell(0, 0, 2, 1), shared_string_cell(0, 0, 1),
        rk_cell(1, 1, 3, 1), blank_cell(1, 1),
        mulrk_cells(2, 0, [1, 2, 3, 4, 5]), mulrk_cells(2, 1, [7, 8], 2),
        formula_cell(3, 0, 'string'), number_cell(3, 0, 5), formula_string('late'), number_cell(3, 0, 9),
        label_cell(3, 0, 'after'), formula_cell(3, 1, 'string', 1), number_cell(3, 2, 1),
        formula_string('formula'), formula_string('orphan'),
        boolerr_cell(4, 4, 1, false), boolerr_cell(4, 4, 0, false, 1),
    ] }]),
    // The last DIMENSION wins; cells past it are dropped, though a bold one
    // there still counts as formatting, as it always has.
    'cells past the dimension': biff8_workbook(GLOBALS, [{ name: 'A', records: [
        dimension(3, 3), number_cell(0, 0, 1), number_cell(5, 0, 2, 1), number_cell(0, 9, 3, 1),
        mulrk_cells(1, 1, [1, 2, 3, 4], 1), dimension(4, 2), number_cell(3, 1, 4), label_cell(10, 10, 'far', 1),
    ] }]),
    'cells under merges': biff8_workbook(GLOBALS, [{ name: 'A', records: [
        dimension(8, 6),
        number_cell(0, 0, 1, 1), number_cell(0, 1, 2, 1), number_cell(1, 0, 3), number_cell(2, 2, 5),
        number_cell(3, 3, 6, 1), number_cell(4, 0, 7),
        merge_cells([[0, 1, 0, 1], [3, 4, 2, 3], [6, 7, 0, 5], [0, 0, 4, 5]]),
        number_cell(6, 1, 8, 1), number_cell(7, 4, 9, 1), number_cell(6, 0, 10),
    ] }]),
    // Its only bold cells sit under a merge, so the workbook has no formatting.
    'formatting only under a merge': biff8_workbook(GLOBALS, [{ name: 'A', records: [
        dimension(4, 4), merge_cells([[0, 3, 0, 3]]), number_cell(1, 1, 1, 1), number_cell(3, 3, 3, 2),
    ] }]),
};

describe('.xls cells held packed until a sheet is filled', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    for (const [name, buffer] of Object.entries(WORKBOOKS)) {
        it(`opens ${name} exactly as the densified parse reads it`, () => {
            const legacy = parse_xls(buffer);
            const source = new XlsDataSource(buffer);
            expect(source.meta().hasFormatting).toBe(legacy.data.hasFormatting);
            expect(source.warnings).toEqual(legacy.warnings);
            legacy.data.sheets.forEach((sheet, index) => {
                const old_store = build_store_old_way(sheet.rows, sheet.rowCount, sheet.columnCount);
                expect(source.meta().sheets[index].rowCount).toBe(sheet.rowCount);
                expect(source.read_rows(index, 0, sheet.rowCount).rows)
                    .toEqual(old_store.read_window(0, sheet.rowCount));
            });
        });
    }

    it('keeps the cases above meaningful', () => {
        const at = (name: string) => new XlsDataSource(WORKBOOKS[name]);
        const repeated = at('cells written more than once').read_rows(0, 0, 5).rows;
        expect(repeated.map((row) => row.map((cell) => cell?.formatted))).toEqual([
            ['bb', '', '', '', ''],
            ['', '', '', '', ''],
            ['1', '7', '8', '4', '5'],
            ['after', 'formula', '1', '', ''],
            ['', '', '', '', 'FALSE'],
        ]);
        expect(repeated[4][4]?.bold).toBe(true);
        expect(at('cells past the dimension').meta().hasFormatting).toBe(true);
        expect(at('formatting only under a merge').meta().hasFormatting).toBe(false);
    });

    it('opens a dense sheet without a keyed entry per cell', () => {
        // 300 rows of 255 numbers: 76,500 cells, of only 7 distinct values.
        const buffer = dense_mulrk_workbook(300, 255);
        const set = vi.spyOn(Map.prototype, 'set');
        const source = new XlsDataSource(buffer);
        const sets = set.mock.calls.length;
        set.mockRestore();
        // A map entry per cell took ~170 bytes of memory per cell at open,
        // 3.5 GB for a full 101 MB sheet. The store interns 7 values.
        expect(sets).toBeLessThan(1_000);
        expect(source.read_rows(0, 299, 1).rows[0].map((cell) => cell?.raw))
            .toEqual(Array.from({ length: 255 }, (_unused, c) => String((299 + c) % 7)));
    });
});
