import type { RenderedCell } from '../data-source/interface';
import type { LoadedRow } from '../row-page-codec';

/** A row of cells already built, such as a Pending Row's. */
export function row_of_cells(cells: readonly (RenderedCell | null)[]): LoadedRow {
    const cell = (column: number) => cells[column];
    return { cell, peek: cell };
}

/** `row` with other cells in some source columns; null shows a blank there. */
export function row_with_cells(
    row: LoadedRow,
    cells: ReadonlyMap<number, RenderedCell | null>,
): LoadedRow {
    const or = (column: number, read: 'cell' | 'peek') => {
        const cell = cells.get(column);
        return cell === undefined ? row[read](column) : cell;
    };
    return { cell: (column) => or(column, 'cell'), peek: (column) => or(column, 'peek') };
}
