// NOTE: parse_xls_streaming is synchronous (returns its result directly, not a
// Promise), so XlsDataSource can be constructed synchronously via
// `new XlsDataSource(buf)`.
//
// Memory note for 1M-row goal (Task A7 — resolved): cells flow from the parse
// working-set directly into each sheet's ColumnarStore via parse_xls_streaming's
// `fill` seam (the same shared seam the .xlsx source uses). The legacy densified
// (CellData|null)[][] is never materialized, so the parse working-set and the
// columnar store no longer co-exist as two full representations of the same
// sheet — the transient 2× peak is gone.

import { parse_xls_streaming } from '../parse-xls';
import { ColumnarStore } from './columnar-store';
import { type SheetStore } from './sparse-row-store';
import { weighed_sheet_store } from './weighed-store';
import type { ColumnWindow, DataSource, IndexedRows, RowWindow, WorkbookMeta } from './interface';
import type { MergeRange } from '../types';

export interface XlsOpenOptions {
    /**
     * Refuse with a FileSizeLimitExceededError, before any sheet is read, when
     * opening would hold more than this many bytes. Unset, nothing is checked.
     */
    readonly maxOpenBytes?: number;
    /** Told the estimate, which is then taken even with no limit to check. */
    readonly onOpenEstimate?: (bytes: number) => void;
}

interface SheetEntry {
    name: string;
    rowCount: number;
    estimatedRowBytes?: number;
    columnCount: number;
    merges: MergeRange[];
    hasFormatting: boolean;
    store: SheetStore;
}

export class XlsDataSource implements DataSource {
    private readonly sheets: SheetEntry[];
    /** Structurally immutable after construction; built once (see constructor). */
    private readonly _meta: WorkbookMeta;
    readonly warnings: string[];

    /**
     * Async factory mirroring XlsxDataSource.create, so panel-core can build any
     * format via one `await Source.create(...)` without branching on construction
     * style. parse_xls is synchronous; this just wraps the constructor.
     */
    static async create(buf: Buffer, options: XlsOpenOptions = {}): Promise<XlsDataSource> {
        return new XlsDataSource(buf, options);
    }

    constructor(buf: Buffer, options: XlsOpenOptions = {}) {
        const parsed = parse_xls_streaming(buf, options);
        const has_formatting = parsed.hasFormatting;
        const sheet_warnings: string[] = [];
        this.sheets = parsed.sheets.map((s) => {
            // Fill the columnar store directly from the parse working-set; no
            // intermediate (CellData|null)[][] is ever allocated. The fill seam
            // applies the same null/blank + raw-normalization rules this loop
            // used to apply inline.
            // Only rows that hold cells are stored, as in the .xlsx source, so
            // a DIMENSION declaring a million empty rows costs nothing.
            const { store, estimatedRowBytes, warning } = weighed_sheet_store(s);
            if (warning !== undefined) sheet_warnings.push(warning);
            return {
                name: s.name,
                rowCount: s.rowCount,
                columnCount: s.columnCount,
                estimatedRowBytes,
                merges: s.merges,
                // workbook-level flag; parse_xls exposes no per-sheet formatting granularity
                hasFormatting: has_formatting,
                store,
            };
        });
        this.warnings = [...parsed.warnings, ...sheet_warnings];
        this._meta = {
            hasFormatting: has_formatting,
            sheets: this.sheets.map((s) => ({
                name: s.name,
                rowCount: s.rowCount,
                sourceRowCount: s.rowCount,
                columnCount: s.columnCount,
                ...(s.estimatedRowBytes === undefined ? {} : { estimatedRowBytes: s.estimatedRowBytes }),
                merges: s.merges,
                hasFormatting: s.hasFormatting,
            })),
        };
    }

    meta(): WorkbookMeta {
        return this._meta;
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
