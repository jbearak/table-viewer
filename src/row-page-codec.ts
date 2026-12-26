import type { RenderedCell } from './data-source/interface';

/**
 * A page of rows, as the host caches and posts it and the grid keeps it.
 *
 * A wide sheet's page holds up to 65,536 cells and the grid shows a few hundred
 * of them. With an object a cell, each step of the way into the window built
 * every one again. Here a cell is a piece of a long string and a number or
 * two in typed arrays, all copied whole, and is built when it is read
 * ({@link LoadedRow.cell}).
 *
 * A page keeps each row's width, and each cell's every string-keyed field,
 * equal in value to the field packed. A field set to `undefined` reads back as
 * absent, and a hole in a row as null. Fields hold plain data, since VS Code
 * sends the page as JSON with the typed arrays' bytes beside it. The deferred
 * identities behind symbols stay in the host, as in every other message.
 *
 * `raw`, `formatted`, `formula` and `numericRaw` differ from cell to cell and
 * are packed apart. Every other field goes with the cell's kind without being
 * named here, so a field added to the cell later is carried too.
 */
export interface PackedRowPage {
    /** Cells in each row. The arrays below hold the rows' cells one after another. */
    readonly widths: PackedIntegers;
    /** Each cell's index in `kinds`. */
    readonly cellKinds: PackedIntegers;
    /** What cells have in common; null for a null cell. */
    readonly kinds: readonly (CellKind | null)[];
    readonly raw: PackedTexts;
    /** Absent when every cell shows its raw text. */
    readonly formatted?: PackedTexts;
    /** Absent when no cell has a formula. */
    readonly formula?: PackedTexts;
    /** Absent when no cell has a `numericRaw`. */
    readonly numbers?: PackedNumbers;
}

/** Whole numbers, in the narrowest array that holds the largest. */
type PackedIntegers = Uint8Array | Uint16Array | Uint32Array;

/**
 * One field's text for every cell, end to end, and the UTF-16 length of each
 * (0 for a cell without it). One string, or several cut between two cells when
 * there is more text than one can hold.
 */
interface PackedTexts {
    readonly texts: readonly string[];
    readonly lengths: PackedIntegers;
}

/** The cells that have a `numericRaw`, ascending, and the number of each. */
interface PackedNumbers {
    readonly cells: Uint32Array;
    readonly values: Float64Array;
}

interface CellKind {
    /** Which of the fields packed apart its cells have: the `HAS_` bits. */
    readonly has: number;
    readonly fields: SharedFields;
}

type SharedFields = Omit<RenderedCell, 'raw' | 'formatted' | 'formula' | 'numericRaw' | symbol>;

/** `raw` is not null. */
const HAS_RAW = 1;
/** `formatted` differs from the raw text (from '' where `raw` is null). */
const HAS_FORMATTED = 2;
const HAS_FORMULA = 4;
const HAS_NUMBER = 8;

/** V8 copies shorter substrings; from this length one points into the string it was cut from. */
const MIN_SHARED_SUBSTRING = 13;

/**
 * `text` as a string of its own, keeping alive nothing it was cut from: an
 * edit's base must not hold the page its cell was read on, nor a cached page
 * the read its cells were decoded in. V8 writes a concatenation out as a new
 * string before it slices it.
 */
function own_text(text: string): string {
    return text.length < MIN_SHARED_SUBSTRING ? text : (' ' + text).slice(1);
}

/** Half of what one string can hold. A cell longer than this is a string by itself. */
const MAX_JOINED_LENGTH = 2 ** 28;

function narrowest(values: Uint32Array): PackedIntegers {
    let max = 0;
    for (const value of values) if (value > max) max = value;
    return max <= 0xff ? new Uint8Array(values) : max <= 0xffff ? new Uint16Array(values) : values;
}

/** One field's texts, gathered cell by cell. */
class TextPacker {
    private readonly texts: string[] = [];
    private parts: string[] = [];
    /** Of `parts` together. */
    private length = 0;
    private readonly lengths: Uint32Array;

    constructor(cells: number, private readonly max_length: number) {
        this.lengths = new Uint32Array(cells);
    }

    set(cell: number, text: string): void {
        if (text === '') return;
        if (this.length > 0 && this.length + text.length > this.max_length) this.join();
        this.parts.push(text);
        this.length += text.length;
        this.lengths[cell] = text.length;
    }

    private join(): void {
        // Joining one part gives that same string back.
        this.texts.push(this.parts.length === 1 ? own_text(this.parts[0]) : this.parts.join(''));
        this.parts = [];
        this.length = 0;
    }

