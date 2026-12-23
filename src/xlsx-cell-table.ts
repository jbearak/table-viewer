// The cells of one .xlsx worksheet while it is being parsed, packed into typed
// arrays. A worksheet of a few million cells used to be held as a map from
// "row:col" to an object per cell, which cost several times what the file's
// finished store does and left the heap full of holes once it was dropped.

import type { CellData } from './types';
import type { PackedCellTable } from './data-source/cell-fill';
import { cell_has_formatting } from './data-source/cell-fill';
import { release_bytes } from './release-bytes';
import { rich_text_has_styles, type RichText } from './cell-content';
import {
    create_number_format_resolver,
    format_number_value,
    format_value,
    get_style,
    is_valid_excel_date_serial,
    number_format_is_date,
    serial_to_iso,
    type DateMode,
    type FontEntry,
    type XfEntry,
    type XlsxNumberFormat,
} from './spreadsheet-format';
import {
    font_style_bits,
    font_to_style,
    FONT_STYLE_BITS_RANGE,
    resolve_rich_text_runs,
    type ParsedXlsxString,
} from './xlsx-rich-text';

/** No value, or a value the format cannot show: `raw` is null. */
export const XLSX_CELL_BLANK = 0;
/** A numeric cell; the value is the number. */
export const XLSX_CELL_NUMBER = 1;
/** A shared string; the value is its index, which must exist. */
export const XLSX_CELL_SHARED = 2;
export const XLSX_CELL_BOOLEAN = 3;
/** Plain text written in the cell itself. */
const XLSX_CELL_TEXT = 4;
/** Anything with more to it (a formula, an error, a link): the cell itself. */
const XLSX_CELL_OBJECT = 5;

/** The workbook tables a cell's value and style are read through. */
export interface XlsxCellContext {
    readonly sst: readonly ParsedXlsxString[];
    readonly xfs: XfEntry[];
    readonly fonts: FontEntry[];
    readonly format_map: Map<number, string>;
    readonly datemode: DateMode;
}

interface CellStyle {
    readonly xf_index: number;
    readonly font: FontEntry;
    readonly number_format: XlsxNumberFormat | undefined;
    /** The two texts of dates already written out in this style, by serial. */
    dates?: Map<number, { readonly iso: string; readonly formatted: string }>;
}

/** Dates whose texts one worksheet keeps at hand: over ten years of days. */
const MAX_REMEMBERED_DATES = 4096;

export class XlsxCellTable implements PackedCellTable {
    length = 0;
    ascending = true;
    private rows: Int32Array;
    private cols: Uint16Array;
    private kinds: Uint8Array;
    private styles: Int32Array;
    private values: Float64Array;
    private readonly texts: string[] = [];
    private readonly objects: CellData[] = [];
    /** The distinct cell styles seen; `styles` indexes it. */
    private readonly style_list: CellStyle[] = [];
    private readonly style_slots = new Map<number, number>();
    /** Resolved runs by (shared string, font style); null for one that resolves to plain. */
    private readonly rich_cache = new Map<number, RichText | null>();
    private readonly number_format_for: (xf_index: number) => XlsxNumberFormat | undefined;
    private dates_remembered = 0;

    /** `capacity`: about how many cells to expect; the arrays grow past it. */
    constructor(private readonly context: XlsxCellContext, capacity: number) {
        const size = Math.max(16, Math.ceil(capacity));
        this.rows = new Int32Array(size);
        this.cols = new Uint16Array(size);
        this.kinds = new Uint8Array(size);
        this.styles = new Int32Array(size);
        this.values = new Float64Array(size);
        this.number_format_for = create_number_format_resolver(context.xfs, context.format_map, context.datemode);
    }

    /** The slot `add` takes for a cell's `s` attribute. */
    style_slot(xf_index: number): number {
        let slot = this.style_slots.get(xf_index);
        if (slot === undefined) {
            slot = this.style_list.length;
            this.style_list.push({
                xf_index,
                font: get_style(xf_index, this.context.xfs, this.context.fonts),
                number_format: this.number_format_for(xf_index),
            });
            this.style_slots.set(xf_index, slot);
        }
        return slot;
    }

    font(slot: number): FontEntry { return this.style_list[slot].font; }
    number_format(slot: number): XlsxNumberFormat | undefined { return this.style_list[slot].number_format; }

    /**
     * The runs of a shared string bound to a cell's font. Binding depends only
     * on the font's styles, so cells that share a string and those styles also
     * share one RichText, which the store's sparse extras keep by reference.
     */
    shared_rich(index: number, font: FontEntry): RichText | undefined {
        const parsed = this.context.sst[index];
        if (typeof parsed === 'string') return undefined;
        const key = index * FONT_STYLE_BITS_RANGE + font_style_bits(font);
        const cached = this.rich_cache.get(key);
        if (cached !== undefined) return cached ?? undefined;
        const rich = resolve_rich_text_runs(parsed, font_to_style(font));
        this.rich_cache.set(key, rich ?? null);
        return rich;
    }

    add(row: number, col: number, kind: number, slot: number, value: number): void {
        const at = this.length;
        if (at === this.rows.length) this.grow();
        if (at > 0 && this.ascending) {
            const before = this.rows[at - 1];
            if (row < before || (row === before && col <= this.cols[at - 1])) this.ascending = false;
        }
        this.rows[at] = row;
        this.cols[at] = col;
        this.kinds[at] = kind;
        this.styles[at] = slot;
        this.values[at] = value;
        this.length = at + 1;
    }

