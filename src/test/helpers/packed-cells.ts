import type { PackedCellTable } from '../../data-source/cell-fill';
import type { CellData } from '../../types';

/** A packed table over records given as [row, column, cell], in that order. */
export function packed_table(records: readonly (readonly [number, number, CellData])[]): PackedCellTable {
    return {
        length: records.length,
        ascending: records.every(([row, col], at) => at === 0
            || row > records[at - 1][0] || (row === records[at - 1][0] && col > records[at - 1][1])),
        row: (at) => records[at][0],
        col: (at) => records[at][1],
        cell: (at) => records[at][2],
    };
}