    pack(): PackedTexts {
        this.join();
        return { texts: this.texts, lengths: narrowest(this.lengths) };
    }
}

function is_packed_apart(name: string): boolean {
    return name === 'raw' || name === 'formatted' || name === 'formula' || name === 'numericRaw';
}

type PlainRecord = Readonly<Record<string, unknown>>;

function same_value(left: unknown, right: unknown): boolean {
    if (left === right) return true;
    if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
    if (Array.isArray(left) !== Array.isArray(right)) return false;
    for (const name in left) {
        if (!same_value((left as PlainRecord)[name], (right as PlainRecord)[name])) return false;
    }
    for (const name in right) {
        if ((right as PlainRecord)[name] !== undefined && (left as PlainRecord)[name] === undefined) return false;
    }
    return true;
}

function shared_fields(cell: RenderedCell): SharedFields {
    const fields: Record<string, unknown> = {};
    for (const name in cell) {
        const value = (cell as unknown as PlainRecord)[name];
        if (value !== undefined && !is_packed_apart(name)) fields[name] = value;
    }
    return fields as unknown as SharedFields;
}

/** The kinds of a page's cells, in the order met. */
class KindPacker {
    readonly kinds: (CellKind | null)[] = [null];
    private readonly indexes = new Map<string, number>();
    /** The last kind in each column, whose cells are mostly alike. */
    private readonly by_column: number[] = [];
    private previous = 0;

    index_of(cell: RenderedCell, has: number, column: number): number {
        // Two cells seldom share rich text or a link, so none is looked for.
        if (cell.richText !== undefined || cell.hyperlink !== undefined) return this.add(has, shared_fields(cell));
        let index = this.by_column[column] ?? this.previous;
        if (!this.matches(cell, has, index)) {
            index = this.matches(cell, has, this.previous) ? this.previous : this.find(cell, has);
        }
        this.by_column[column] = index;
        this.previous = index;
        return index;
    }

    private matches(cell: RenderedCell, has: number, index: number): boolean {
        const kind = this.kinds[index];
        if (kind === null || kind.has !== has) return false;
        const fields = kind.fields as unknown as PlainRecord;
        for (const name in cell) {
            if (is_packed_apart(name)) continue;
            if (!same_value((cell as unknown as PlainRecord)[name], fields[name])) return false;
        }
        for (const name in fields) {
            if ((cell as unknown as PlainRecord)[name] === undefined) return false;
        }
        return true;
    }

    private find(cell: RenderedCell, has: number): number {
        const fields = shared_fields(cell);
        const key = JSON.stringify([has, fields]);
        let index = this.indexes.get(key);
        if (index === undefined) {
            index = this.add(has, fields);
            this.indexes.set(key, index);
        }
        return index;
    }

    private add(has: number, fields: SharedFields): number {
        return this.kinds.push({ has, fields }) - 1;
    }
}

export function pack_row_page(
    rows: readonly (readonly (RenderedCell | null)[])[],
    max_joined_length = MAX_JOINED_LENGTH,
): PackedRowPage {
    const widths = Uint32Array.from(rows, (row) => row.length);
    const count = widths.reduce((total, width) => total + width, 0);
    const cell_kinds = new Uint32Array(count);
    const kinds = new KindPacker();
    const text_packer = () => new TextPacker(count, max_joined_length);
    const raw = text_packer();
    let formatted: TextPacker | undefined;
    let formula: TextPacker | undefined;
    const numbered: number[] = [];
    const numbers: number[] = [];
    let index = 0;
    for (const row of rows) {
        for (let column = 0; column < row.length; column++, index++) {
            const cell = row[column];
            if (cell === null || cell === undefined) continue;
            let has = 0;
            if (cell.raw !== null) {
                has |= HAS_RAW;
                raw.set(index, cell.raw);
            }
            if (cell.formatted !== (cell.raw ?? '')) {
                has |= HAS_FORMATTED;
                (formatted ??= text_packer()).set(index, cell.formatted);
            }
            if (cell.formula !== undefined) {
                has |= HAS_FORMULA;
                (formula ??= text_packer()).set(index, cell.formula);
            }
            if (cell.numericRaw !== undefined) {
                has |= HAS_NUMBER;
                numbered.push(index);
                numbers.push(cell.numericRaw);
            }
            cell_kinds[index] = kinds.index_of(cell, has, column);
        }
    }
    return {
        widths: narrowest(widths),
        cellKinds: narrowest(cell_kinds),
        kinds: kinds.kinds,
        raw: raw.pack(),
        ...(formatted === undefined ? {} : { formatted: formatted.pack() }),
        ...(formula === undefined ? {} : { formula: formula.pack() }),
        ...(numbers.length === 0 ? {} : {
            numbers: { cells: Uint32Array.from(numbered), values: Float64Array.from(numbers) },
        }),
    };
}

