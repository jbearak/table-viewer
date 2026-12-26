// NOTE: parse_xlsx_streaming is async (returns a Promise), so XlsxDataSource cannot
// be constructed synchronously. Use the static async factory
// `XlsxDataSource.create(buf)` instead of `new XlsxDataSource(buf)`.
//
// Memory note for 1M-row goal (Task A7 — resolved): cells flow from the parse
// working-set directly into each sheet's ColumnarStore via parse_xlsx_streaming's
// `fill` seam. The legacy densified (CellData|null)[][] is never materialized, so
// the parse working-set and the columnar store no longer co-exist as two full
// representations of the same sheet — the transient 2× peak is gone.

import { parse_xlsx_streaming } from '../parse-xlsx';
import { ColumnarStore } from './columnar-store';
import type {
    ColumnWindow,
    DataSource,
    PackedFormulaDependencies,
    PackedStructuredFormulaReferences,
    PackedFormulaCells,
    PackedPendingFormulaCells,
    IndexedRows,
    RowWindow,
    WorkbookMeta,
    SheetMeta,
} from './interface';
import type { MergeRange } from '../types';
import { create_xlsx_append_style_dependency_fingerprinter } from '../xlsx-package';
import { MergeIndex } from '../webview/merge-index';
import { MAX_SAVED_CELLS, type XlsxSavedCells } from '../xlsx-saved-cells';
import type { FormattedCell } from './cell-fill';
import { OverlaidSheetStore } from './overlaid-sheet-store';
import { rendered_cell_weight } from './row-text-weight';
import type { SheetStore } from './sparse-row-store';
import { weighed_sheet_store } from './weighed-store';

interface SheetEntry {
    hyperlinkRanges?: SheetMeta['hyperlinkRanges'];
    name: string;
    worksheetId?: string;
    rowCount: number;
    columnCount: number;
    estimatedRowBytes?: number;
    /** See `RowTextWeights.spare_bytes`. */
    spareTextBytes: number | undefined;
    merges: MergeRange[];
    formulaDependencies?: PackedFormulaDependencies;
    optionalFormulaDependencies?: PackedFormulaDependencies;
    formulaCache?: import('../xlsx-formula-cache').FormulaCacheDependencies;
    structuredFormulaReferences?: PackedStructuredFormulaReferences;
    formulaCells?: PackedFormulaCells;
    pendingFormulaCells?: PackedPendingFormulaCells;
    store: SheetStore;
}

export class XlsxDataSource implements DataSource {
    private readonly sheets: SheetEntry[];
    /** Structurally immutable after construction; built once (see constructor). */
    private readonly _meta: WorkbookMeta;
    readonly warnings: string[];

    private constructor(
        sheets: SheetEntry[],
        /** A cell that makes the workbook-level `hasFormatting` true. */
        private readonly formatted_cell: FormattedCell | undefined,
        warnings: string[],
        private readonly style_dependency_fingerprint: (
            indexes: readonly (number | null)[],
            row_style_index?: number,
        ) => string,
    ) {
        this.sheets = sheets;
        this.warnings = warnings;
        this._meta = {
            hasFormatting: formatted_cell !== undefined,
            sheets: sheets.map((s) => ({
                name: s.name,
                worksheetId: s.worksheetId,
                rowCount: s.rowCount,
                sourceRowCount: s.rowCount,
                columnCount: s.columnCount,
                ...(s.estimatedRowBytes === undefined ? {} : { estimatedRowBytes: s.estimatedRowBytes }),
                merges: s.merges,
                ...(s.hyperlinkRanges?.length ? { hyperlinkRanges: s.hyperlinkRanges } : {}),
                // workbook-level flag; parse_xlsx exposes no per-sheet formatting granularity
                hasFormatting: formatted_cell !== undefined,
                copyRawNumbers: true as const,
                ...(s.formulaDependencies?.length
                    ? { formulaDependencies: s.formulaDependencies }
                    : {}),
                ...(s.formulaCache ? { formulaCache: s.formulaCache } : {}),
                ...(s.optionalFormulaDependencies?.length
                    ? { optionalFormulaDependencies: s.optionalFormulaDependencies }
                    : {}),
                ...(s.structuredFormulaReferences?.references.length
                    ? { structuredFormulaReferences: s.structuredFormulaReferences }
                    : {}),
                ...(s.formulaCells?.length ? { formulaCells: s.formulaCells } : {}),
                ...(s.pendingFormulaCells?.length
                    ? { pendingFormulaCells: s.pendingFormulaCells }
                    : {}),
            })),
        };
    }

    static async create(buf: Uint8Array): Promise<XlsxDataSource> {
        const parsed = await parse_xlsx_streaming(buf);
        const sheet_warnings: string[] = [];
        const sheets: SheetEntry[] = parsed.sheets.map((s) => {
            // Fill the store directly from the parse working-set; no
            // intermediate (CellData|null)[][] is ever allocated. The fill seam
            // applies the same null/blank + raw-normalization rules this loop
            // used to apply inline, and stores only the rows that hold cells.
            const { store, estimatedRowBytes, spareTextBytes, warning } = weighed_sheet_store(s);
            if (warning !== undefined) sheet_warnings.push(warning);
            return {
                name: s.name,
                worksheetId: s.worksheetId,
                rowCount: s.rowCount,
                columnCount: s.columnCount,
                ...(estimatedRowBytes === undefined ? {} : { estimatedRowBytes }),
                spareTextBytes,
                merges: s.merges,
                ...(s.hyperlinkRanges?.length ? { hyperlinkRanges: s.hyperlinkRanges } : {}),
                ...(s.formulaDependencies?.length
                    ? { formulaDependencies: s.formulaDependencies }
                    : {}),
                ...(s.formulaCache ? { formulaCache: s.formulaCache } : {}),
                ...(s.optionalFormulaDependencies?.length
                    ? { optionalFormulaDependencies: s.optionalFormulaDependencies }
                    : {}),
                ...(s.structuredFormulaReferences?.references.length
                    ? { structuredFormulaReferences: s.structuredFormulaReferences }
                    : {}),
                ...(s.formulaCells?.length ? { formulaCells: s.formulaCells } : {}),
                ...(s.pendingFormulaCells?.length
                    ? { pendingFormulaCells: s.pendingFormulaCells }
                    : {}),
                store,
            };
        });
        return new XlsxDataSource(
            sheets, parsed.formattedCell, [...parsed.warnings, ...sheet_warnings],
            create_xlsx_append_style_dependency_fingerprinter(buf),
        );
    }

