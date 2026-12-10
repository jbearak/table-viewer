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
} from './interface';
import type { MergeRange } from '../types';
import { create_xlsx_append_style_dependency_fingerprinter } from '../xlsx-package';
import { MergeIndex } from '../webview/merge-index';
import type { RenderedCell } from './interface';
import type { SparseCellSink } from './cell-fill';

/** The reads XlsxDataSource makes of a sheet's cells. */
type SheetStore = Pick<ColumnarStore, 'rowCount' | 'read_window' | 'read_rows_indexed' | 'read_columns'> & {
    /** The rows that hold cells, ascending; absent for a dense store. */
    readonly populatedRows?: Int32Array;
};

const blank_cell = (): RenderedCell => ({ raw: '', formatted: '', bold: false, italic: false, rawType: 'empty' });

/**
 * A sheet store that holds only its populated rows, in a {@link ColumnarStore}
 * over those rows. Every other row reads as blank, or null where a merge covers
 * it, so a 4 KB file declaring 195,312 x 256 cells costs its few rows, not a
 * 50M-cell store.
 */
class SparseRowStore implements SheetStore {
    constructor(
        private readonly rows: number,
        private readonly cols: number,
        /** Row -> row of `inner`, or -1 for an unpopulated row. */
        private readonly row_slot: Int32Array,
        private readonly inner: ColumnarStore,
        private readonly merges: MergeIndex,
        readonly populatedRows: Int32Array,
    ) {}

    get rowCount(): number { return this.rows; }

    read_window(start_row: number, count: number): (RenderedCell | null)[][] {
        return this.read_range(start_row, count, (slot, n) => this.inner.read_window(slot, n),
            (row) => this.unpopulated_row(row, null));
    }

    read_columns(
        start_row: number,
        count: number,
        column_indices: readonly number[],
    ): (RenderedCell | null)[][] {
        for (const column of column_indices) {
            if (!Number.isInteger(column) || column < 0 || column >= this.cols) {
                throw new RangeError(`column index ${column} out of range (${this.cols} columns)`);
            }
        }
        return this.read_range(start_row, count,
            (slot, n) => this.inner.read_columns(slot, n, column_indices),
            (row) => this.unpopulated_row(row, column_indices));
    }

    read_rows_indexed(row_indices: ArrayLike<number>): (RenderedCell | null)[][] {
        const slots: number[] = [];
        for (let position = 0; position < row_indices.length; position++) {
            const row = row_indices[position];
            if (!Number.isInteger(row) || row < 0 || row >= this.rows) {
                throw new RangeError(`row index ${row} out of range (${this.rows} rows)`);
            }
            if (this.row_slot[row] !== -1) slots.push(this.row_slot[row]);
        }
        const stored = this.inner.read_rows_indexed(slots);
        let next = 0;
        return Array.from(row_indices, (row) =>
            this.row_slot[row] !== -1 ? stored[next++] : this.unpopulated_row(row, null));
    }

    /** Rows [start, start + count), reading runs of consecutive stored rows in one call. */
    private read_range(
        start_row: number,
        count: number,
        read_stored: (slot: number, count: number) => (RenderedCell | null)[][],
        read_unpopulated: (row: number) => (RenderedCell | null)[],
    ): (RenderedCell | null)[][] {
        const start = Math.max(0, Math.min(start_row, this.rows));
        const end = Math.min(start + count, this.rows);
        const out: (RenderedCell | null)[][] = [];
        let row = start;
        while (row < end) {
            const slot = this.row_slot[row];
            if (slot === -1) {
                out.push(read_unpopulated(row));
                row++;
                continue;
            }
            let run = 1;
            while (row + run < end && this.row_slot[row + run] === slot + run) run++;
            for (const stored of read_stored(slot, run)) out.push(stored);
            row += run;
        }
        return out;
    }

