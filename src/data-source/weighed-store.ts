import type { CellSink, SparseCellSink, StreamingSheet } from './cell-fill';
import { ColumnarStore } from './columnar-store';
import type { RenderedCell } from './interface';
import { GRID_PAGE_ROWS, RowTextWeights, blank_row_weight } from './row-text-weight';
import { SparseRowStoreBuilder, type SheetStore } from './sparse-row-store';

/**
 * Fill a parsed sheet's store, weighing each row's text on the way, and say
 * what `estimatedRowBytes` the sheet's pages need (see row-text-weight.ts).
 */
export function weighed_sheet_store(sheet: StreamingSheet): {
    store: SheetStore;
    estimatedRowBytes: number | undefined;
    /** See `RowTextWeights.spare_bytes`. */
    spareTextBytes: number | undefined;
    /** A warning naming rows shown empty because they hold too much text. */
    warning?: string;
} {
    // A sparse fill leaves rows it holds nothing for blank, and the grid is
    // still sent a blank cell for each of their columns.
    const weights = new RowTextWeights(
        sheet.rowCount,
        sheet.fill_present ? blank_row_weight(sheet.columnCount) : 0,
    );
    const weigh = <S extends CellSink>(inner: S) => ({
        set(r: number, c: number, cell: RenderedCell | null, number?: number): void {
            weights.add(r, cell);
            inner.set(r, c, cell, number);
        },
    });
    let store: SheetStore;
    if (sheet.fill_present) {
        const sparse = new SparseRowStoreBuilder(sheet.rowCount, sheet.columnCount);
        const sink: SparseCellSink = { ...weigh(sparse), rows: (populated) => {
            weights.populated(populated);
            sparse.rows(populated);
        } };
        sheet.fill_present(sink);
        store = sparse.build(sheet.merges);
    } else {
        const dense = new ColumnarStore.Builder(sheet.rowCount, sheet.columnCount);
        sheet.fill(weigh(dense));
        store = dense.build();
    }
    const withheld = weights.withheld();
    const estimatedRowBytes = weights.finish(GRID_PAGE_ROWS);
    const named = withheld.slice(0, 3).map((row) => row + 1).join(', ');
    return {
        store,
        estimatedRowBytes,
        spareTextBytes: weights.spare_bytes,
        ...(withheld.length === 0 ? {} : {
            warning: withheld.length === 1
                ? `Sheet "${sheet.name}": row ${named} holds too much text to show and is shown empty.`
                : `Sheet "${sheet.name}": rows ${named}`
                    + `${withheld.length > 3 ? ` and ${withheld.length - 3} more` : ''} hold too much text to show `
                    + 'and are shown empty.',
        }),
    };
}
