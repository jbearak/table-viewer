/**
 * What a row costs to post to the grid, measured while a parsed workbook
 * fills its store. An XLSX or XLS cell can point at a shared string, so a
 * small file can repeat one long string across many cells; nothing in the
 * file's size says how much text a page of rows will carry. The sheet's
 * `estimatedRowBytes` is set from these weights so the grid asks for pages
 * small enough to stay within its page budget.
 */
import type { DataSource, RenderedCell, SheetMeta } from './interface';

/** Rows in a full grid page (webview/grid-model.ts PAGE_SIZE). */
export const GRID_PAGE_ROWS = 100;

/** The bytes one grid page should carry at most (see webview/row-loader.ts). */
export const MAX_SOURCE_BYTES_PER_PAGE = 8 * 1024 * 1024;

/** A row heavier than this is not posted when the grid asks for it alone
 * (a one-row page, which only a heavy sheet gets). A row at Excel's limits
 * (256 columns of 32,767 characters, raw and formatted) weighs about
 * 33.5 MiB; with about thirty such rows on screen the renderer stays near
 * 1.7 GB. Characters JSON escapes in six count six times (see text_units),
 * so such a row of control characters, a 96 MiB message, is withheld. */
export const MAX_ROW_TEXT_BYTES = 40 * 1024 * 1024;

/**
 * A page of a sheet paged by measured text (Parquet, .dta) heavier than this
 * is posted as smaller pages of MAX_SOURCE_BYTES_PER_PAGE instead. Higher than
 * the page budget, so that ordinary text corpora (100 rows of 50 KB, about
 * 19 MiB) page as they always have; the files this closes posted 80 and
 * 200 MB a page.
 */
export const MEASURED_PAGE_GATE_BYTES = 24 * 1024 * 1024;

/** Object overhead charged per cell and per rich-text run, generous enough
 * to cover what structured cloning adds around nested objects. */
const CELL_OVERHEAD = 96;
const RUN_OVERHEAD = 64;

/** A shared string's runs are one object referenced by many cells. */
const run_weights = new WeakMap<object, number>();

/**
 * Long texts already counted, for one weighing pass: a shared string is one
 * value in many cells. A small direct-mapped table placed by length and two
 * characters, so a distinct text costs no hash of its whole length; the
 * shared string is the same value each time, so it finds its own slot.
 * Passed in rather than kept here, so nothing outlives the source.
 */
const MEMO_SLOTS = 4_096;

export class TextUnitMemo {
    private readonly texts: (string | undefined)[] = new Array(MEMO_SLOTS);
    private readonly units = new Float64Array(MEMO_SLOTS);

    private slot(text: string): number {
        const length = text.length;
        return (Math.imul(length, 0x9e3779b1) ^ Math.imul(text.charCodeAt(length >> 1), 31)
            ^ text.charCodeAt(length - 1)) & (MEMO_SLOTS - 1);
    }

    units_of(text: string): number {
        const slot = this.slot(text);
        if (this.texts[slot] === text) return this.units[slot];
        const units = SIX_CHARACTER_ESCAPE.test(text) ? count_units(text) : text.length;
        this.texts[slot] = text;
        this.units[slot] = units;
        return units;
    }

    clear(): void {
        this.texts.fill(undefined);
    }
}
const LONG_TEXT = 256;
// eslint-disable-next-line no-control-regex
const SIX_CHARACTER_ESCAPE = /[\u0000-\u0007\u000b\u000e-\u001f\ud800-\udfff]/;

/**
 * A text's cost in UTF-16 units, plus five for each character JSON writes as
 * a six-character `\uXXXX` escape: C0 controls without a short escape, and
 * lone surrogates (an OOXML `_xD800_` decodes to one). The weight estimates
 * renderer memory, two bytes a unit, and stands in for the posted message
 * too: UTF-8 is at most 1.5 times that for any other character, but six times
 * for these, which a small file can repeat (`_x0001_` in a shared string).
 */
export function text_units(text: string, memo?: TextUnitMemo): number {
    if (memo !== undefined && text.length >= LONG_TEXT) return memo.units_of(text);
    // The regex engine scans clean text quicker than a charCodeAt loop.
    return SIX_CHARACTER_ESCAPE.test(text) ? count_units(text) : text.length;
}

function count_units(text: string): number {
    let units = text.length;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x20) {
            // \b \t \n \f \r have two-character escapes.
            if (code < 0x08 || code === 0x0b || code > 0x0d) units += 5;
        } else if (code >= 0xd800 && code <= 0xdbff) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) i++;
            else units += 5;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            units += 5;
        }
    }
    return units;
}

