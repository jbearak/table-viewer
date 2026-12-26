import type { CellHyperlink, RichText } from '../cell-content';
import type { RenderedCell } from './interface';

const NULL_IDX = -1;
/** The raw text is that of the number in the column's `numbers`. */
const NUMBER_IDX = -2;
/** Whole numbers below this repeat, so their text is pooled like any other:
 *  that reads faster than making it again, and needs no `numbers`. */
const POOLED_NUMBER_LIMIT = 10_000;
const BOLD = 1, ITALIC = 2, UNDERLINE = 4, STRIKETHROUGH = 8, HAS_EXTRAS = 16;
const FORMULA_RESULT_PENDING = 32, DATE_1904 = 64, XLSX_ISO_DATE = 128;
const TYPE_STRING = 1, TYPE_NUMBER = 2, TYPE_BOOLEAN = 3, TYPE_EMPTY = 4, TYPE_DATE = 5,
    TYPE_ERROR = 6;
/** The `rawType` each TYPE_* stands for; 0 is a cell given none. */
const DECODED_TYPES: readonly RenderedCell['rawType'][]
    = [undefined, 'string', 'number', 'boolean', 'empty', 'date', 'error'];

/** Sparse per-cell metadata that only exceptional cells carry. Immutable
 *  objects supplied by the parser are stored by reference and shared with
 *  every materialized RenderedCell. */
interface CellExtras {
    richText?: RichText;
    hyperlink?: CellHyperlink;
    hyperlinkRangeOffset?: number;
    formula?: string;
}

/** One column's values by row. Most columns need only `rawIdx`, so the rest are
 *  allocated for a column when one of its cells first uses them. */
interface StoredColumn {
    /** Pool index of the raw text, NUMBER_IDX, or NULL_IDX for a null cell. */
    readonly rawIdx: Int32Array;
    /** Numbers whose raw text is `String(number)`: 8 bytes, where the text of
     *  a number seen once costs a string and a pool entry. */
    numbers?: Float64Array;
    /** Pool index of a display text that differs from the raw text, else NULL_IDX. */
    fmtIdx?: Int32Array;
    numberFormatIdx?: Int32Array;
    /** For display-text cells with an underlying scalar, else NaN. */
    numericRaw?: Float64Array;
}

/** A store's cells as plain data, for another thread to rebuild it from. */
export interface ColumnarStoreParts {
    readonly rows: number;
    readonly cols: number;
    /** Each string's index in the workbook's own list (`SharedStrings`). */
    readonly pool: Int32Array;
    readonly columns: readonly StoredColumn[];
    readonly flags: Uint8Array;
    readonly types: Uint8Array;
    readonly extras: ReadonlyMap<number, CellExtras>;
}

/**
 * The strings of a workbook's sheets, listed once. The sheets share them, but
 * a string copied to another thread is a new one every time it is named.
 */
export class SharedStrings {
    readonly list: string[] = [];
    private readonly index = new Map<string, number>();

    /** The place in the list of each string of one sheet's pool, which holds none twice. */
    add(pool: readonly string[], is_last_sheet: boolean): Int32Array {
        return Int32Array.from(pool, (text) => {
            const known = this.index.get(text);
            if (known !== undefined) return known;
            const index = this.list.push(text) - 1;
            // Looking a string up costs more memory than most strings do.
            if (!is_last_sheet) this.index.set(text, index);
            return index;
        });
    }
}

export class ColumnarStore {
    private constructor(
        private readonly rows: number,
        private readonly cols: number,
        private readonly pool: string[],
        private readonly columns: readonly StoredColumn[],
        /** Keyed, like `types`, by linear cell index (row * cols + col). */
        private readonly flags: Uint8Array,
        private readonly types: Uint8Array,
        /** Keyed by linear cell index (row * cols + col). */
        private readonly extras: ReadonlyMap<number, CellExtras>,
    ) {}

    static from_parts(
        { rows, cols, pool, columns, flags, types, extras }: ColumnarStoreParts,
        strings: readonly string[],
    ): ColumnarStore {
        return new ColumnarStore(rows, cols, Array.from(pool, (index) => strings[index]), columns, flags, types, extras);
    }

    /** The store's own arrays, not copies: once they are moved to another thread, this store is empty. */
    parts(strings: SharedStrings, is_last_sheet: boolean): ColumnarStoreParts {
        const { rows, cols, columns, flags, types, extras } = this;
        return { rows, cols, pool: strings.add(this.pool, is_last_sheet), columns, flags, types, extras };
    }

    get poolSize(): number { return this.pool.length; }
    get rowCount(): number { return this.rows; }
    get colCount(): number { return this.cols; }

