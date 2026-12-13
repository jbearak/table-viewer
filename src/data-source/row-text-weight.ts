/**
 * What a row costs to post to the grid, measured while a parsed workbook
 * fills its store. An XLSX or XLS cell can point at a shared string, so a
 * small file can repeat one long string across many cells; nothing in the
 * file's size says how much text a page of rows will carry. The sheet's
 * `estimatedRowBytes` is set from these weights so the grid asks for pages
 * small enough to stay within its page budget.
 */
import type { RenderedCell } from './interface';
import { MAX_XLSX_CELL_TEXT_CHARACTERS } from '../spreadsheet-safety';

/** Rows in a full grid page (webview/grid-model.ts PAGE_SIZE). */
export const GRID_PAGE_ROWS = 100;

/** The bytes one grid page should carry at most (see webview/row-loader.ts). */
export const MAX_SOURCE_BYTES_PER_PAGE = 8 * 1024 * 1024;

/** A one-row window heavier than this, holding a cell longer than Excel
 * allows, is not posted: one row is the smallest page. Rows within Excel's
 * limits (256 columns of 32,767 characters, raw and formatted, about
 * 33.5 MiB, more with rich text) are always posted. */
export const MAX_ROW_TEXT_BYTES = 40 * 1024 * 1024;

/** Whether a cell holds more text than an Excel cell can. */
export function cell_over_text_limit(cell: RenderedCell | null | undefined): boolean {
    if (cell === null || cell === undefined) return false;
    return String(cell.raw ?? '').length > MAX_XLSX_CELL_TEXT_CHARACTERS
        || cell.formatted.length > MAX_XLSX_CELL_TEXT_CHARACTERS;
}

/** Whether the grid is sent no cells for a row of this weight and content. */
export function row_withheld(row: readonly (RenderedCell | null)[], weight: number): boolean {
    return weight > MAX_ROW_TEXT_BYTES && row.some(cell_over_text_limit);
}

/** Object overhead charged per cell and per rich-text run, generous enough
 * to cover what structured cloning adds around nested objects. */
const CELL_OVERHEAD = 96;
const RUN_OVERHEAD = 64;

/** A shared string's runs are one object referenced by many cells. */
const run_weights = new WeakMap<object, number>();

/** Cells and runs cost their object overhead; text costs two bytes a character. */
export function rendered_cell_weight(cell: RenderedCell | null | undefined): number {
    if (cell === null || cell === undefined) return 8;
    let characters = String(cell.raw ?? '').length + cell.formatted.length;
    if (cell.formula !== undefined) characters += cell.formula.length;
    if (cell.comparisonKey !== undefined) characters += cell.comparisonKey.length;
    if (cell.filterKey !== undefined) characters += cell.filterKey.length;
    if (cell.numberFormat !== undefined) characters += cell.numberFormat.code.length;
    const link = cell.hyperlink;
    if (link !== undefined) {
        characters += (link.kind === 'external' ? link.target.length : link.location.length)
            + (link.tooltip?.length ?? 0);
    }
    let weight = CELL_OVERHEAD + 2 * characters;
    const runs = cell.richText?.runs;
    if (runs !== undefined) {
        let runs_weight = run_weights.get(runs);
        if (runs_weight === undefined) {
            runs_weight = 0;
            for (const run of runs) runs_weight += RUN_OVERHEAD + 2 * run.text.length;
            run_weights.set(runs, runs_weight);
        }
        weight += runs_weight;
    }
    return weight;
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

    private readonly over_limit: Uint8Array;

    constructor(row_count: number, blank_row = 0) {
        this.weights = new Float64Array(Math.max(0, row_count)).fill(blank_row);
        this.over_limit = new Uint8Array(Math.max(0, row_count));
    }

    /** The rows the store will hold cells for start from nothing. */
    populated(rows: Int32Array): void {
        for (const row of rows) if (row >= 0 && row < this.weights.length) this.weights[row] = 0;
    }

    add(row: number, cell: RenderedCell | null): void {
        if (row < 0 || row >= this.weights.length) return;
        this.weights[row] += rendered_cell_weight(cell);
        if (cell_over_text_limit(cell)) this.over_limit[row] = 1;
    }

    /** The rows the grid will be sent no cells for (see row_withheld). */
    withheld(): number[] {
        const rows: number[] = [];
        for (let row = 0; row < this.weights.length; row++) {
            if (this.over_limit[row] && this.weights[row] > MAX_ROW_TEXT_BYTES) rows.push(row);
        }
        return rows;
    }

    finish(page_rows: number): number | undefined {
        // The `page_rows` heaviest rows, kept in a min-heap.
        const heap: number[] = [];
        for (const weight of this.weights) {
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
        if (rows >= page_rows || rows === heap.length) return undefined;
        // One row is heavier than a page: say how heavy, so the grid also
        // keeps fewer such pages and copies fewer such rows.
        if (rows === 0) return heap[0];
        // floor, so the grid's floor(budget / estimate) comes back to `rows` exactly.
        return Math.floor(MAX_SOURCE_BYTES_PER_PAGE / Math.max(1, rows));
    }
}