/** Cells and runs cost their object overhead; text costs two bytes a unit (see text_units). */
export function rendered_cell_weight(cell: RenderedCell | null | undefined, memo?: TextUnitMemo): number {
    if (cell === null || cell === undefined) return 8;
    const raw = String(cell.raw ?? '');
    const raw_units = text_units(raw, memo);
    // Most cells show their own text: count it once.
    let units = raw_units + (cell.formatted === raw ? raw_units : text_units(cell.formatted, memo));
    if (cell.formula !== undefined) units += text_units(cell.formula, memo);
    if (cell.comparisonKey !== undefined) units += text_units(cell.comparisonKey, memo);
    if (cell.filterKey !== undefined) units += text_units(cell.filterKey, memo);
    if (cell.numberFormat !== undefined) units += text_units(cell.numberFormat.code, memo);
    const link = cell.hyperlink;
    if (link !== undefined) {
        units += text_units(link.kind === 'external' ? link.target : link.location, memo)
            + (link.tooltip === undefined ? 0 : text_units(link.tooltip, memo));
    }
    let weight = CELL_OVERHEAD + 2 * units;
    const runs = cell.richText?.runs;
    if (runs !== undefined) {
        let runs_weight = run_weights.get(runs);
        if (runs_weight === undefined) {
            runs_weight = 0;
            for (const run of runs) runs_weight += RUN_OVERHEAD + 2 * text_units(run.text, memo);
            run_weights.set(runs, runs_weight);
        }
        weight += runs_weight;
    }
    return weight;
}

/**
 * Rows in one grid page of rows weighing `row_bytes` each, before the grid's
 * row and cell caps (webview/row-loader.ts). The host sizes a page with this
 * so the grid's next request asks for exactly that many rows.
 */
export function page_rows_for_row_bytes(row_bytes: number): number {
    if (!Number.isFinite(row_bytes) || row_bytes <= 0) return GRID_PAGE_ROWS;
    return Math.min(GRID_PAGE_ROWS, Math.max(1, Math.floor(MAX_SOURCE_BYTES_PER_PAGE / Math.floor(row_bytes))));
}

/** What the grid is sent for a row the sheet stores nothing in. */
export function blank_row_weight(columns: number): number {
    return Math.max(0, columns) * CELL_OVERHEAD;
}

/**
 * Row weights for one sheet as its cells are stored. `finish` returns the
 * `estimatedRowBytes` that makes the grid's pages fit: undefined when 100
 * rows of the heaviest kind already fit, so ordinary sheets page as before.
 * Any p rows weigh at most the p heaviest, so the bound holds after a sort
 * or filter too.
 */
export class RowTextWeights {
    private readonly weights: Float64Array;
    private readonly memo = new TextUnitMemo();
    /**
     * Once finished, the bytes the heaviest page has left: while cells grow by
     * no more than this in all, every page still fits and no row is withheld.
     * Undefined for a sheet whose pages already do not fit.
     */
    spare_bytes: number | undefined;

    constructor(row_count: number, blank_row = 0) {
        this.weights = new Float64Array(Math.max(0, row_count)).fill(blank_row);
    }

    /** The rows the store will hold cells for start from nothing. */
    populated(rows: Int32Array): void {
        for (const row of rows) if (row >= 0 && row < this.weights.length) this.weights[row] = 0;
    }

    add(row: number, cell: RenderedCell | null): void {
        if (row >= 0 && row < this.weights.length) this.weights[row] += rendered_cell_weight(cell, this.memo);
    }

    /** The rows the grid will be sent no cells for (see MAX_ROW_TEXT_BYTES). */
    withheld(): number[] {
        const rows: number[] = [];
        for (let row = 0; row < this.weights.length; row++) {
            if (this.weights[row] > MAX_ROW_TEXT_BYTES) rows.push(row);
        }
        return rows;
    }

    finish(page_rows: number): number | undefined {
        this.memo.clear();
        // The `page_rows` heaviest rows, kept in a min-heap.
        const heap: number[] = [];
        for (const stored of this.weights) {
            // A withheld row is asked for alone and never sent: it needs
            // one-row pages, not a cache and copy budget of its own size.
            const weight = stored > MAX_ROW_TEXT_BYTES ? MAX_SOURCE_BYTES_PER_PAGE + 1 : stored;
            if (heap.length < page_rows) {
                let i = heap.push(weight) - 1;
                while (i > 0 && heap[(i - 1) >> 1] > heap[i]) {
                    [heap[i], heap[(i - 1) >> 1]] = [heap[(i - 1) >> 1], heap[i]];
                    i = (i - 1) >> 1;
                }
            } else if (weight > heap[0]) {
                heap[0] = weight;
                for (let i = 0; ;) {
                    let low = i;
                    for (const child of [2 * i + 1, 2 * i + 2]) {
                        if (child < heap.length && heap[child] < heap[low]) low = child;
                    }
                    if (low === i) break;
                    [heap[i], heap[low]] = [heap[low], heap[i]];
                    i = low;
                }
            }
        }
        heap.sort((a, b) => b - a);
        let rows = 0;
        let total = 0;
        while (rows < heap.length && total + heap[rows] <= MAX_SOURCE_BYTES_PER_PAGE) total += heap[++rows - 1];
        if (rows >= page_rows || rows === heap.length) {
            this.spare_bytes = MAX_SOURCE_BYTES_PER_PAGE - total;
            return undefined;
        }
        // One row is heavier than a page: say how heavy, so the grid also
        // keeps fewer such pages and copies fewer such rows.
        if (rows === 0) return heap[0];
        // floor, so the grid's floor(budget / estimate) comes back to `rows` exactly.
        return Math.floor(MAX_SOURCE_BYTES_PER_PAGE / Math.max(1, rows));
    }
}

