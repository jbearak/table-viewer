// A parsed sheet's store with some of its cells replaced by the ones a Save
// wrote over them, so the file does not have to be parsed again.

import { ColumnarStore } from './columnar-store';
import type { RenderedCell } from './interface';
import type { SheetStore } from './sparse-row-store';
import type { XlsxSavedCell } from '../xlsx-saved-cells';

type Row = (RenderedCell | null)[];

/** One worksheet's cells as parsed, but for the replaced ones. */
export class OverlaidSheetStore implements SheetStore {
    readonly populatedRows?: Int32Array;

    private constructor(
        private readonly base: SheetStore,
        /** Row -> column -> the cell's row in `cells`. */
        private readonly slots: ReadonlyMap<number, ReadonlyMap<number, number>>,
        /** The replaced cells, one to a row, kept and read back as a parse's are. */
        private readonly cells: ColumnarStore,
    ) {
        if (base.populatedRows !== undefined) this.populatedRows = base.populatedRows;
    }

    /**
     * `store` with `saved` over it. Over an overlaid store the two sets of
     * cells become one, so a read passes through one overlay however many
     * Saves there were.
     */
    static over(store: SheetStore, saved: readonly XlsxSavedCell[]): OverlaidSheetStore {
        const below = store instanceof OverlaidSheetStore ? store : undefined;
        const replaced = new Map<number, Map<number, RenderedCell | null>>();
        let count = 0;
        const replace = (row: number, col: number, cell: RenderedCell | null): void => {
            let columns = replaced.get(row);
            if (columns === undefined) replaced.set(row, columns = new Map());
            if (!columns.has(col)) count += 1;
            columns.set(col, cell);
        };
        if (below !== undefined) {
            for (const [row, columns] of below.slots) {
                for (const [col, slot] of columns) replace(row, col, below.cell_at(slot));
            }
        }
        for (const { row, col, cell } of saved) replace(row, col, cell);
        const cells = new ColumnarStore.Builder(count, 1);
        let next = 0;
        const slots = new Map([...replaced].map(([row, columns]) => [row, new Map(
            [...columns].map(([col, cell]) => {
                cells.set(next, 0, cell);
                return [col, next++] as const;
            }),
        )] as const));
        return new OverlaidSheetStore(below?.base ?? store, slots, cells.build());
    }

    get rowCount(): number { return this.base.rowCount; }
    /** How many cells are replaced. */
    get size(): number { return this.cells.rowCount; }

    read_window(start_row: number, count: number): Row[] {
        const start = this.clamped(start_row);
        return this.replace_cells(this.base.read_window(start, count), (index) => start + index);
    }

    read_rows_indexed(row_indices: ArrayLike<number>): Row[] {
        return this.replace_cells(this.base.read_rows_indexed(row_indices), (index) => row_indices[index]);
    }

    read_columns(start_row: number, count: number, column_indices: readonly number[]): Row[] {
        const start = this.clamped(start_row);
        return this.replace_cells(
            this.base.read_columns(start, count, column_indices), (index) => start + index, column_indices,
        );
    }

    get poolSize(): number {
        return this.base.poolSize;
    }

    /** Only a sheet just parsed is sent to another thread. */
    parts(): never {
        throw new Error('A sheet with saved cells over it stays on its thread.');
    }

    /** Where the base starts reading for `start_row`. */
    private clamped(start_row: number): number {
        return Math.max(0, Math.min(start_row, this.rowCount));
    }

    /** A cell of its own for each read, as the base gives. */
    private cell_at(slot: number): RenderedCell | null {
        return this.cells.read_window(slot, 1)[0][0];
    }

    private replace_cells(
        rows: Row[], row_at: (index: number) => number, column_indices?: readonly number[],
    ): Row[] {
        for (let index = 0; index < rows.length; index += 1) {
            const columns = this.slots.get(row_at(index));
            if (columns === undefined) continue;
            const row = rows[index];
            if (column_indices === undefined) {
                for (const [col, slot] of columns) row[col] = this.cell_at(slot);
                continue;
            }
            column_indices.forEach((col, at) => {
                const slot = columns.get(col);
                if (slot !== undefined) row[at] = this.cell_at(slot);
            });
        }
        return rows;
    }
}
