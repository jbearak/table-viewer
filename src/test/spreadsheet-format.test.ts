import SSF from 'ssf';
import { describe, it, expect } from 'vitest';
import {
    display_date_to_serial,
    format_number_value,
    format_value,
    format_xlsx_edit_preview,
    is_valid_excel_date_serial,
    number_format_is_date,
    number_format_section_for_value,
    resolve_number_format,
    serial_to_iso,
} from '../spreadsheet-format';
import { classify_xlsx_cell_value, fits_excel_number_precision } from '../xlsx-cell-value';

const MS_PER_DAY = 86400000;
const MIN_JS_DATE_MS = Date.UTC(-271821, 3, 20);
const MAX_JS_DATE_MS = Date.UTC(275760, 8, 13);
const EXCEL_1900_EPOCH_MS = Date.UTC(1899, 11, 31);
const EXCEL_1904_EPOCH_MS = Date.UTC(1904, 0, 1);

function get_test_bounds(datemode: 0 | 1): { min: number; max: number } {
    if (datemode === 1) {
        return {
            min: (MIN_JS_DATE_MS - EXCEL_1904_EPOCH_MS) / MS_PER_DAY,
            max: (MAX_JS_DATE_MS - EXCEL_1904_EPOCH_MS) / MS_PER_DAY,
        };
    }

    return {
        min: (MIN_JS_DATE_MS - EXCEL_1900_EPOCH_MS) / MS_PER_DAY,
        max: (MAX_JS_DATE_MS - EXCEL_1900_EPOCH_MS) / MS_PER_DAY + 1,
    };
}