    private unpopulated_row(
        row: number,
        column_indices: readonly number[] | null,
    ): (RenderedCell | null)[] {
        const width = column_indices === null ? this.cols : column_indices.length;
        const out: (RenderedCell | null)[] = [];
        // The row's merges are found once, not once per column.
        const covered = this.merges.row_lookup(row);
        for (let index = 0; index < width; index++) {
            const column = column_indices === null ? index : column_indices[index];
            out.push(covered(column) ? null : blank_cell());
        }
        return out;
    }
}

class SparseRowStoreBuilder implements SparseCellSink {
    private row_slot: Int32Array | undefined;
    private populated: Int32Array | undefined;
    private inner: InstanceType<typeof ColumnarStore.Builder> | undefined;

    constructor(private readonly row_count: number, private readonly col_count: number) {}

    rows(populated: Int32Array): void {
        const row_slot = new Int32Array(this.row_count).fill(-1);
        populated.forEach((row, slot) => { row_slot[row] = slot; });
        this.row_slot = row_slot;
        this.populated = populated;
        this.inner = new ColumnarStore.Builder(populated.length, this.col_count);
    }

    set(r: number, c: number, cell: RenderedCell | null): void {
        const slot = this.row_slot?.[r] ?? -1;
        if (slot === -1 || !this.inner) {
            throw new RangeError(`row ${r} was not declared populated`);
        }
        this.inner.set(slot, c, cell);
    }

    build(merges: readonly MergeRange[]): SparseRowStore {
        if (!this.row_slot || !this.populated || !this.inner) {
            throw new Error('sparse store built before its rows were declared');
        }
        return new SparseRowStore(
            this.row_count, this.col_count, this.row_slot, this.inner.build(), new MergeIndex(merges),
            this.populated,
        );
    }
}

interface SheetEntry {
    name: string;
    worksheetId?: string;
    rowCount: number;
    columnCount: number;
    merges: MergeRange[];
    hasFormatting: boolean;
    formulaDependencies?: PackedFormulaDependencies;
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
    private readonly style_dependency_fingerprint: (
        indexes: readonly (number | null)[],
        row_style_index?: number,
    ) => string;

    private constructor(
        sheets: SheetEntry[],
        hasFormatting: boolean,
        warnings: string[],
        raw: Uint8Array,
    ) {
        this.sheets = sheets;
        this.warnings = warnings;
        this.style_dependency_fingerprint
            = create_xlsx_append_style_dependency_fingerprinter(raw);
        this._meta = {
            hasFormatting,
            sheets: sheets.map((s) => ({
                name: s.name,
                worksheetId: s.worksheetId,
                rowCount: s.rowCount,
                sourceRowCount: s.rowCount,
                columnCount: s.columnCount,
                merges: s.merges,
                hasFormatting: s.hasFormatting,
                ...(s.formulaDependencies?.length
                    ? { formulaDependencies: s.formulaDependencies }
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
        const sheets: SheetEntry[] = parsed.sheets.map((s) => {
            // Fill the store directly from the parse working-set; no
            // intermediate (CellData|null)[][] is ever allocated. The fill seam
            // applies the same null/blank + raw-normalization rules this loop
            // used to apply inline, and stores only the rows that hold cells.
            let store: SheetStore;
            if (s.fill_present) {
                const sparse = new SparseRowStoreBuilder(s.rowCount, s.columnCount);
                s.fill_present(sparse);
                store = sparse.build(s.merges);
            } else {
                const dense = new ColumnarStore.Builder(s.rowCount, s.columnCount);
                s.fill(dense);
                store = dense.build();
            }
            return {
                name: s.name,
                worksheetId: s.worksheetId,
                rowCount: s.rowCount,
                columnCount: s.columnCount,
                merges: s.merges,
                // workbook-level flag; parse_xlsx exposes no per-sheet formatting granularity
                hasFormatting: has_formatting,
                ...(s.formulaDependencies?.length
                    ? { formulaDependencies: s.formulaDependencies }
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
        return new XlsxDataSource(sheets, has_formatting, parsed.warnings, buf);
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