    add_text(row: number, col: number, slot: number, text: string): void {
        this.add(row, col, XLSX_CELL_TEXT, slot, this.texts.length);
        this.texts.push(text);
    }

    add_object(row: number, col: number, slot: number, cell: CellData): void {
        this.add(row, col, XLSX_CELL_OBJECT, slot, this.objects.length);
        this.objects.push(cell);
        if (cell.formula !== undefined) this.holds_formulas = true;
    }

    /** The record's cell, held from now on as an object the caller may change. */
    own_object(at: number): CellData {
        const cell = this.cell(at);
        if (this.kinds[at] !== XLSX_CELL_OBJECT) {
            this.kinds[at] = XLSX_CELL_OBJECT;
            this.values[at] = this.objects.length;
            this.objects.push(cell);
        }
        return cell;
    }

    row(at: number): number { return this.rows[at]; }
    col(at: number): number { return this.cols[at]; }

    /** Whether any record is a formula's cell. */
    holds_formulas = false;

    /** Whether the record is a formula's cell. */
    has_formula(at: number): boolean {
        return this.kinds[at] === XLSX_CELL_OBJECT && this.objects[this.values[at]].formula !== undefined;
    }

    cell(at: number): CellData {
        const value = this.values[at];
        const kind = this.kinds[at];
        if (kind === XLSX_CELL_OBJECT) return this.objects[value];
        if (kind === XLSX_CELL_NUMBER) return this.numeric_cell(value, this.styles[at]);
        const style = this.style_list[this.styles[at]];
        switch (kind) {
            case XLSX_CELL_SHARED: {
                const entry = this.context.sst[value];
                if (typeof entry === 'string') return styled_cell(entry, entry, undefined, style);
                const cell = styled_cell(entry.text, entry.text, undefined, style);
                const rich = this.shared_rich(value, style.font);
                if (rich) cell.richText = rich;
                return cell;
            }
            case XLSX_CELL_TEXT:
                return styled_cell(this.texts[value], this.texts[value], undefined, style);
            case XLSX_CELL_BOOLEAN:
                return styled_cell(value === 1, value === 1 ? 'TRUE' : 'FALSE', undefined, style);
            default:
                return styled_cell(null, '', undefined, style);
        }
    }

    /** A numeric cell's value as shown: a date format's serial becomes an ISO date. */
    numeric_cell(value: number, slot: number): CellData {
        const style = this.style_list[slot];
        const { xf_index, number_format } = style;
        const { xfs, format_map, datemode } = this.context;
        // A date column repeats few values, and writing one out is the
        // costliest step of making its cell.
        let date = style.dates?.get(value);
        if (date === undefined) {
            const formatted = number_format
                ? format_number_value(value, number_format)
                : format_value(value, xf_index, xfs, format_map, datemode);
            if (
                number_format === undefined
                || !number_format_is_date(number_format, value)
                || !is_valid_excel_date_serial(value, datemode)
            ) return styled_cell(value, formatted, undefined, style);
            date = { iso: serial_to_iso(value, datemode), formatted };
            if (this.dates_remembered < MAX_REMEMBERED_DATES) {
                this.dates_remembered += 1;
                (style.dates ??= new Map()).set(value, date);
            }
        }
        const cell = styled_cell(date.iso, date.formatted, 'date', style);
        cell.numericRaw = value;
        return cell;
    }

    has_formatting(at: number): boolean {
        const kind = this.kinds[at];
        if (kind === XLSX_CELL_OBJECT) return cell_has_formatting(this.objects[this.values[at]]);
        const { font, number_format } = this.style_list[this.styles[at]];
        if (number_format) return true;
        if (kind === XLSX_CELL_BLANK) return false;
        if (font.bold || font.italic || font.underline || font.strikethrough) return true;
        if (kind === XLSX_CELL_TEXT) return false;
        if (kind === XLSX_CELL_SHARED) {
            const index = this.values[at];
            if (typeof this.context.sst[index] === 'string') return false;
            const rich = this.shared_rich(index, font);
            return rich !== undefined && rich_text_has_styles(rich);
        }
        return cell_has_formatting(this.cell(at));
    }

    release(): void {
        for (const array of [this.rows, this.cols, this.kinds, this.styles, this.values]) release_bytes(array);
        this.length = 0;
    }

    private grow(): void {
        const size = Math.ceil(this.rows.length * 1.5);
        const grown = <T extends Uint8Array | Uint16Array | Int32Array | Float64Array>(old: T, made: T): T => {
            made.set(old);
            release_bytes(old);
            return made;
        };
        this.rows = grown(this.rows, new Int32Array(size));
        this.cols = grown(this.cols, new Uint16Array(size));
        this.kinds = grown(this.kinds, new Uint8Array(size));
        this.styles = grown(this.styles, new Int32Array(size));
        this.values = grown(this.values, new Float64Array(size));
    }
}

/** Built without spreads: this runs once per cell of a sheet. */
function styled_cell(
    raw: CellData['raw'],
    formatted: string,
    rawType: CellData['rawType'],
    { font, number_format }: CellStyle,
): CellData {
    const cell: CellData = { raw, formatted, rawType, bold: font.bold, italic: font.italic };
    if (font.underline) cell.underline = true;
    if (font.strikethrough) cell.strikethrough = true;
    if (number_format) cell.numberFormat = number_format;
    return cell;
}
