// The sheet store for a workbook whose declared extent is mostly empty: only
// the rows that hold a cell are stored densely; every other row is produced on
// read. Shared by the .xlsx and .xls sources, so a tiny file declaring a huge
// DIMENSION costs memory for its cells, not for its declared rectangle.

import { ColumnarStore, type ColumnarStoreParts, type SharedStrings } from './columnar-store';
import type { RenderedCell } from './interface';
import type { MergeRange } from '../types';
import { MergeIndex } from '../webview/merge-index';
import type { SparseCellSink } from './cell-fill';

/** The reads a workbook source makes of a sheet's cells. */
export type SheetStore = Pick<ColumnarStore, 'rowCount' | 'poolSize' | 'read_window' | 'read_rows_indexed' | 'read_columns'> & {
    /** The rows that hold cells, ascending; absent for a dense store. */
    readonly populatedRows?: Int32Array;
    parts(strings: SharedStrings, is_last_sheet: boolean): ColumnarStoreParts | SparseRowStoreParts;
};

/** A sparse store as plain data; its merges are the sheet's, which travel with the sheet. */
export interface SparseRowStoreParts {
    readonly rows: number;
    readonly cols: number;
    readonly populatedRows: Int32Array;
    readonly inner: ColumnarStoreParts;
}

export function sheet_store_from_parts(
    parts: ColumnarStoreParts | SparseRowStoreParts,
    merges: readonly MergeRange[],
    strings: readonly string[],
): SheetStore {
    if (!('inner' in parts)) return ColumnarStore.from_parts(parts, strings);
    const { rows, cols, populatedRows, inner } = parts;
    return new SparseRowStore(
        rows, cols, row_slots(rows, populatedRows), ColumnarStore.from_parts(inner, strings), new MergeIndex(merges),
        populatedRows,
    );
}

/** Row -> its position in `populated`, or -1. */
function row_slots(row_count: number, populated: Int32Array): Int32Array {
    const row_slot = new Int32Array(row_count).fill(-1);
    populated.forEach((row, slot) => { row_slot[row] = slot; });
    return row_slot;
}

const blank_cell = (): RenderedCell => ({ raw: '', formatted: '', bold: false, italic: false, rawType: 'empty' });

/**
 * A sheet store that holds only its populated rows, in a {@link ColumnarStore}
 * over those rows. Every other row reads as blank, or null where a merge covers
 * it, so a 4 KB file declaring 195,312 x 256 cells costs its few rows, not a
 * 50M-cell store.
 */
class SparseRowStore implements SheetStore {
    constructor(
        private readonly rows: number,
        private readonly cols: number,
        /** Row -> row of `inner`, or -1 for an unpopulated row. */
        private readonly row_slot: Int32Array,
        private readonly inner: ColumnarStore,
        private readonly merges: MergeIndex,
        readonly populatedRows: Int32Array,
    ) {}

    get rowCount(): number { return this.rows; }
    get poolSize(): number { return this.inner.poolSize; }

    parts(strings: SharedStrings, is_last_sheet: boolean): SparseRowStoreParts {
        const { rows, cols, populatedRows } = this;
        return { rows, cols, populatedRows, inner: this.inner.parts(strings, is_last_sheet) };
    }

    read_window(start_row: number, count: number): (RenderedCell | null)[][] {
        return this.read_range(start_row, count, (slot, n) => this.inner.read_window(slot, n),
            (row) => this.unpopulated_row(row, null));
    }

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
        return this.read_range(start_row, count,
            (slot, n) => this.inner.read_columns(slot, n, column_indices),
            (row) => this.unpopulated_row(row, column_indices));
    }

    read_rows_indexed(row_indices: ArrayLike<number>): (RenderedCell | null)[][] {
        const slots: number[] = [];
        for (let position = 0; position < row_indices.length; position++) {
            const row = row_indices[position];
            if (!Number.isInteger(row) || row < 0 || row >= this.rows) {
                throw new RangeError(`row index ${row} out of range (${this.rows} rows)`);
            }
            if (this.row_slot[row] !== -1) slots.push(this.row_slot[row]);
        }
        const stored = this.inner.read_rows_indexed(slots);
        let next = 0;
        return Array.from(row_indices, (row) =>
            this.row_slot[row] !== -1 ? stored[next++] : this.unpopulated_row(row, null));
    }

    /** Rows [start, start + count), reading runs of consecutive stored rows in one call. */
    private read_range(
        start_row: number,
        count: number,
        read_stored: (slot: number, count: number) => (RenderedCell | null)[][],
        read_unpopulated: (row: number) => (RenderedCell | null)[],
    ): (RenderedCell | null)[][] {
        const start = Math.max(0, Math.min(start_row, this.rows));
        const end = Math.min(start + count, this.rows);
        const out: (RenderedCell | null)[][] = [];
        let row = start;
        while (row < end) {
            const slot = this.row_slot[row];
            if (slot === -1) {
                out.push(read_unpopulated(row));
                row++;
                continue;
            }
            let run = 1;
            while (row + run < end && this.row_slot[row + run] === slot + run) run++;
            for (const stored of read_stored(slot, run)) out.push(stored);
            row += run;
        }
        return out;
    }

    private unpopulated_row(
        row: number,
        column_indices: readonly number[] | null,
    ): (RenderedCell | null)[] {
        const width = column_indices === null ? this.cols : column_indices.length;
        const out: (RenderedCell | null)[] = [];
        // The row's merges are found once, not once per column.
        const covered = this.merges.row_lookup(row);
        for (let index = 0; index < width; index++) {
            const column = column_indices === null ? index : column_indices[index];
            out.push(covered(column) ? null : blank_cell());
        }
        return out;
    }
}

export class SparseRowStoreBuilder implements SparseCellSink {
    private row_slot: Int32Array | undefined;
    private populated: Int32Array | undefined;
    private inner: InstanceType<typeof ColumnarStore.Builder> | undefined;

    constructor(private readonly row_count: number, private readonly col_count: number) {}

    rows(populated: Int32Array): void {
        this.row_slot = row_slots(this.row_count, populated);
        this.populated = populated;
        this.inner = new ColumnarStore.Builder(populated.length, this.col_count);
    }

    set(r: number, c: number, cell: RenderedCell | null, number?: number): void {
        const slot = this.row_slot?.[r] ?? -1;
        if (slot === -1 || !this.inner) {
            throw new RangeError(`row ${r} was not declared populated`);
        }
        this.inner.set(slot, c, cell, number);
    }

    build(merges: readonly MergeRange[]): SparseRowStore {
        if (!this.row_slot || !this.populated || !this.inner) {
            throw new Error('sparse store built before its rows were declared');
        }
        return new SparseRowStore(
            this.row_count, this.col_count, this.row_slot, this.inner.build(), new MergeIndex(merges),
            this.populated,
        );
    }
}
