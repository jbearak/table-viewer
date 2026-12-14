import { text_styles_equal, type CellTextStyle, type RichTextRun } from './cell-content';
import type { DateMode } from './spreadsheet-format';
import { is_xlsx_formula_text } from './xlsx-formula';

const MS_PER_DAY = 86400000;
const EXCEL_1900_EPOCH_MS = Date.UTC(1899, 11, 31);
const EXCEL_1904_EPOCH_MS = Date.UTC(1904, 0, 1);

/**
 * Excel accepts a narrow set of unambiguous date spellings. Locale-sensitive
 * dates stay strings rather than being guessed incorrectly.
 */
const ISO_DATE_RE
    = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Convert an ISO date string to an Excel serial, or null if it is not valid. */
export function iso_to_serial(text: string, datemode: DateMode): number | null {
    // Excel serials are naive wall-clock values, so an accepted timezone suffix
    // does not shift the visible date/time.
    const m = ISO_DATE_RE.exec(text.trim());
    if (!m) return null;
    const [, y, mo, d, hh, mm, ss, ms] = m;
    const year = Number(y), month = Number(mo), day = Number(d);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const hour = hh ? Number(hh) : 0;
    const minute = mm ? Number(mm) : 0;
    const second = ss ? Number(ss) : 0;
    if (hour > 23 || minute > 59 || second > 59) return null;
    const utc = Date.UTC(
        year, month - 1, day, hour, minute, second,
        ms ? Number(ms.padEnd(3, '0')) : 0,
    );
    if (!Number.isFinite(utc)) return null;
    const back = new Date(utc);
    if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) {
        return null;
    }
    if (datemode === 1) return (utc - EXCEL_1904_EPOCH_MS) / MS_PER_DAY;
    const serial = (utc - EXCEL_1900_EPOCH_MS) / MS_PER_DAY;
    return serial >= 60 ? serial + 1 : serial;
}

/**
 * Excel's numeric literal grammar, excluding redundant leading zeros so IDs and
 * account numbers keep the spelling the user typed.
 */
const NUMBER_RE = /^[+-]?((0|[1-9]\d*)(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
/** Excel keeps 15 significant digits of a number and zeroes the rest. */
const MAX_EXACT_DIGITS = 15;

/** Exact value/runs rule used when an XLSX edit chooses formula storage. */
/**
 * The raw text a typed number reads back as once saved and re-read (`1e3`
 * reads back as `1000`, `1.50` as `1.5`), or undefined when the text would not
 * be written as a number. Dates are not considered.
 */
export function xlsx_number_read_back(value: string): string | undefined {
    const trimmed = value.trim();
    if (!NUMBER_RE.test(trimmed)) return undefined;
    const n = Number(trimmed);
    const underflowed = n === 0 && /[1-9]/.test(trimmed.replace(/[eE][+-]?\d+$/, ''));
    if (!Number.isFinite(n) || underflowed || !fits_excel_number_precision(trimmed)) return undefined;
    return String(n);
}

export function xlsx_edit_writes_formula(
    value: string,
    runs: readonly RichTextRun[] | undefined,
    force_text = false,
): boolean {
    return !force_text && runs === undefined && is_xlsx_formula_text(value);
}

/**
 * Whether a numeric literal survives Excel's 15 significant digits unchanged.
 * Zeros before the first nonzero digit or after the last one are not
 * significant, so 1000000000000000 (1E+15) fits and 1234567890123456 does not.
 */
export function fits_excel_number_precision(text: string): boolean {
    const digits = text.replace(/[eE][+-]?\d+$/, '').replace(/[^0-9]/g, '');
    // Index scans, not /0+$/, which is quadratic on a long inner run of zeros.
    let start = 0;
    let end = digits.length;
    while (start < end && digits.charCodeAt(start) === 0x30) start += 1;
    while (end > start && digits.charCodeAt(end - 1) === 0x30) end -= 1;
    return end - start <= MAX_EXACT_DIGITS;
}

/**
 * These are the finite numbers an XLSX reader can give Copy, but which
 * the 15-digit rule for typed text would otherwise store as strings.
 * Accept only the exact spelling produced by String(number).
 */
export function needs_copied_number(value: string): boolean {
    if (value.length <= MAX_EXACT_DIGITS) return false;
    const number = Number(value);
    return Number.isFinite(number) && String(number) === value && !fits_excel_number_precision(value);
}

function boolean_literal(value: string): '1' | '0' | null {
    const text = value.trim().toUpperCase();
    if (text === 'TRUE') return '1';
    if (text === 'FALSE') return '0';
    return null;
}

/** Whether runs carry styling beyond the cell font and must be saved as rich text. */
export function xlsx_runs_require_inline_string(
    runs: readonly RichTextRun[],
    cell_style: CellTextStyle | undefined,
): boolean {
    return runs.length > 0
        && !runs.every((run) => text_styles_equal(run.style, cell_style));
}

export interface XlsxValueClassificationContext {
    readonly datemode: DateMode;
    readonly is_date_style: (serial: number) => boolean;
    /**
     * The serial of text written the way the cell's date format shows dates
     * (`6/1/23` under `m/d/yy`), or null. Absent: only ISO dates are read.
     */
    readonly display_date_serial?: (text: string) => number | null;
    readonly was_boolean?: boolean;
    readonly was_iso_date?: boolean;
    /** The cell's number format is Text (`@`); see {@link is_text_number_format}. */
    readonly is_text_format?: boolean;
    /** A verified copy of an existing numeric scalar, independent of its display format. */
    readonly copiedNumber?: true;
}

/**
 * Whether a number format code is Excel's Text format. Excel keeps whatever
 * is typed into such a cell as text, so `00123`, `1E10` and `TRUE` stay as typed.
 */
export function is_text_number_format(code: string | undefined): boolean {
    return code === '@';
}

export type XlsxValueClassification =
    | { readonly kind: 'empty' }
    | { readonly kind: 'number'; readonly text: string }
    | { readonly kind: 'string'; readonly text: string }
    | { readonly kind: 'boolean'; readonly text: '1' | '0' }
    | { readonly kind: 'iso-date'; readonly text: string };

/** Classify typed text exactly once for both XLSX save and dirty-cell preview. */
export function classify_xlsx_cell_value(
    value: string,
    context: XlsxValueClassificationContext,
): XlsxValueClassification {
    if (value === '') return { kind: 'empty' };
    if (context.is_text_format) return { kind: 'string', text: value };
    if (context.copiedNumber && needs_copied_number(value)) return { kind: 'number', text: value };

    const serial = iso_to_serial(value, context.datemode);
    if (context.was_iso_date && serial !== null) {
        return { kind: 'iso-date', text: value.trim().replace(' ', 'T') };
    }

    if (context.was_boolean) {
        const bool = boolean_literal(value);
        if (bool !== null) return { kind: 'boolean', text: bool };
    }

    if (serial !== null && serial >= 0 && context.is_date_style(serial)) {
        return { kind: 'number', text: String(serial) };
    }

    const shown = serial === null ? context.display_date_serial?.(value) ?? null : null;
    if (shown !== null && shown >= 0 && context.is_date_style(shown)) {
        return { kind: 'number', text: String(shown) };
    }

    const trimmed = value.trim();
    if (NUMBER_RE.test(trimmed)) {
        const n = Number(trimmed);
        const underflowed = n === 0 && /[1-9]/.test(trimmed.replace(/[eE][+-]?\d+$/, ''));
        if (Number.isFinite(n) && !underflowed && fits_excel_number_precision(trimmed)) {
            return { kind: 'number', text: trimmed };
        }
    }

    return { kind: 'string', text: value };
}
