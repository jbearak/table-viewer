import type { RenderedCell } from '../data-source/interface';
import type { LoadedRow } from '../row-page-codec';

/** A row of cells already built, such as a Pending Row's. */
export function row_of_cells(cells: readonly (RenderedCell | null)[]): LoadedRow {
    return { cell: (column) => cells[column] };
}

/** `row` with other cells in some source columns; null shows a blank there. */
export function row_with_cells(
    row: LoadedRow,
    cells: ReadonlyMap<number, RenderedCell | null>,
): LoadedRow {
    return {
        cell: (column) => {
            const cell = cells.get(column);
            return cell === undefined ? row.cell(column) : cell;
        },
    };
}
