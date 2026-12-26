// What one Save changed in a workbook, when all it changed is the literal
// value of cells it names. The writer reports it with the bytes, and the open
// source takes the cells instead of parsing the file again (see
// `XlsxDataSource.with_saved_cells`).
//
// Any other Save reports nothing and its file is parsed: a cut, a link or
// formula edit, a value a formula reads, rich text, a renamed column that a
// formula names, and a row or column change each alter more than the cells
// they name.
import type { RenderedCell } from './data-source/interface';
import type { RowElementIndex } from './ooxml-worksheet-scan';

/** Survives structured clone. */
export interface XlsxSavedCells {
    readonly sheets: readonly XlsxSavedSheetCells[];
}

export interface XlsxSavedSheetCells {
    readonly sheetIndex: number;
    /** The written worksheet part's own digest (`XlsxPartDigests.worksheetPartDigests`). */
    readonly partDigest: string;
    /** Where the written part's rows are (`XlsxStructuralObservation.rowElements`). */
    readonly rowElements: RowElementIndex | undefined;
    /** The rows and columns the written part's `<dimension>` declares; absent when it declares none. */
    readonly extent?: { readonly rows: number; readonly columns: number };
    readonly cells: readonly XlsxSavedCell[];
}

export interface XlsxSavedCell {
    readonly row: number;
    readonly col: number;
    /** The cell as a parse of the written file reads it, apart from links and merges. */
    readonly cell: RenderedCell;
    /** Whether it counts toward the workbook's `hasFormatting`. */
    readonly formatted: boolean;
}

/**
 * Most replaced cells one workbook keeps over its parsed ones, across Saves:
 * about 20 MB of them. A Save that would pass it is parsed instead, which
 * starts over from none.
 */
export const MAX_SAVED_CELLS = 50_000;
