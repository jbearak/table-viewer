// One XLSX workbook write as plain data, so a host can run it on another
// thread. The controller keeps every check that reads the open source, the
// disk, or host state; a job is only `write_xlsx_workbook_cell_edits` on bytes
// it was given.
import {
    restore_xlsx_formula_write_plan,
    write_xlsx_workbook_cell_edits,
    xlsx_formula_write_plan_contents,
    XlsxStructuralRefusalError,
    type XlsxFormulaWritePlanContents,
    type XlsxStructuralWorksheet,
    type XlsxWorkbookWriteOptions,
    type XlsxWorksheetCellEdits,
    type CellsWrittenAsValues,
    type XlsxWrittenCells,
} from './xlsx-package';
import type { AnchorWorksheetInput } from './formula-anchor-layout';
import type { StructuredFormulaColumnRename } from './xlsx-formula';
import type { StoredCellWrite } from './stored-cell';
import type { XlsxSavedCells } from './xlsx-saved-cells';
import { capture_written_cells } from './xlsx-cell-versions';

/** Everything one workbook write reads. Survives structured clone. */
export interface XlsxWorkbookWriteJob {
    readonly raw: Uint8Array;
    readonly worksheets: readonly XlsxWorksheetCellEdits[];
    readonly structure?: {
        readonly anchors: readonly AnchorWorksheetInput[];
        readonly worksheets: readonly XlsxStructuralWorksheet[];
    };
    readonly formulaWritePlan?: XlsxFormulaWritePlanContents;
    readonly structuredColumnRenames?: readonly StructuredFormulaColumnRename[];
    /** Report the written cells as stored before and after (`XlsxWorkbookWriteOptions.onStoredCells`). */
    readonly captureStoredCells?: true | 'revisions';
    /** With `captureStoredCells`, only these (`XlsxWorkbookWriteOptions.storedCellKeys`). */
    readonly storedCellKeys?: XlsxWorkbookWriteOptions['storedCellKeys'];
}

/** What one workbook write gives back. Survives structured clone. */
export interface XlsxWorkbookWriteOutput {
    readonly bytes: Uint8Array;
    /** Per worksheet, when the job asked (`captureStoredCells`). */
    readonly storedCells?: readonly { readonly sheetIndex: number; readonly cells: readonly StoredCellWrite[] }[];
    /** Cells written as their values past a carry budget (`XlsxWorkbookWriteOptions.onCellsAsValues`). */
    readonly cellsAsValues?: CellsWrittenAsValues;
    /** Every cell the write changed, when their literal values are all it changed (`XlsxWorkbookWriteOptions.onSavedCells`). */
    readonly savedCells?: XlsxSavedCells;
}

/** Runs workbook writes somewhere other than the calling thread. */
export interface XlsxWorkbookWriterPort {
    /** Resolves to what the write gave back, or rejects as the in-process writer would throw. */
    write(job: XlsxWorkbookWriteJob): Promise<XlsxWorkbookWriteOutput>;
}

/**
 * Copy only the fields the writer reads: the controller's worksheet objects
 * also carry maps and closures that must not cross a thread boundary.
 */
export function xlsx_workbook_write_job(
    raw: Uint8Array,
    worksheets: readonly XlsxWorksheetCellEdits[],
    options?: Omit<XlsxWorkbookWriteOptions, 'formulaDependencies' | 'structure' | 'onCellsAsValues' | 'onStoredCells' | 'onWrittenCells' | 'onSavedCells'> & {
        readonly structure?: Omit<NonNullable<XlsxWorkbookWriteOptions['structure']>, 'onRestructured'>;
        readonly captureStoredCells?: true | 'revisions';
    },
): XlsxWorkbookWriteJob {
    return {
        raw,
        worksheets: worksheets.map(({ sheetIndex, edits, link_edits, row_changes }) => ({
            sheetIndex,
            edits,
            ...(link_edits === undefined ? {} : { link_edits }),
            ...(row_changes === undefined ? {} : { row_changes }),
        })),
        ...(options?.structure === undefined ? {} : {
            structure: {
                anchors: options.structure.anchors,
                worksheets: options.structure.worksheets,
            },
        }),
        ...(options?.formulaWritePlan === undefined ? {} : {
            formulaWritePlan: xlsx_formula_write_plan_contents(options.formulaWritePlan),
        }),
        ...(options?.structuredColumnRenames === undefined ? {} : {
            structuredColumnRenames: options.structuredColumnRenames,
        }),
        ...(options?.captureStoredCells === undefined ? {} : { captureStoredCells: options.captureStoredCells }),
        ...(options?.storedCellKeys === undefined ? {} : { storedCellKeys: options.storedCellKeys }),
    };
}

export function run_xlsx_workbook_write_job(job: XlsxWorkbookWriteJob): XlsxWorkbookWriteOutput {
    let as_values: CellsWrittenAsValues | undefined;
    const stored_cells: { sheetIndex: number; cells: readonly StoredCellWrite[] }[] = [];
    const written = new Map<number, XlsxWrittenCells>();
    let saved_cells: XlsxSavedCells | undefined;
    const options: XlsxWorkbookWriteOptions = {
        onCellsAsValues: (counts) => { as_values = counts; },
        onSavedCells: (saved) => { saved_cells = saved; },
        ...(job.structure === undefined ? {} : { structure: job.structure }),
        ...(job.formulaWritePlan === undefined ? {} : {
            formulaWritePlan: restore_xlsx_formula_write_plan(job.formulaWritePlan),
        }),
        ...(job.structuredColumnRenames === undefined ? {} : {
            structuredColumnRenames: job.structuredColumnRenames,
        }),
        ...(job.captureStoredCells === true ? {
            onStoredCells: (sheetIndex: number, cells: readonly StoredCellWrite[]) => {
                stored_cells.push({ sheetIndex, cells });
            },
        } : {}),
        ...(job.captureStoredCells === 'revisions' ? {
            onWrittenCells: (sheetIndex: number, cells: XlsxWrittenCells) => { written.set(sheetIndex, cells); },
        } : {}),
        ...(job.captureStoredCells === undefined || job.storedCellKeys === undefined
            ? {}
            : { storedCellKeys: job.storedCellKeys }),
    };
    const bytes = write_xlsx_workbook_cell_edits(job.raw, job.worksheets, options);
    if (job.captureStoredCells === 'revisions') {
        capture_written_cells(job.raw, bytes, job.storedCellKeys ?? [], (sheetIndex, cells) => {
            stored_cells.push({ sheetIndex, cells });
        }, written);
    }
    return {
        bytes,
        ...(job.captureStoredCells ? { storedCells: stored_cells } : {}),
        ...(as_values === undefined ? {} : { cellsAsValues: as_values }),
        ...(saved_cells === undefined ? {} : { savedCells: saved_cells }),
    };
}

/** A failed job as plain data. */
export type XlsxWorkbookWriteFailure =
    | { readonly kind: 'structuralRefusal'; readonly message: string; readonly sheetIndex: number | undefined }
    | { readonly kind: 'error'; readonly message: string };

export function xlsx_workbook_write_failure(error: unknown): XlsxWorkbookWriteFailure {
    if (error instanceof XlsxStructuralRefusalError) {
        return { kind: 'structuralRefusal', message: error.message, sheetIndex: error.sheetIndex };
    }
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
}

/** The error the in-process writer would have thrown, rebuilt on the calling side. */
export function xlsx_workbook_write_error(failure: XlsxWorkbookWriteFailure): Error {
    return failure.kind === 'structuralRefusal'
        ? new XlsxStructuralRefusalError(failure.message, failure.sheetIndex)
        : new Error(failure.message);
}