    /**
     * This workbook as a parse of the file reads after a Save that changed only
     * these literal cells, or undefined when that is not certain and the file
     * has to be parsed.
     *
     * A literal in place of a literal or a blank leaves every formula, link,
     * merge, name and style of the workbook as it was, which leaves these: the
     * sheet's extent, the rows that hold cells, the text a page of rows
     * carries, and whether any cell is formatted.
     */
    with_saved_cells(saved: XlsxSavedCells): XlsxDataSource | undefined {
        const sheets = this.sheets.slice();
        let formatted = this.formatted_cell;
        let newly_formatted: FormattedCell | undefined;
        for (const { sheetIndex, extent, cells } of saved.sheets) {
            const sheet = sheets[sheetIndex];
            if (
                sheet?.spareTextBytes === undefined
                || (extent !== undefined && (extent.rows > sheet.rowCount || extent.columns > sheet.columnCount))
            ) return undefined;
            let spare = sheet.spareTextBytes;
            for (const { row, col, cell, formatted: is_formatted } of cells) {
                if (row >= sheet.rowCount || col >= sheet.columnCount || !holds_row(sheet.store, row)) return undefined;
                const before = sheet.store.read_columns(row, 1, [col])[0][0];
                // A merge covers it, or a one-cell link is on it.
                if (before === null || before.hyperlink !== undefined) return undefined;
                spare -= Math.max(0, rendered_cell_weight(cell) - rendered_cell_weight(before));
                if (is_formatted) newly_formatted ??= { sheetIndex, row, col };
                else if (formatted?.sheetIndex === sheetIndex && formatted.row === row && formatted.col === col) {
                    formatted = undefined;
                }
            }
            if (spare < 0) return undefined;
            sheets[sheetIndex] = {
                ...sheet, store: OverlaidSheetStore.over(sheet.store, cells), spareTextBytes: spare,
            };
        }
        const replaced = sheets.reduce((total, { store }) =>
            total + (store instanceof OverlaidSheetStore ? store.size : 0), 0);
        if (replaced > MAX_SAVED_CELLS) return undefined;
        formatted ??= newly_formatted;
        // Another cell may be formatted still, and only a parse finds it.
        if (formatted === undefined && this.formatted_cell !== undefined) return undefined;
        return new XlsxDataSource(sheets, formatted, this.warnings, this.style_dependency_fingerprint);
    }

    meta(): WorkbookMeta {
        return this._meta;
    }

    append_style_dependency_fingerprint(
        cell_style_indexes: readonly (number | null)[],
        row_style_index?: number,
    ): string {
        return this.style_dependency_fingerprint(cell_style_indexes, row_style_index);
    }

    read_rows(sheet_index: number, start_row: number, count: number): RowWindow {
        if (sheet_index < 0 || sheet_index >= this.sheets.length) {
            throw new RangeError(`sheet index ${sheet_index} out of range (${this.sheets.length} sheets)`);
        }
        const s = this.sheets[sheet_index];
        // Clamp to the same bounds ColumnarStore.read_window applies internally so
        // the reported startRow always matches the offset the returned rows begin
        // at (an out-of-range start_row would otherwise desync the two).
        const clamped = Math.max(0, Math.min(start_row, s.store.rowCount));
        return { startRow: clamped, rows: s.store.read_window(clamped, count) };
    }

    populated_canonical_rows(sheet_index: number): ArrayLike<number> | undefined {
        return this.sheets[sheet_index]?.store.populatedRows;
    }

    read_rows_indexed(sheet_index: number, row_indices: ArrayLike<number>): IndexedRows {
        if (!Number.isInteger(sheet_index) || sheet_index < 0 || sheet_index >= this.sheets.length) {
            throw new RangeError(`sheet index ${sheet_index} out of range (${this.sheets.length} sheets)`);
        }
        return { rows: this.sheets[sheet_index].store.read_rows_indexed(row_indices) };
    }

    read_columns(
        sheet_index: number,
        start_row: number,
        count: number,
        column_indices: readonly number[],
    ): ColumnWindow {
        if (sheet_index < 0 || sheet_index >= this.sheets.length) {
            throw new RangeError(`sheet index ${sheet_index} out of range (${this.sheets.length} sheets)`);
        }
        const sheet = this.sheets[sheet_index];
        const start = Math.max(0, Math.min(start_row, sheet.store.rowCount));
        return {
            startRow: start,
            rows: sheet.store.read_columns(start, count, column_indices),
        };
    }

    close(): void { /* GC */ }
}

/** Whether `row` holds a cell in the file. A new cell in any other row adds it to the rows that do. */
function holds_row({ populatedRows }: SheetStore, row: number): boolean {
    if (populatedRows === undefined) return true;
    let low = 0;
    let high = populatedRows.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (populatedRows[middle] < row) low = middle + 1;
        else high = middle;
    }
    return populatedRows[low] === row;
}