describe('dirty XLSX number-format preview', () => {
    it('formats scalar numeric edits without changing their typed spelling', () => {
        expect(format_xlsx_edit_preview('9876.5', { code: '#,##0.00' }))
            .toBe('9,876.50');
        expect(format_xlsx_edit_preview('0.75', { code: '0%' })).toBe('75%');
    });

    it('shows what is typed into a Text-formatted cell unchanged', () => {
        expect(format_xlsx_edit_preview('1E10', { code: '@' })).toBe('1E10');
        expect(format_xlsx_edit_preview('1E10', { code: 'General' })).not.toBe('1E10');
    });

    it.each([
        '007',
        '007.5',
        '1234567890123456',
        '1e-400',
        'Infinity',
        '1,234.5',
    ])('keeps %s literal when save will preserve it as text', (value) => {
        expect(format_xlsx_edit_preview(value, { code: '#,##0.00' })).toBe(value);
    });

    it('formats an integer whose trailing zeros pass 15 digits as the number Excel stores', () => {
        // Excel keeps 15 significant digits; trailing zeros are not among them.
        const general = { code: 'General' };
        expect(format_xlsx_edit_preview('1000000000000000', general)).toBe('1E+15');
        expect(format_xlsx_edit_preview('1234567890123460', general)).toBe('1.23457E+15');
        expect(format_xlsx_edit_preview('-20000000000000000000', general)).toBe('-2E+19');
        expect(format_xlsx_edit_preview('1000000000000000', { code: '#,##0' }))
            .toBe('1,000,000,000,000,000');
        // Sixteen significant digits would lose the last one, so it stays text.
        expect(format_xlsx_edit_preview('1234567890123456', general)).toBe('1234567890123456');
    });

    it('formats ISO input only when its candidate section is date-like', () => {
        const date_first = { code: '[>40000]m/d/yyyy;0' };
        const number_first = { code: '[>50000]m/d/yyyy;0' };
        expect(format_xlsx_edit_preview('2024-01-15', date_first)).toBe('1/15/2024');
        expect(format_xlsx_edit_preview('2024-01-15', number_first)).toBe('2024-01-15');
        expect(number_format_is_date(date_first, 45306)).toBe(true);
        expect(number_format_is_date(number_first, 45306)).toBe(false);
    });

    it('uses the workbook date system for date previews', () => {
        expect(format_xlsx_edit_preview(
            '2024-01-15',
            { code: 'yyyy-mm-dd', date1904: true },
        )).toBe('2024-01-15');
    });

    it('selects mixed numeric/date sections before applying the 1904 date offset', () => {
        const format = { code: 'yyyy-mm-dd;0', date1904: true as const };
        expect(format_xlsx_edit_preview('12', format)).toBe('1904-01-13');
        expect(format_xlsx_edit_preview('-12', format)).toBe('12');
    });

    it('preserves existing boolean and native ISO-date scalar types', () => {
        expect(format_xlsx_edit_preview(' false ', { code: '0' }, { was_boolean: true }))
            .toBe('FALSE');
        expect(format_xlsx_edit_preview(
            '2024-01-15 12:30:00Z',
            { code: 'yyyy-mm-dd' },
            { was_iso_date: true },
        )).toBe('2024-01-15T12:30:00Z');
    });

    it('leaves rich/styled edits as exact text', () => {
        expect(format_xlsx_edit_preview('1234.5', { code: '#,##0.00' }, { force_text: true }))
            .toBe('1234.5');
    });

    it('resolves built-in and custom recipes but omits General and unknown formats', () => {
        const xfs = [
            { font_index: 0, format_index: 0 },
            { font_index: 0, format_index: 10 },
            { font_index: 0, format_index: 164 },
            { font_index: 0, format_index: 999 },
        ];
        const formats = new Map([[164, '#,##0.000']]);
        expect(resolve_number_format(0, xfs, formats, 0)).toBeUndefined();
        expect(resolve_number_format(1, xfs, formats, 0)?.code).toBe('0.00%');
        expect(resolve_number_format(2, xfs, formats, 1)).toEqual({
            code: '#,##0.000',
            date1904: true,
        });
        expect(resolve_number_format(3, xfs, formats, 0)).toBeUndefined();
    });

    it('resolves built-in formats through their fallbacks', () => {
        const xfs = [5, 41, 27].map((format_index) => ({ font_index: 0, format_index }));
        const currency = resolve_number_format(0, xfs, new Map(), 0);
        const accounting = resolve_number_format(1, xfs, new Map(), 0);
        const locale_date = resolve_number_format(2, xfs, new Map(), 0);
        expect(currency?.code).toBe('#,##0 ;(#,##0)');
        expect(format_xlsx_edit_preview('1234.5', currency!)).toBe('1,235 ');
        expect(accounting?.code).toContain('_(* #,##0_)');
        expect(format_xlsx_edit_preview('1234.5', accounting!)).toContain('1,235');
        expect(locale_date?.code).toBe('m/d/yy');
        expect(format_xlsx_edit_preview('2024-01-15', locale_date!)).toBe('1/15/24');
    });

    it('shows every built-in ID as before, and as General where there is none', () => {
        for (let id = 0; id <= 400; id += 1) {
            const xfs = [{ font_index: 0, format_index: id }];
            for (const value of [1234.25, -1234.25, 0, 0.75, 45000.6, 1234567.891]) {
                expect([id, value, format_value(value, 0, xfs, new Map(), 0)])
                    .toEqual([id, value, SSF.format(id, value)]);
            }
        }
    });

    it('reads a date in either date system, and shows nothing past the dates Excel has', () => {
        const shown = (code: string, value: number, date1904?: true) =>
            format_number_value(value, { code, ...(date1904 ? { date1904 } : {}) });
        expect(shown('dd.mm.yyyy', 45306)).toBe('15.01.2024');
        expect(shown('dd.mm.yyyy', 43844, true)).toBe('15.01.2024');
        expect(shown('yyyy-mm-dd', 60)).toBe('1900-02-29');
        expect(shown('yyyy-mm-dd', 2958465)).toBe('9999-12-31');
        expect(shown('yyyy-mm-dd', 2958466)).toBe('');
        expect(shown('yyyy-mm-dd', -1)).toBe('');
    });

    it('treats an elapsed time as a number, not a date', () => {
        expect(number_format_is_date({ code: '[h]:mm' }, 1.5)).toBe(false);
        expect(number_format_is_date({ code: '[h]:mm' })).toBe(false);
        expect(format_number_value(1.5, { code: '[h]:mm' })).toBe('36:00');
        // Past the last date of the 1904 system, but not past the last of a duration.
        const format = { code: '[h]:mm:ss', date1904: true as const };
        expect(format_number_value(2957004, format)).toBe('70968096:00:00');
        expect(format_number_value(2958466, format)).toBe('');
        expect(format_number_value(2957004.5, { ...format, code: 'h:mm' })).toBe('12:00');
        for (const code of ['yyyy-mm-dd', 'yyyy-mm-dd [h]:mm:ss', 'mmm h:mm']) {
            expect([code, format_number_value(2957004, { ...format, code })]).toEqual([code, '']);
        }
    });

    it('selects conditional sections without splitting quoted semicolons', () => {
        const code = '[Red][>10]"high;value";[<=10]0.00;"fallback"';
        expect(number_format_section_for_value(code, 11)).toContain('high;value');
        expect(number_format_section_for_value(code, 10)).toBe('[<=10]0.00');
    });

    it('picks a section by its condition, or the first where none holds', () => {
        const condition_second = { code: '0;[>40000]yyyy-mm-dd' };
        const two_conditions = { code: '[>50000]yyyy-mm-dd;[<0]0' };
        expect(number_format_is_date(condition_second, 45306)).toBe(true);
        expect(number_format_is_date(two_conditions, 45306)).toBe(true);
        expect(number_format_section_for_value(
            two_conditions.code,
            45306,
        )).toBe('[>50000]yyyy-mm-dd');
    });

    it('recognizes short formats with a trailing text section', () => {
        const format = { code: 'yyyy-mm-dd;0;@' };
        expect(number_format_is_date(format, 0)).toBe(true);
        expect(number_format_section_for_value(format.code, 0)).toBe('yyyy-mm-dd');
    });

    it('reads a condition with an exponent', () => {
        // Excel's grammar for a condition's number has one (MS-OI29500 §2.1.712, NFPartCondNum).
        const format = { code: '[>4.5E+4]0;yyyy-mm-dd' };
        expect(number_format_is_date(format, 45306)).toBe(false);
        expect(number_format_section_for_value(format.code, 45306)).toBe('[>4.5E+4]0');
        expect(format_number_value(45306, format)).toBe('45306');
        expect(format_number_value(44927, format)).toBe('2023-01-01');
    });

    it('does not split on a semicolon consumed by an underscore token', () => {
        const format = { code: '0_;yyyy-mm-dd' };
        expect(number_format_section_for_value(format.code, 45306))
            .toBe('0_;yyyy-mm-dd');
        expect(number_format_is_date(format, 45306)).toBe(true);
    });
});