/** A row the grid holds. Its cells are built as they are read. */
export interface LoadedRow {
    /** The cell in a source column: null when blank, undefined past the row's end. */
    cell(column: number): RenderedCell | null | undefined;
    /** The same, not kept: for a pass over many cells, such as Find's. */
    peek(column: number): RenderedCell | null | undefined;
}

/** One field's texts, each found by where it ends. */
class TextReader {
    private constructor(private readonly texts: readonly string[], private readonly ends: Uint32Array) {}

    /**
     * Undefined unless there is a length for each of `count` cells, and they
     * add up to the texts with none of them in two.
     */
    static open(value: unknown, count: number): TextReader | undefined {
        if (typeof value !== 'object' || value === null) return undefined;
        const { texts, lengths } = value as Partial<PackedTexts>;
        if (!Array.isArray(texts) || !texts.every((text) => typeof text === 'string')) return undefined;
        if (!is_integers(lengths) || lengths.length !== count) return undefined;
        const ends = new Uint32Array(count);
        let end = 0;
        let text = 0;
        // Where the texts up to the one of the cell end.
        let texts_end = texts[0]?.length ?? 0;
        for (let index = 0; index < count; index++) {
            if (lengths[index] > 0 && end === texts_end) texts_end += texts[++text]?.length ?? 0;
            ends[index] = end += lengths[index];
            if (end > texts_end) return undefined;
        }
        return end === texts_end && text >= texts.length - 1 ? new TextReader(texts, ends) : undefined;
    }

    at(index: number): string {
        let start = index === 0 ? 0 : this.ends[index - 1];
        let end = this.ends[index];
        if (start === end) return '';
        let text = 0;
        for (; start >= this.texts[text].length; text++) {
            start -= this.texts[text].length;
            end -= this.texts[text].length;
        }
        return own_text(this.texts[text].slice(start, end));
    }
}

function is_integers(value: unknown): value is PackedIntegers {
    return value instanceof Uint8Array || value instanceof Uint16Array || value instanceof Uint32Array;
}

function is_numbers(value: unknown): value is PackedNumbers {
    if (typeof value !== 'object' || value === null) return false;
    const { cells, values } = value as Partial<PackedNumbers>;
    return cells instanceof Uint32Array && values instanceof Float64Array && cells.length === values.length;
}

/** The number of a cell known to have one. */
function number_of({ cells, values }: PackedNumbers, cell: number): number {
    let low = 0;
    let high = cells.length - 1;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (cells[middle] < cell) low = middle + 1;
        else high = middle;
    }
    return values[low];
}

function is_kind(value: unknown): value is CellKind | null {
    if (value === null) return true;
    if (typeof value !== 'object') return false;
    const { has, fields } = value as Partial<CellKind>;
    return typeof has === 'number' && typeof fields === 'object' && fields !== null;
}

/**
 * How many cells are read, over all rows, before those not read since the
 * same number of others were are let go, or fewer once their texts are this
 * long together. A visible cell is read several times a frame, and the caches
 * of laid-out rich and wrapped cells are keyed by the cell object, so it must
 * stay the same object while it is on screen: each is more than a screen
 * shows. A pass over all cells would hold their texts twice, packed and built,
 * without a limit.
 */
const CELLS_PER_TURN = 8_192;
const TEXT_PER_TURN = 4_000_000;
const MIN_CELLS_PER_TURN = 2_048;

type CellsByColumn = ReadonlyMap<number, RenderedCell | null>;
const NO_CELLS: CellsByColumn = new Map();

/** The cells a row keeps: those read in the turn it was last read in, and in the one before that. */
interface RowCells {
    turn: number;
    cells: CellsByColumn;
    before: CellsByColumn;
}

/** What the rows of all pages opened with it keep of the cells they built. */
export class BuiltCells {
    private turn = 0;
    /** The rows read in this turn, and those read in the one before, which may be the same. */
    private rows: RowCells[] = [];
    private rows_before: RowCells[] = [];
    private count = 0;
    private text = 0;

