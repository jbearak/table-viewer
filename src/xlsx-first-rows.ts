// The first rows of one worksheet, read well before the whole workbook is: the
// package is cut down to those rows, the strings they name and what follows
// the cells (merges, links), and the ordinary parser reads that. A worksheet
// written in any way that leaves the cut in doubt gives nothing, and is only
// shown once it is read whole.
import { createHash } from 'node:crypto';
import { XlsxDataSource } from './data-source/xlsx-source';
import {
    find_first_element,
    find_tag_end,
    get_tag_attr,
    index_of_bytes,
    is_self_closing,
    is_tag_boundary,
    scan_rows,
    starts_with_bytes,
    utf8_text,
} from './ooxml-worksheet-scan';
import { parse_cell_ref, worksheet_part_entries_from_package } from './parse-xlsx';
import { GRID_PAGE_ROWS } from './data-source/row-text-weight';
import { ZipPackage } from './zip-package';

/** Whole grid pages: fewer of a wide sheet, but at least one. */
const MAX_FIRST_PAGES = 5;
const MAX_FIRST_CELLS = 50_000;

export interface XlsxFirstRows {
    /** The workbook with only these rows of one sheet; its other sheets are empty. */
    readonly source: XlsxDataSource;
    readonly sheetIndex: number;
    /** Every row below this one is in `source` as the whole workbook has it. */
    readonly rows: number;
}

const EMPTY_WORKSHEET = Buffer.from(
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>',
);

export async function read_xlsx_first_rows(raw: Uint8Array, sheet_index: number): Promise<XlsxFirstRows | undefined> {
    try {
        const zip = ZipPackage.open(raw);
        const paths = worksheet_part_entries_from_package(zip).map(({ path }) => `/${path}`);
        const path = paths[sheet_index];
        const xml = path === undefined ? null : zip.read(path);
        const cut = xml === null ? undefined : first_rows_of(xml);
        if (cut === undefined) return undefined;
        const strings = needed_strings(zip, cut.xml);
        if (strings === undefined) return undefined;
        for (const other of paths) zip.replace(other, other === path ? cut.xml : EMPTY_WORKSHEET);
        zip.replace(SHARED_STRINGS, strings);
        const source = await XlsxDataSource.create(zip);
        const sheet = source.meta().sheets[sheet_index];
        // The rows left out can neither widen the sheet the file declares nor
        // lengthen it. One heavy enough to need smaller grid pages is left to
        // the whole read, which weighs every row.
        return sheet.rowCount === cut.row_count && sheet.columnCount === cut.column_count
            && sheet.estimatedRowBytes === undefined && source.warnings.length === 0
            ? { source, sheetIndex: sheet_index, rows: cut.rows }
            : undefined;
    } catch {
        // The whole read says what is wrong with the file.
        return undefined;
    }
}

/** Equal for two sources whose sheet has the same shape and the same first rows. */
export function xlsx_first_rows_signature({ source, sheetIndex, rows }: XlsxFirstRows): string {
    const { name, worksheetId, rowCount, columnCount, merges, hyperlinkRanges } = source.meta().sheets[sheetIndex];
    return createHash('sha256').update(JSON.stringify([
        name, worksheetId, rowCount, columnCount, merges, hyperlinkRanges, source.read_rows(sheetIndex, 0, rows).rows,
    ])).digest('hex');
}

interface CutWorksheet {
    readonly xml: Uint8Array;
    readonly rows: number;
    /** The extent `<dimension>` declares, which the last row is within. */
    readonly row_count: number;
    readonly column_count: number;
}

const ROOT = '<worksheet';
const SHEET_DATA = '<sheetData>';
const SHEET_DATA_END = '</sheetData>';

function first_rows_of(xml: Uint8Array): CutWorksheet | undefined {
    const root = plain_utf8_root(xml, ROOT);
    if (root === undefined) return undefined;
    // Markup inside a comment, a CDATA section or an alternative is not the
    // sheet's own, and could hold a row or an end tag.
    if (['!--', ']]>', '?>', 'lternateContent'].some((mark) => index_of_bytes(xml, mark, root) !== -1)) return undefined;
    const open = index_of_bytes(xml, SHEET_DATA, root);
    const bytes = Buffer.from(xml.buffer, xml.byteOffset, xml.byteLength);
    const close = bytes.lastIndexOf(SHEET_DATA_END);
    if (open === -1 || close < open) return undefined;
    const dimension = find_first_element(xml, 'dimension', root, open);
    const [, end] = (dimension && get_tag_attr(xml, dimension.start, dimension.inner_start, 'ref'))?.split(':') ?? [];
    const last_cell = end === undefined ? null : parse_cell_ref(end);
    if (last_cell === null) return undefined;
    const row_count = last_cell.row + 1;
    const column_count = last_cell.col + 1;
    const pages = Math.floor(MAX_FIRST_CELLS / column_count / GRID_PAGE_ROWS);
    // And the row a header takes from the first page.
    const wanted = Math.min(MAX_FIRST_PAGES, Math.max(1, pages)) * GRID_PAGE_ROWS + 1;

    // Every row is looked at: one out of order further down could name a row
    // already shown.
    // `<` and `r` are everywhere in a worksheet, `ow` almost only here.
    let row = 0;
    let cut = close;
    for (let at = bytes.indexOf('ow', open); at !== -1 && at < close; at = bytes.indexOf('ow', at + 2)) {
        if (xml[at - 1] !== 0x72 || xml[at - 2] !== 0x3c) continue;
        const next = row_number(xml, at - 2, close);
        if (next === undefined || next <= row) return undefined;
        row = next;
        if (row > wanted && cut === close) cut = at - 2;
    }
    if (row === 0 || row > row_count) return undefined;
    return {
        xml: Buffer.concat([xml.subarray(0, cut), xml.subarray(close)]),
        rows: Math.min(wanted, row_count),
        row_count,
        column_count,
    };
}