describe('dates typed the way a date format shows them', () => {
    const typed = (value: string, code: string, date1904 = false) => classify_xlsx_cell_value(value, {
        datemode: date1904 ? 1 : 0,
        is_date_style: (serial) => number_format_is_date({ code }, serial),
        display_date_serial: (text) => display_date_to_serial(text, code, date1904 ? 1 : 0),
    });
    // 2023-06-02.
    const june_2 = { kind: 'number', text: '45079' };

    it('reads month/day/year in the order and separators of the format', () => {
        for (const value of ['6/2/23', '06/02/23', '6/2/2023', ' 06/02/2023 ']) {
            expect(typed(value, 'm/d/yy')).toEqual(june_2);
            expect(typed(value, 'mm/dd/yyyy')).toEqual(june_2);
        }
        expect(typed('2/6/23', 'd/m/yyyy')).toEqual(june_2);
        expect(typed('2.6.2023', 'dd.mm.yyyy')).toEqual(june_2);
        expect(typed('6-2-23', 'mm\\-dd\\-yy')).toEqual(june_2);
        expect(typed('6/2/23', '[$-409]m/d/yy')).toEqual(june_2);
        // Built-in 14 as a cell resolves it.
        expect(format_xlsx_edit_preview('6/2/2023', { code: 'm/d/yy' })).toBe('6/2/23');
    });

    it('reads English month names where the format shows them', () => {
        expect(typed('2-Jun-23', 'd-mmm-yy')).toEqual(june_2);
        expect(typed('2-june-2023', 'd-mmm-yy')).toEqual(june_2);
        expect(typed('June 2, 2023', 'mmmm d, yyyy')).toEqual(june_2);
        expect(typed('2-Jux-23', 'd-mmm-yy')).toEqual({ kind: 'string', text: '2-Jux-23' });
    });

    it('takes two-digit years as Excel does', () => {
        expect(typed('1/1/29', 'm/d/yy')).toEqual({ kind: 'number', text: '47119' });
        expect(typed('1/1/30', 'm/d/yy')).toEqual({ kind: 'number', text: '10959' });
    });

    it('accepts the date alone in a format that also shows a time', () => {
        expect(typed('6/2/23', 'm/d/yy h:mm')).toEqual(june_2);
        expect(typed('6/2/23', 'm/d/yyyy h:mm AM/PM')).toEqual(june_2);
        expect(typed('6/2/23', 'hh:mm m/d/yy')).toEqual(june_2);
        expect(typed('6/2/23', 'm/d/yy h:mm:ss.000')).toEqual(june_2);
        expect(typed('6/2/23 13:45', 'm/d/yy h:mm'))
            .toEqual({ kind: 'string', text: '6/2/23 13:45' });
    });

    it('reads a date only through the section that will show it', () => {
        // 2023-06-02 is below 50000, so the second section shows it.
        const code = '[>=50000]m/d/yy;d/m/yyyy';
        expect(typed('2/6/2023', code)).toEqual(june_2);
        expect(typed('6/2/2023', code)).toEqual({ kind: 'number', text: '44963' });
        expect(typed('1/1/2040', code)).toEqual({ kind: 'number', text: '51136' });
        expect(typed('6/2/23', '[>=50000]m/d/yy;0')).toEqual({ kind: 'string', text: '6/2/23' });
    });

    it('uses the workbook date system', () => {
        expect(typed('6/2/23', 'm/d/yy', true)).toEqual({ kind: 'number', text: '43617' });
    });

    it('leaves invalid dates, other orders, and other formats as text', () => {
        for (const [value, code] of [
            ['6/31/23', 'm/d/yy'],
            ['13/1/23', 'm/d/yy'],
            ['6/2/3', 'm/d/yy'],
            ['6-2-23', 'm/d/yy'],
            ['2023/6/2', 'm/d/yy'],
            ['6/2/23', 'mmm-yy'],
            ['6/2/23', '0.00'],
            ['6/2/23', 'General'],
            ['12:30', 'h:mm'],
        ]) {
            expect(typed(value, code)).toEqual({ kind: 'string', text: value });
        }
    });

    it('still reads ISO dates the same way', () => {
        expect(typed('2023-06-02', 'm/d/yy')).toEqual(june_2);
        expect(typed('2023-06-02', 'General')).toEqual({ kind: 'string', text: '2023-06-02' });
    });
});