    /** The cell of `row` in `column`: the same object as when it was last read, if that was in this turn or the one before. */
    read(row: RowCells, column: number, build: () => RenderedCell | null): RenderedCell | null {
        if (row.turn !== this.turn) {
            row.before = row.cells;
            row.cells = new Map();
            row.turn = this.turn;
            this.rows.push(row);
        }
        const read = row.cells.get(column);
        if (read !== undefined) return read;
        const before = row.before.get(column);
        const cell = before === undefined ? build() : before;
        (row.cells as Map<number, RenderedCell | null>).set(column, cell);
        this.count += 1;
        if (cell !== null) this.text += (cell.raw?.length ?? 0) + (cell.formatted === cell.raw ? 0 : cell.formatted.length);
        if (this.count >= (this.text < TEXT_PER_TURN ? CELLS_PER_TURN : MIN_CELLS_PER_TURN)) this.end_turn();
        return cell;
    }

    private end_turn(): void {
        for (const row of this.rows_before) if (row.turn !== this.turn) row.cells = NO_CELLS;
        for (const row of this.rows) row.before = NO_CELLS;
        this.rows_before = this.rows;
        this.rows = [];
        this.turn += 1;
        this.count = 0;
        this.text = 0;
    }
}

class PackedRow implements LoadedRow {
    private readonly kept: RowCells = { turn: -1, cells: NO_CELLS, before: NO_CELLS };

    constructor(
        private readonly page: PageReader,
        private readonly first: number,
        private readonly width: number,
        private readonly built: BuiltCells,
    ) {}

    cell(column: number): RenderedCell | null | undefined {
        if (column < 0 || column >= this.width) return undefined;
        return this.built.read(this.kept, column, () => this.page.cell(this.first + column));
    }

    peek(column: number): RenderedCell | null | undefined {
        return column < 0 || column >= this.width ? undefined : this.page.cell(this.first + column);
    }
}

/** A page's arrays, once checked. */
class PageReader {
    constructor(
        private readonly cell_kinds: PackedIntegers,
        private readonly kinds: readonly (CellKind | null)[],
        private readonly raw: TextReader,
        private readonly formatted: TextReader | undefined,
        private readonly formula: TextReader | undefined,
        private readonly numbers: PackedNumbers | undefined,
    ) {}

    cell(index: number): RenderedCell | null {
        const kind = this.kinds[this.cell_kinds[index]];
        if (kind === null) return null;
        const { has, fields } = kind;
        const raw = (has & HAS_RAW) === 0 ? null : this.raw.at(index);
        const cell: RenderedCell = {
            ...fields,
            raw,
            formatted: (has & HAS_FORMATTED) === 0 ? raw ?? '' : this.formatted!.at(index),
        };
        if ((has & HAS_FORMULA) !== 0) cell.formula = this.formula!.at(index);
        if ((has & HAS_NUMBER) !== 0) cell.numericRaw = number_of(this.numbers!, index);
        return cell;
    }
}

/**
 * A posted page's rows, or undefined unless `value` is a whole page: every
 * array there, and each agreeing with the others. `built` limits the cells
 * kept by the rows of all pages opened with it.
 */
export function open_row_page(value: unknown, built = new BuiltCells()): LoadedRow[] | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const page = value as Partial<PackedRowPage>;
    const { widths, cellKinds, kinds, numbers } = page;
    if (!is_integers(widths) || !is_integers(cellKinds)) return undefined;
    if (!Array.isArray(kinds) || !kinds.every(is_kind)) return undefined;
    if (numbers !== undefined && !is_numbers(numbers)) return undefined;
    const count = cellKinds.length;
    // Every field that some cell has.
    let has = 0;
    let numbered = 0;
    for (let index = 0; index < count; index++) {
        const kind = kinds[cellKinds[index]];
        if (kind === undefined) return undefined;
        if (kind === null) continue;
        has |= kind.has;
        if ((kind.has & HAS_NUMBER) !== 0 && numbers?.cells[numbered++] !== index) return undefined;
    }
    if (numbered !== (numbers?.cells.length ?? 0)) return undefined;

    const raw = TextReader.open(page.raw, count);
    const formatted = TextReader.open(page.formatted, count);
    const formula = TextReader.open(page.formula, count);
    if (raw === undefined) return undefined;
    if (formatted === undefined && (has & HAS_FORMATTED) !== 0) return undefined;
    if (formula === undefined && (has & HAS_FORMULA) !== 0) return undefined;

    const reader = new PageReader(cellKinds, kinds, raw, formatted, formula, numbers);
    const rows: LoadedRow[] = [];
    let first = 0;
    for (const width of widths) {
        rows.push(new PackedRow(reader, first, width, built));
        first += width;
    }
    return first === count ? rows : undefined;
}
