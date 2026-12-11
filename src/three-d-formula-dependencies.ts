import {
    MAX_WORKBOOK_FORMULA_RANGES,
    MAX_WORKBOOK_FORMULA_REFERENCES,
    type WorkbookBudget,
} from './spreadsheet-safety';
import { workbook_3d_formula_references } from './xlsx-formula';

const STRIDE = 7;

/**
 * Append the packed dependency records a formula reads through 3D
 * references to `out`, uncharged. They join a sheet's dependencies only
 * through {@link admit_3d_formula_dependencies}. Past what the reference
 * cap could ever admit, they are not kept.
 */
export function collect_3d_formula_dependencies(
    budget: WorkbookBudget,
    formula: string,
    row: number,
    column: number,
    sheet_index: number,
    sheet_names: readonly string[],
    out: number[],
): void {
    if (budget.collected_3d_references >= MAX_WORKBOOK_FORMULA_REFERENCES) return;
    const references = workbook_3d_formula_references(formula, sheet_index, sheet_names);
    const ranges = references.filter((reference) =>
        reference.firstRow !== reference.lastRow
        || reference.firstColumn !== reference.lastColumn).length;
    // A formula past either cap could never be admitted. Skipped, it takes
    // no room from a later one that could.
    if (
        budget.collected_3d_references + references.length > MAX_WORKBOOK_FORMULA_REFERENCES
        || budget.collected_3d_ranges + ranges > MAX_WORKBOOK_FORMULA_RANGES
    ) return;
    budget.collected_3d_references += references.length;
    budget.collected_3d_ranges += ranges;
    for (const reference of references) {
        out.push(
            row,
            column,
            reference.sourceSheetIndex,
            reference.firstRow,
            reference.firstColumn,
            reference.lastRow,
            reference.lastColumn,
        );
    }
}

/**
 * Add each formula's collected 3D records to its sheet's dependencies, after
 * every sheet's own references are charged, while they fit the workbook's
 * reference and range caps.
 *
 * A 3D reference reads its cells on every worksheet in its span, so it costs
 * one record per worksheet. Charged as it was read, that could refuse a
 * workbook that opened before 3D references had dependencies. Admitted last,
 * it never refuses one: a formula whose records do not fit keeps none of
 * them, and edits in its span reach it no more than they did before.
 */
export function admit_3d_formula_dependencies(
    budget: WorkbookBudget,
    sheets: readonly { readonly dependencies: number[]; readonly threeD: readonly number[] }[],
): void {
    for (const { dependencies, threeD: records } of sheets) {
        let offset = 0;
        while (offset < records.length) {
            const row = records[offset];
            const column = records[offset + 1];
            let end = offset;
            let references = 0;
            let ranges = 0;
            while (end < records.length && records[end] === row && records[end + 1] === column) {
                references += 1;
                if (records[end + 3] !== records[end + 5] || records[end + 4] !== records[end + 6]) {
                    ranges += 1;
                }
                end += STRIDE;
            }
            if (
                budget.total_formula_references + references <= MAX_WORKBOOK_FORMULA_REFERENCES
                && budget.total_formula_ranges + ranges <= MAX_WORKBOOK_FORMULA_RANGES
            ) {
                budget.total_formula_references += references;
                budget.total_formula_ranges += ranges;
                for (let index = offset; index < end; index += 1) dependencies.push(records[index]);
            }
            offset = end;
        }
    }
}
