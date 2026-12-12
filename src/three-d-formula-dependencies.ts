import {
    MAX_WORKBOOK_FORMULA_RANGES,
    MAX_WORKBOOK_FORMULA_REFERENCES,
    type WorkbookBudget,
} from './spreadsheet-safety';
import { three_d_formula_issues, workbook_3d_formula_references } from './xlsx-formula';

const STRIDE = 7;

/**
 * Append the packed dependency records a formula reads through 3D
 * references to `out`, uncharged: they are a sheet's optional dependencies,
 * which the formula graph keeps only where they fit after every ordinary one
 * (`compile_workbook_formula_graph`). A formula whose records could never fit
 * a cap is not kept, so it takes no room from one that could.
 */
export function collect_3d_formula_dependencies(
    budget: WorkbookBudget,
    formula: string,
    row: number,
    column: number,
    sheet_index: number,
    sheet_names: readonly string[],
    out: number[],
    on_edit: number[],
): void {
    if (budget.collected_3d_references >= MAX_WORKBOOK_FORMULA_REFERENCES) {
        if (three_d_formula_issues(formula).length) on_edit.push(row, column);
        return;
    }
    const references = workbook_3d_formula_references(formula, sheet_index, sheet_names);
    const ranges = references.filter((reference) =>
        reference.firstRow !== reference.lastRow
        || reference.firstColumn !== reference.lastColumn).length;
    // A formula past either cap could never be admitted. Skipped, it takes
    // no room from a later one that could.
    if (
        budget.collected_3d_references + references.length > MAX_WORKBOOK_FORMULA_REFERENCES
        || budget.collected_3d_ranges + ranges > MAX_WORKBOOK_FORMULA_RANGES
    ) {
        on_edit.push(row, column);
        return;
    }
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
 * Drop, in place, each formula's collected 3D records that cannot fit beside
 * every ordinary A1 reference the workbook's budget charged, so the metadata
 * carries only what the formula graph could keep. Each formula is checked on
 * its own: which of several fit together depends on the Header Row, so the
 * graph decides that. Structured references are
 * left out of that count: the graph keeps them only under an active Header
 * Row, which can change after open. The graph checks again when it compiles;
 * this only spares a snapshot the records it could never keep.
 */
export function prune_3d_formula_dependencies(
    budget: WorkbookBudget,
    sheets: readonly number[][],
    on_edit: readonly number[][],
): void {
    const references_left = MAX_WORKBOOK_FORMULA_REFERENCES
        - (budget.total_formula_references - budget.structured_references);
    const ranges_left = MAX_WORKBOOK_FORMULA_RANGES
        - (budget.total_formula_ranges - budget.structured_ranges);
    for (const [sheet, records] of sheets.entries()) {
        let kept = 0;
        let offset = 0;
        while (offset < records.length) {
            let end = offset;
            let references = 0;
            let ranges = 0;
            while (
                end < records.length
                && records[end] === records[offset]
                && records[end + 1] === records[offset + 1]
            ) {
                references += 1;
                if (records[end + 3] !== records[end + 5] || records[end + 4] !== records[end + 6]) {
                    ranges += 1;
                }
                end += STRIDE;
            }
            if (references <= references_left && ranges <= ranges_left) {
                for (let index = offset; index < end; index += 1) records[kept++] = records[index];
            } else {
                on_edit[sheet].push(records[offset], records[offset + 1]);
            }
            offset = end;
        }
        records.length = kept;
    }
}