/**
 * The warning for rows of a sheet paged by measured text that were shown
 * blank because each holds more than MAX_ROW_TEXT_BYTES (0-based source rows).
 * It says what is lost: Find cannot match their text and Copy copies them
 * blank.
 */
export function withheld_rows_warning(
    sheet: Pick<SheetMeta, 'name' | 'unnamedSingleSheet'> | undefined,
    source_rows: readonly number[],
): string {
    const rows = [...source_rows].sort((a, b) => a - b);
    const named = rows.slice(0, 3).map((row) => (row + 1).toLocaleString('en-US'));
    const list = rows.length <= 3
        ? named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`
        : `${named.join(', ')} and ${(rows.length - 3).toLocaleString('en-US')} more`;
    const one = rows.length === 1;
    const subject = `${one ? 'row' : 'rows'} ${list}`;
    const where = sheet === undefined || sheet.unnamedSingleSheet
        ? subject.charAt(0).toUpperCase() + subject.slice(1)
        : `Sheet "${sheet.name}": ${subject}`;
    const pronoun = one ? 'it' : 'them';
    return `${where} ${one ? 'is' : 'are'} too large to display; ${one ? 'it shows' : 'they show'} empty, `
        + `Find cannot match ${pronoun} and Copy copies ${pronoun} blank.`;
}

/**
 * The rows each source has shown blank as too heavy, by sheet, so each row is
 * counted once however often it is asked for. A warning is a message box, and
 * a sheet can have a withheld row on every line, so one is shown for the first
 * row and again only when the count reaches 10, 100, 1,000 and so on. A
 * workbook's withheld rows are named at open instead (see weighed-store.ts).
 */
export class WithheldRowNotices {
    private readonly rows = new WeakMap<DataSource, Map<number, Set<number>>>();

    /** The warning to show for a newly withheld row; undefined when already named. */
    note(source: DataSource, sheet_index: number, source_row: number): string | undefined {
        let sheets = this.rows.get(source);
        if (sheets === undefined) this.rows.set(source, sheets = new Map());
        let rows = sheets.get(sheet_index);
        if (rows === undefined) sheets.set(sheet_index, rows = new Set());
        if (rows.has(source_row)) return undefined;
        rows.add(source_row);
        if (!is_power_of_ten(rows.size)) return undefined;
        return withheld_rows_warning(source.meta().sheets[sheet_index], [...rows]);
    }
}

function is_power_of_ten(count: number): boolean {
    let n = count;
    while (n >= 10 && n % 10 === 0) n /= 10;
    return n === 1;
}

/** V8 copies shorter substrings; from this length a substring points into
 *  the string it was cut from. */
const MIN_SHARED_SUBSTRING = 13;

/**
 * `text` as a string of its own, by encoding and decoding it, so it keeps
 * nothing it was cut from. Lossless for well-formed text; anything else is
 * returned as it is rather than have its lone surrogates replaced.
 */
function own_text(text: string): string {
    if (text.length < MIN_SHARED_SUBSTRING) return text;
    const checked = text as string & { isWellFormed?: () => boolean };
    if (checked.isWellFormed?.() === false) return text;
    return Buffer.from(text, 'utf8').toString('utf8');
}

/**
 * `rows` with each cell's text copied into strings of its own; the cells
 * given are left as they are. pqparser decodes a read's text as one string
 * and hands out pieces of it, so a few kept cells can keep a whole read
 * (five rows of a heavy column held about 100 MB).
 */
export function rows_with_own_text(
    rows: readonly (readonly (RenderedCell | null)[])[],
): (RenderedCell | null)[][] {
    return rows.map((row) => row.map((cell) => {
        if (cell === null || cell === undefined) return null;
        const raw = cell.raw;
        // Strings compare by content, so whether a copy is needed is asked
        // of the lengths, not of the result.
        if ((raw === null || raw.length < MIN_SHARED_SUBSTRING) && cell.formatted.length < MIN_SHARED_SUBSTRING) {
            return cell;
        }
        const own_raw = raw === null ? null : own_text(raw);
        return {
            ...cell,
            raw: own_raw,
            formatted: cell.formatted === raw ? own_raw ?? '' : own_text(cell.formatted),
        };
    }));
}