    read_window(start_row: number, count: number): (RenderedCell | null)[][] {
        const start = Math.max(0, Math.min(start_row, this.rows));
        const end = Math.min(start + count, this.rows);
        const out: (RenderedCell | null)[][] = [];
        for (let r = start; r < end; r++) {
            const row: (RenderedCell | null)[] = [];
            for (let c = 0; c < this.cols; c++) {
                row.push(this.read_cell(r, c));
            }
            out.push(row);
        }
        return out;
    }

    /** Materialize full rows by absolute index without visiting intervening rows. */
    read_rows_indexed(row_indices: ArrayLike<number>): (RenderedCell | null)[][] {
        for (let position = 0; position < row_indices.length; position++) {
            const row = row_indices[position];
            if (!Number.isInteger(row) || row < 0 || row >= this.rows) {
                throw new RangeError(`row index ${row} out of range (${this.rows} rows)`);
            }
        }
        return Array.from(row_indices, (row) => {
            const cells: (RenderedCell | null)[] = [];
            for (let column = 0; column < this.cols; column++) {
                cells.push(this.read_cell(row, column));
            }
            return cells;
        });
    }

    /** Materialize a compact projection without visiting unrelated cells. */
    read_columns(
        start_row: number,
        count: number,
        column_indices: readonly number[],
    ): (RenderedCell | null)[][] {
        for (const column of column_indices) {
            if (!Number.isInteger(column) || column < 0 || column >= this.cols) {
                throw new RangeError(`column index ${column} out of range (${this.cols} columns)`);
            }
        }
        const start = Math.max(0, Math.min(start_row, this.rows));
        const end = Math.min(start + count, this.rows);
        const out: (RenderedCell | null)[][] = [];
        for (let r = start; r < end; r++) {
            const row: (RenderedCell | null)[] = [];
            for (const c of column_indices) {
                row.push(this.read_cell(r, c));
            }
            out.push(row);
        }
        return out;
    }

    private read_cell(row: number, column: number): RenderedCell | null {
        const stored = this.columns[column];
        const raw_index = stored.rawIdx[row];
        if (raw_index === NULL_IDX) return null;
        const index = row * this.cols + column;
        const flags = this.flags[index];
        const format_text_index = stored.fmtIdx === undefined ? NULL_IDX : stored.fmtIdx[row];
        const raw = raw_index === NUMBER_IDX ? String(stored.numbers![row]) : this.pool[raw_index];
        const cell: RenderedCell = {
            raw,
            formatted: format_text_index === NULL_IDX ? raw : this.pool[format_text_index],
            bold: (flags & BOLD) !== 0,
            italic: (flags & ITALIC) !== 0,
            rawType: DECODED_TYPES[this.types[index]],
        };
        if ((flags & UNDERLINE) !== 0) cell.underline = true;
        if ((flags & STRIKETHROUGH) !== 0) cell.strikethrough = true;
        const format_index = stored.numberFormatIdx === undefined ? NULL_IDX : stored.numberFormatIdx[row];
        if (format_index !== NULL_IDX) {
            cell.numberFormat = {
                code: this.pool[format_index],
                ...((flags & DATE_1904) !== 0 ? { date1904: true as const } : {}),
            };
        }
        if ((flags & XLSX_ISO_DATE) !== 0) cell.xlsxIsoDate = true;
        if ((flags & FORMULA_RESULT_PENDING) !== 0) cell.formulaResultPending = true;
        if (stored.numericRaw !== undefined && !Number.isNaN(stored.numericRaw[row])) {
            cell.numericRaw = stored.numericRaw[row];
        }
        // The HAS_EXTRAS bit keeps plain-cell reads off the map entirely, so
        // one linked cell doesn't turn every read into a hash probe.
        if ((flags & HAS_EXTRAS) !== 0) {
            const extras = this.extras.get(index);
            if (extras?.richText) cell.richText = extras.richText;
            if (extras?.hyperlink) cell.hyperlink = extras.hyperlink;
            if (extras?.hyperlinkRangeOffset) cell.hyperlinkRangeOffset = extras.hyperlinkRangeOffset;
            if (extras?.formula) cell.formula = extras.formula;
        }
        return cell;
    }