/** The number a `<row` tag at `start` gives, or undefined when it gives none. */
function row_number(xml: Uint8Array, start: number, to: number): number | undefined {
    if (!is_tag_boundary(xml[start + 4])) return undefined;
    // `<row r="12"`, as almost every writer has it, read without decoding.
    if (starts_with_bytes(xml, ' r="', start + 4)) {
        let row = 0;
        for (let at = start + 8; at < to; at += 1) {
            if (xml[at] === 0x22) return row;
            const digit = xml[at] - 0x30;
            if (digit < 0 || digit > 9) return undefined;
            row = row * 10 + digit;
        }
        return undefined;
    }
    const tag_end = find_tag_end(xml, start, to);
    const reference = tag_end === -1 ? null : get_tag_attr(xml, start, tag_end, 'r');
    return reference !== null && /^\d+$/.test(reference) ? Number(reference) : undefined;
}

/** Where the root element starts, when it is unprefixed and the part is plain UTF-8. */
function plain_utf8_root(xml: Uint8Array, root: string): number | undefined {
    const start = index_of_bytes(xml, root);
    if (start === -1 || start > 1024 || !is_tag_boundary(xml[start + root.length])) return undefined;
    const prolog = utf8_text(xml, 0, start).replace(/^\uFEFF/, '');
    const declared = /^\s*(?:<\?xml\s[^?]*\?>\s*)?$/.test(prolog);
    const encoding = /\bencoding\s*=\s*["']([^"']*)["']/.exec(prolog)?.[1];
    return declared && (encoding === undefined || /^utf-?8$/i.test(encoding)) ? start : undefined;
}

const SHARED_STRINGS = '/xl/sharedStrings.xml';

/**
 * The shared strings part with only the items the cells of `sheet` name; the
 * others before the last of them are left empty, so each keeps its index.
 * Undefined when a cell of `sheet` depends on something left out.
 */
function needed_strings(zip: ZipPackage, sheet: Uint8Array): Uint8Array | undefined {
    const wanted = new Set<number>();
    const masters = new Set<string>();
    const followers = new Set<string>();
    const from = index_of_bytes(sheet, SHEET_DATA) + SHEET_DATA.length;
    scan_rows(sheet, from, index_of_bytes(sheet, SHEET_DATA_END, from), {
        on_cell: (_row, _col, cell) => {
            const inside = (name: string) => find_first_element(sheet, name, cell.inner_start, cell.inner_end);
            if (get_tag_attr(sheet, cell.start, cell.inner_start, 't') === 's') {
                const value = inside('v');
                const index = value ? parseInt(utf8_text(sheet, value.inner_start, value.inner_end), 10) : NaN;
                // An empty `<v/>` names none.
                if (index >= 0) wanted.add(index);
            }
            const formula = inside('f');
            if (!formula || get_tag_attr(sheet, formula.start, formula.inner_start, 't') !== 'shared') return;
            const group = get_tag_attr(sheet, formula.start, formula.inner_start, 'si') ?? '';
            (formula.inner_end > formula.inner_start ? masters : followers).add(group);
        },
    });
    // A shared formula is written in full in one cell, which may be lower down.
    for (const group of followers) if (!masters.has(group)) return undefined;

    const xml = zip.read(SHARED_STRINGS);
    if (xml === null || wanted.size === 0) return Buffer.from('<sst/>');
    const root = plain_utf8_root(xml, '<sst');
    if (root === undefined) return undefined;
    const parts: Uint8Array[] = [xml.subarray(root, find_tag_end(xml, root) + 1)];
    const last = Math.max(...wanted);
    let index = 0;
    let at = root + 4;
    for (; index <= last; index += 1) {
        const start = index_of_bytes(xml, '<si', at);
        const tag_end = start === -1 ? -1 : find_tag_end(xml, start);
        // A cell that names a string past the last shows blank.
        if (tag_end === -1) break;
        if (!is_tag_boundary(xml[start + 3])) return undefined;
        const end = is_self_closing(xml, start, tag_end)
            ? tag_end + 1 : index_of_bytes(xml, '</si>', tag_end) + '</si>'.length;
        if (end < tag_end) return undefined;
        parts.push(wanted.has(index) ? xml.subarray(start, end) : EMPTY_ITEM);
        at = end;
    }
    if (['!--', ']]>', '?>'].some((mark) => index_of_bytes(xml, mark, root, at) !== -1)) return undefined;
    return Buffer.concat([...parts, Buffer.from('</sst>')]);
}

const EMPTY_ITEM = Buffer.from('<si/>');