describe('dates typed into more kinds of date format', () => {
    // 2023-06-01, a Thursday, unless a test says otherwise.
    const june_1 = 45078;
    const read = (
        value: string,
        code: string,
        current: { current_serial?: number; current_year?: number } = {},
    ) => display_date_to_serial(value, code, 0, { current_year: 2023, ...current });

    it('reads a date with or without the weekday a format shows', () => {
        const code = 'dddd, mmmm d, yyyy';
        for (const value of [
            'Thursday, June 1, 2023',
            'thu, JUNE 1, 2023',
            'June 1, 2023',
            // The weekday is not checked: the day, month and year decide.
            'Friday, June 1, 2023',
        ]) expect(read(value, code)).toBe(june_1);
        expect(read('Thursday, June 1, 2023', '[$-F800]dddd, mmmm dd, yyyy')).toBe(june_1);
        expect(read('6/1/23', 'dddd, m/d/yy')).toBe(june_1);
        expect(read('6/1/23 (Thu)', 'm/d/yy (ddd)')).toBe(june_1);
        expect(read('6/1/23', 'm/d/yy (ddd)')).toBe(june_1);
        expect(read('Thursdays, June 1, 2023', code)).toBeNull();
        expect(read('Thursday June 1, 2023', code)).toBeNull();
    });

    it('reads a month number or name where a format shows one letter of the month', () => {
        for (const value of ['1-6-23', '1-06-23', '1-Jun-23', '1-june-23']) {
            expect(read(value, 'd-mmmmm-yy')).toBe(june_1);
        }
        expect(read('1-J-23', 'd-mmmmm-yy')).toBeNull();
    });

    it('reads a month number where a format shows a month name', () => {
        expect(read('1-6-23', 'd-mmm-yy')).toBe(june_1);
        expect(read('June 1, 2023', 'mmmm d, yyyy')).toBe(june_1);
        expect(read('6 1, 2023', 'mmmm d, yyyy')).toBe(june_1);
        expect(read('1-13-23', 'd-mmm-yy')).toBeNull();
    });

    it('fills the parts a format leaves out from the cell\'s date', () => {
        // 2023-06-15: retyping what the cell shows keeps the 15th.
        expect(read('Jun-23', 'mmm-yy', { current_serial: 45092 })).toBe(45092);
        expect(read('Jul-23', 'mmm-yy', { current_serial: 45092 })).toBe(45122);
        expect(read('1-Jun', 'd-mmm', { current_serial: 43895 })).toBe(43983);
        // 2023-01-31 has no February counterpart, so the day stops at the 28th.
        expect(read('Feb-23', 'mmm-yy', { current_serial: 44957 })).toBe(44985);
        // A time of day on the cell's date is not kept.
        expect(read('Jun-23', 'mmm-yy', { current_serial: 45092.5 })).toBe(45092);
    });

    it('fills a missing day with 1 and a missing year with this year otherwise', () => {
        expect(read('Jun-23', 'mmm-yy')).toBe(june_1);
        expect(read('6/23', 'm/yy')).toBe(june_1);
        expect(read('June 2023', 'mmmm yyyy')).toBe(june_1);
        expect(read('1-Jun', 'd-mmm')).toBe(june_1);
        expect(read('1-Jun', 'd-mmm', { current_year: 2024 })).toBe(45444);
        expect(read('06/01', 'mm/dd')).toBe(june_1);
        expect(read('2/29', 'm/d')).toBeNull();
        expect(read('2/29', 'm/d', { current_year: 2024 })).toBe(45351);
    });

    it('defaults the year to the year it is now', () => {
        const year = new Date().getFullYear();
        const serial = display_date_to_serial('1-Jun', 'd-mmm', 0);
        expect(serial).toBe(display_date_to_serial(`1-Jun-${year}`, 'd-mmm-yyyy', 0));
    });

    it('leaves a format that shows only one of day, month and year as text', () => {
        for (const [value, code] of [
            ['2023', 'yyyy'],
            ['June', 'mmmm'],
            ['Thursday 1', 'dddd d'],
            ['1', 'd'],
            ['12:30', 'h:mm'],
            ['0623', 'mmyy'],
        ]) expect(read(value, code)).toBeNull();
    });

    it('reads words a format shows between the parts of a date', () => {
        for (const code of ['yyyy"年"m"月"d"日"', 'yyyy\\年m\\月d\\日', 'yyyy年m月d日']) {
            expect(read('2023年6月1日', code)).toBe(june_1);
        }
        expect(read('2023年6月1日', 'yyyy"年"m"月"d"日" h:mm')).toBe(june_1);
        expect(read('1 of June 2023', 'd "of" mmmm yyyy')).toBe(june_1);
        expect(read('1 OF june   2023', 'd "of" mmmm yyyy')).toBe(june_1);
        expect(read('1 of June 2023', 'd "of"  mmmm yyyy')).toBe(june_1);
        expect(read('Due 6/1/23', '"Due "m/d/yy')).toBe(june_1);
        expect(read('6/1/23', '"Due "m/d/yy')).toBe(june_1);
        expect(read('6/1/23 (est.)', 'm/d/yy" (est.)"')).toBe(june_1);
        expect(read('6/1/23 (estimated date)', 'm/d/yy" (estimated date)" h:mm')).toBe(june_1);
        expect(read('on 6/1/23', 'h:mm" on "m/d/yy')).toBe(june_1);
        expect(read('6/1/23', 'm/d/yy"T"h:mm')).toBeNull();
        expect(read('1 off June 2023', 'd "of" mmmm yyyy')).toBeNull();
        expect(read('1 June 2023', 'd "of" mmmm yyyy')).toBeNull();
        // Only English month names are read.
        expect(read('1 de junio de 2023', 'd "de" mmmm "de" yyyy')).toBeNull();
    });

    it('previews a date filled from the cell\'s date', () => {
        // 2020-03-05 puts June 1 in 2020, a Monday; this year it is a Thursday.
        const code = 'dddd, mmmm d';
        expect(format_xlsx_edit_preview('June 1', { code }, { current_date_serial: 43895 }))
            .toBe('Monday, June 1');
        expect(format_xlsx_edit_preview('June 1', { code }, { current_date_serial: 45092 }))
            .toBe('Thursday, June 1');
    });
});

