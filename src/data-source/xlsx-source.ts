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
import {
    append_style_dependency_fingerprint_from,
    read_xlsx_append_style_tables,
    type AppendStyleTables,
} from '../xlsx-package';
import { SharedStrings } from './columnar-store';
import { sheet_store_from_parts, type SheetStore } from './sparse-row-store';
import { weighed_sheet_store } from './weighed-store';

interface SheetEntry {
    hyperlinkRanges?: SheetMeta['hyperlinkRanges'];
    name: string;
    worksheetId?: string;
    rowCount: number;
    columnCount: number;
    estimatedRowBytes?: number;
    merges: MergeRange[];
    hasFormatting: boolean;
    formulaDependencies?: PackedFormulaDependencies;
    optionalFormulaDependencies?: PackedFormulaDependencies;
    formulaCache?: import('../xlsx-formula-cache').FormulaCacheDependencies;
    structuredFormulaReferences?: PackedStructuredFormulaReferences;
    formulaCells?: PackedFormulaCells;
    pendingFormulaCells?: PackedPendingFormulaCells;
    store: SheetStore;
}

/** A read workbook as plain data, for another thread to rebuild its source from. */
export interface XlsxSourceParts {
    readonly sheets: readonly (Omit<SheetEntry, 'store'> & { readonly store: ReturnType<SheetStore['parts']> })[];
    /** What the sheets' pools index. */
    readonly strings: readonly string[];
    readonly hasFormatting: boolean;
    readonly warnings: string[];
    readonly styleTables: AppendStyleTables;
}

/** A smaller buffer takes longer to move to another thread than to copy, some 20 microseconds. */
const MIN_MOVED_BYTES = 1024;

/** The buffers of `parts` to move to another thread instead of copying them. */
export function xlsx_source_buffers(parts: XlsxSourceParts): ArrayBuffer[] {
    const arrays = parts.sheets.flatMap(({ store }) => {
        const { pool, columns, flags, types } = 'inner' in store ? store.inner : store;
        return [
            pool, flags, types, ...('inner' in store ? [store.populatedRows] : []),
            ...columns.flatMap((column) => Object.values(column) as (Int32Array | Float64Array | undefined)[]),
        ];
    });
    return arrays.flatMap((array) =>
        array === undefined || array.byteLength < MIN_MOVED_BYTES ? [] : [array.buffer as ArrayBuffer]);
}

export class XlsxDataSource implements DataSource {
    private readonly sheets: SheetEntry[];
    /** Structurally immutable after construction; built once (see constructor). */
    private readonly _meta: WorkbookMeta;
    readonly warnings: string[];

    private constructor(
        sheets: SheetEntry[],
        hasFormatting: boolean,
        warnings: string[],
        private readonly style_tables: AppendStyleTables,
    ) {
        this.sheets = sheets;
        this.warnings = warnings;
        this._meta = {
            hasFormatting,
            sheets: sheets.map((s) => ({
                name: s.name,
                worksheetId: s.worksheetId,
                rowCount: s.rowCount,
                sourceRowCount: s.rowCount,
                columnCount: s.columnCount,
                ...(s.estimatedRowBytes === undefined ? {} : { estimatedRowBytes: s.estimatedRowBytes }),
                merges: s.merges,
                ...(s.hyperlinkRanges?.length ? { hyperlinkRanges: s.hyperlinkRanges } : {}),
                hasFormatting: s.hasFormatting,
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
        const has_formatting = parsed.hasFormatting;
        const sheet_warnings: string[] = [];
        const sheets: SheetEntry[] = parsed.sheets.map((s) => {
            // Fill the store directly from the parse working-set; no
            // intermediate (CellData|null)[][] is ever allocated. The fill seam
            // applies the same null/blank + raw-normalization rules this loop
            // used to apply inline, and stores only the rows that hold cells.
            const { store, estimatedRowBytes, warning } = weighed_sheet_store(s);
            if (warning !== undefined) sheet_warnings.push(warning);
            return {
                name: s.name,
                worksheetId: s.worksheetId,
                rowCount: s.rowCount,
                columnCount: s.columnCount,
                ...(estimatedRowBytes === undefined ? {} : { estimatedRowBytes }),
                merges: s.merges,
                ...(s.hyperlinkRanges?.length ? { hyperlinkRanges: s.hyperlinkRanges } : {}),
                // workbook-level flag; parse_xlsx exposes no per-sheet formatting granularity
                hasFormatting: has_formatting,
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
            sheets, has_formatting, [...parsed.warnings, ...sheet_warnings], read_xlsx_append_style_tables(buf),
        );
    }

    /** The source `parts` was taken from, on the thread the parts were sent to. */
    static from_parts({ sheets, strings, hasFormatting, warnings, styleTables }: XlsxSourceParts): XlsxDataSource {
        return new XlsxDataSource(
            sheets.map((sheet) => ({ ...sheet, store: sheet_store_from_parts(sheet.store, sheet.merges, strings) })),
            hasFormatting, warnings, styleTables,
        );
    }

    /** This source's own arrays, not copies: once they are moved, it can no longer be read. */
    parts(): XlsxSourceParts {
        const strings = new SharedStrings();
        const stores = new Map<SheetEntry, ReturnType<SheetStore['parts']>>();
        // The sheet with the most strings last: no other has to find them.
        [...this.sheets].sort((left, right) => left.store.poolSize - right.store.poolSize)
            .forEach((sheet, at, { length }) => stores.set(sheet, sheet.store.parts(strings, at === length - 1)));
        return {
            sheets: this.sheets.map((sheet) => ({ ...sheet, store: stores.get(sheet)! })),
            strings: strings.list,
            hasFormatting: this._meta.hasFormatting,
            warnings: this.warnings,
            styleTables: this.style_tables,
        };
    }

    meta(): WorkbookMeta {
        return this._meta;
    }

    append_style_dependency_fingerprint(
        cell_style_indexes: readonly (number | null)[],
        row_style_index?: number,
    ): string {
        return append_style_dependency_fingerprint_from(this.style_tables, cell_style_indexes, row_style_index);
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
