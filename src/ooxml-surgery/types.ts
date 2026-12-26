import type { CellHyperlink, CellTextStyle, RichTextRun } from '../cell-content';
import type { XlsxCellEdit, XlsxWriteOptions } from '../xlsx-cell-write';
import type { XlsxHyperlinkEdit } from '../xlsx-hyperlink-write';
import type { RowElementIndex } from '../ooxml-worksheet-scan';

export interface XlsxAppendedRowShell {
    /** Canonical zero-based physical row. */
    readonly row: number;
    readonly cellStyleIndexes: readonly (number | null)[];
    readonly rowStyleIndex?: number;
    readonly thickTop?: true;
    readonly thickBottom?: true;
    readonly phonetic?: true;
    readonly height?: number;
}

export interface XlsxWorksheetRowChanges {
    /** Authoritative physical worksheet extent before this change. */
    readonly sourceRowCount: number;
    /** Ordered canonical suffix rows to remove. */
    readonly removeRows: readonly number[];
    /** Ordered physical row shells to append after removals. */
    readonly appendRows: readonly XlsxAppendedRowShell[];
}

/** One pure worksheet-part edit, independent of ZIP/package routing. */
export interface WorksheetEditRequest {
    readonly worksheet_xml: Uint8Array;
    readonly relationships_xml: string | null;
    readonly cell_edits: readonly XlsxCellEdit[];
    readonly hyperlink_edits?: readonly XlsxHyperlinkEdit[];
    readonly row_changes?: XlsxWorksheetRowChanges;
    readonly write_options: XlsxWriteOptions;
    /** Report `row_elements`. Only for a request with no hyperlink edits. */
    readonly locate_rows?: boolean;
}

/** Replacement parts and package-level facts produced by one worksheet edit. */
export interface WorksheetEditResult {
    readonly worksheet_xml: Uint8Array;
    /** Replacement relationships text, or null when that part is unchanged. */
    readonly relationships_xml: string | null;
    /** True when an edit removed at least one worksheet formula. */
    readonly formula_removed: boolean;
    /** True when calcChain no longer describes the worksheet formulas. */
    readonly calculation_chain_stale: boolean;
    /** Where the rows of `worksheet_xml` are, when `locate_rows` asked and the edits are all in rows it had. */
    readonly row_elements?: RowElementIndex;
}

export type {
    CellHyperlink,
    CellTextStyle,
    RichTextRun,
    XlsxCellEdit,
    XlsxHyperlinkEdit,
    XlsxWriteOptions,
};