    static Builder = class {
        private readonly pool: string[] = [''];           // index 0 = ""
        private readonly poolMap = new Map<string, number>([['', 0]]);
        private readonly columns: StoredColumn[] = [];
        private readonly flags: Uint8Array;
        private readonly types: Uint8Array;
        private readonly extras = new Map<number, CellExtras>();

        constructor(private readonly rows: number, private readonly cols: number) {
            const n = rows * cols;
            for (let c = 0; c < cols; c++) {
                this.columns.push({
                    rawIdx: new Int32Array(rows).fill(NULL_IDX),
                    numbers: undefined,
                    fmtIdx: undefined,
                    numberFormatIdx: undefined,
                    numericRaw: undefined,
                });
            }
            this.flags = new Uint8Array(n);
            this.types = new Uint8Array(n);
        }

        private intern(s: string): number {
            let idx = this.poolMap.get(s);
            if (idx === undefined) { idx = this.pool.length; this.pool.push(s); this.poolMap.set(s, idx); }
            return idx;
        }

        /** `number`: the number `cell.raw` is the `String` of, when it is one. */
        set(r: number, c: number, cell: RenderedCell | null, number?: number): void {
            const i = r * this.cols + c;
            if (r < 0 || r >= this.rows || c < 0 || c >= this.cols) {
                throw new RangeError(`cell (${r},${c}) out of bounds for ${this.rows}x${this.cols} store`);
            }
            // Overwrites are rare (fills write each index once), so only pay
            // the sparse cleanup when this index actually held optional data.
            if ((this.flags[i] & HAS_EXTRAS) !== 0) this.extras.delete(i);
            const column = this.columns[c];
            if (column.fmtIdx) column.fmtIdx[r] = NULL_IDX;
            if (column.numberFormatIdx) column.numberFormatIdx[r] = NULL_IDX;
            if (column.numericRaw) column.numericRaw[r] = Number.NaN;
            if (cell === null) {
                column.rawIdx[r] = NULL_IDX;
                this.flags[i] = 0;
                return;
            }
            // raw === null normalised to '' — consistent with interface's null = empty cell semantics
            const raw = cell.raw ?? '';
            if (number === undefined
                || (number >= 0 && number < POOLED_NUMBER_LIMIT && Number.isInteger(number))) {
                column.rawIdx[r] = this.intern(raw);
            } else {
                column.numbers ??= new Float64Array(this.rows);
                column.numbers[r] = number;
                column.rawIdx[r] = NUMBER_IDX;
            }
            // Most cells show their raw text and need no second index.
            if (cell.formatted !== raw) {
                column.fmtIdx ??= new Int32Array(this.rows).fill(NULL_IDX);
                column.fmtIdx[r] = this.intern(cell.formatted);
            }
            let flags = (cell.bold ? BOLD : 0)
                | (cell.italic ? ITALIC : 0)
                | (cell.underline ? UNDERLINE : 0)
                | (cell.strikethrough ? STRIKETHROUGH : 0);
            if (cell.numberFormat) {
                column.numberFormatIdx ??= new Int32Array(this.rows).fill(NULL_IDX);
                column.numberFormatIdx[r] = this.intern(cell.numberFormat.code);
                if (cell.numberFormat.date1904) flags |= DATE_1904;
            }
            if (cell.xlsxIsoDate) flags |= XLSX_ISO_DATE;
            if (cell.formulaResultPending) flags |= FORMULA_RESULT_PENDING;
            if (cell.numericRaw !== undefined) {
                if (!Number.isFinite(cell.numericRaw)) {
                    throw new Error('numericRaw must be finite');
                }
                column.numericRaw ??= new Float64Array(this.rows).fill(Number.NaN);
                column.numericRaw[r] = cell.numericRaw;
            }
            this.types[i] = encode_type(cell.rawType);
            if (cell.richText || cell.hyperlink || cell.formula) {
                // Stored by reference: the parser hands over immutable objects
                // (shared across cells that reuse one rich shared string).
                const extras: CellExtras = {};
                if (cell.richText) extras.richText = cell.richText;
                if (cell.hyperlink) extras.hyperlink = cell.hyperlink;
                if (cell.hyperlinkRangeOffset) extras.hyperlinkRangeOffset = cell.hyperlinkRangeOffset;
                if (cell.formula) extras.formula = cell.formula;
                this.extras.set(i, extras);
                flags |= HAS_EXTRAS;
            }
            this.flags[i] = flags;
        }

        build(): ColumnarStore {
            return new ColumnarStore(
                // Copied to its own length: a pushed array keeps room to grow.
                this.rows, this.cols, this.pool.slice(),
                this.columns, this.flags, this.types, this.extras,
            );
        }
    };
}

function encode_type(type: RenderedCell['rawType']): number {
    switch (type) {
        case 'string': return TYPE_STRING;
        case 'number': return TYPE_NUMBER;
        case 'boolean': return TYPE_BOOLEAN;
        case 'date': return TYPE_DATE;
        case 'error': return TYPE_ERROR;
        case 'empty': return TYPE_EMPTY;
        default: return 0;
    }
}
