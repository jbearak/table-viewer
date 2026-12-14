import type { XlsxNumberFormat } from './spreadsheet-format';
import { is_plain_record } from './plain-record';

/** The presentation a cut moves with its value (see `CsvDirtyEntry.movedFrom.format`). */
export interface MovedCellFormat {
    readonly numberFormat?: XlsxNumberFormat;
    readonly bold?: true;
    readonly italic?: true;
    readonly underline?: true;
    readonly strikethrough?: true;
}

const MOVED_FORMAT_FLAGS = ['bold', 'italic', 'underline', 'strikethrough'] as const;
/** Bound on the presentation sent to the grid. */
const MAX_MOVED_NUMBER_FORMAT_LENGTH = 1024;

/** A move's `format`, validated and owned, or undefined. */
export function sanitized_moved_cell_format(value: unknown): MovedCellFormat | undefined {
    if (!is_plain_record(value)) return undefined;
    const out: { -readonly [K in keyof MovedCellFormat]: MovedCellFormat[K] } = {};
    for (const [key, field] of Object.entries(value)) {
        if (key === 'numberFormat') {
            if (!is_plain_record(field) || typeof field.code !== 'string'
                || field.code.length > MAX_MOVED_NUMBER_FORMAT_LENGTH
                || (field.date1904 !== undefined && field.date1904 !== true)
                || Object.keys(field).some((name) => name !== 'code' && name !== 'date1904')) return undefined;
            out.numberFormat = field.date1904 === true ? { code: field.code, date1904: true } : { code: field.code };
        } else if ((MOVED_FORMAT_FLAGS as readonly string[]).includes(key) && field === true) {
            out[key as typeof MOVED_FORMAT_FLAGS[number]] = true;
        } else {
            return undefined;
        }
    }
    return out;
}

export function moved_cell_formats_equal(left: MovedCellFormat | undefined, right: MovedCellFormat | undefined): boolean {
    if (left === undefined || right === undefined) return left === right;
    return left.numberFormat?.code === right.numberFormat?.code
        && left.numberFormat?.date1904 === right.numberFormat?.date1904
        && MOVED_FORMAT_FLAGS.every((flag) => left[flag] === right[flag]);
}