describe('spreadsheet-format date serial guards', () => {
    it('converts valid in-range serials in both date modes', () => {
        expect(serial_to_iso(1, 0)).toContain('1900-01-01');
        expect(serial_to_iso(0, 1)).toContain('1904-01-01');
    });

    it('rejects non-finite serials', () => {
        expect(is_valid_excel_date_serial(Number.POSITIVE_INFINITY, 0)).toBe(false);
        expect(is_valid_excel_date_serial(Number.NaN, 1)).toBe(false);
        expect(() => serial_to_iso(Number.POSITIVE_INFINITY, 0)).toThrow('finite number');
    });

    it('rejects serials below the supported lower bound', () => {
        const { min } = get_test_bounds(1);
        expect(is_valid_excel_date_serial(min, 1)).toBe(true);
        expect(is_valid_excel_date_serial(min - 1, 1)).toBe(false);
    });

    it('rejects serials above the supported upper bound', () => {
        const { max } = get_test_bounds(0);
        expect(is_valid_excel_date_serial(max, 0)).toBe(true);
        expect(is_valid_excel_date_serial(max + 1, 0)).toBe(false);
    });

    it('throws a clear range error for finite but out-of-range serials', () => {
        const { max } = get_test_bounds(0);
        expect(() => serial_to_iso(max + 1, 0)).toThrow('out of range');
    });
});

describe('fits_excel_number_precision', () => {
    it('trims zeros around a long inner run of zeros in linear time', () => {
        // /0+$/ retried from every zero of the inner run; this took about 12 s.
        expect(fits_excel_number_precision(`0.1${'0'.repeat(200_000)}1`)).toBe(false);
        expect(fits_excel_number_precision(`000123${'0'.repeat(200_000)}`)).toBe(true);
        expect(fits_excel_number_precision('0.000')).toBe(true);
    });
});
