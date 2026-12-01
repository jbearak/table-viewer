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
} from './xlsx-package';
import type { AnchorWorksheetInput } from './formula-anchor-layout';
import type { StructuredFormulaColumnRename } from './xlsx-formula';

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
}

/** Runs workbook writes somewhere other than the calling thread. */
export interface XlsxWorkbookWriterPort {
    /** Resolves to the written bytes, or rejects as the in-process writer would throw. */
    write(job: XlsxWorkbookWriteJob): Promise<Uint8Array>;
}

/**
 * Copy only the fields the writer reads: the controller's worksheet objects
 * also carry maps and closures that must not cross a thread boundary.
 */
export function xlsx_workbook_write_job(
    raw: Uint8Array,
    worksheets: readonly XlsxWorksheetCellEdits[],
    options?: Omit<XlsxWorkbookWriteOptions, 'formulaDependencies'>,
): XlsxWorkbookWriteJob {
    if (options?.structure?.onRestructured !== undefined) {
        throw new Error('A workbook write job cannot carry a callback');
    }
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
    };
}

export function run_xlsx_workbook_write_job(job: XlsxWorkbookWriteJob): Uint8Array {
    const options: XlsxWorkbookWriteOptions = {
        ...(job.structure === undefined ? {} : { structure: job.structure }),
        ...(job.formulaWritePlan === undefined ? {} : {
            formulaWritePlan: restore_xlsx_formula_write_plan(job.formulaWritePlan),
        }),
        ...(job.structuredColumnRenames === undefined ? {} : {
            structuredColumnRenames: job.structuredColumnRenames,
        }),
    };
    return write_xlsx_workbook_cell_edits(
        job.raw,
        job.worksheets,
        Object.keys(options).length === 0 ? undefined : options,
    );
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
