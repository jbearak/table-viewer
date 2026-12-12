import {
    MAX_WORKBOOK_FORMULA_RANGES,
    MAX_WORKBOOK_FORMULA_REFERENCES,
    assert_safe_formula_ranges,
    assert_safe_formula_references,
    type WorkbookBudget,
} from './spreadsheet-safety';
import {
    a1_formula_references,
    find_sheet_index,
    formula_reference_tokens,
    resized_formula_references,
    resolve_3d_references,
    three_d_formula_issues,
    workbook_a1_formula_references,
    workbook_range_reference,
    workbook_reference_key,
    type WorkbookA1FormulaReference,
} from './xlsx-formula';
import { recalculates_on_edit, type FormulaCacheDependencies } from './xlsx-formula-cache';

const STRIDE = 7;

function append(out: number[], row: number, column: number, ref: WorkbookA1FormulaReference): void {
    out.push(row, column, ref.sourceSheetIndex, ref.firstRow, ref.firstColumn, ref.lastRow, ref.lastColumn);
}

// Reasons for the same cell arrive together, e.g. a volatile OFFSET
// supplying an unresolved SUMIF argument.
function mark_on_edit(out: number[], row: number, column: number): void {
    if (out.at(-2) !== row || out.at(-1) !== column) out.push(row, column);
}

/** One collection path for both readers and the unplanned worksheet writer.
 * Only the original A1 records count towards open and Save admission. */
export function collect_formula_dependencies(
    budget: WorkbookBudget, formula: string, row: number, column: number,
    sheet_index: number, sheet_names: readonly string[],
    ordinary: number[], three_d: number[], cache: FormulaCacheDependencies,
    names?: import('./xlsx-defined-names').DefinedNameCollector, sharedMaster?: string,
    tables?: import('./xlsx-table-dependencies').TableDependencies,
): void {
    const scan: { needsRangeTokens?: boolean; resizeCalls?: number[]; boundCalls?: Set<number> } = {};
    if (tables && (!names || (sharedMaster ?? formula).includes('['))) {
        tables.collect(cache, sheet_index, row, column, formula, !!names, sharedMaster);
    }
    if (names?.collect(formula, sheet_index, row, column, scan, sharedMaster,
        tables && (key => tables.unresolved(cache, sheet_index, row, column, key, names.unresolvedReaders)))) {
        names.unresolvedReaders?.push({ sheetIndex: sheet_index, row, column });
        mark_on_edit(cache.onEdit, row, column);
    }
    const direct = workbook_a1_formula_references(formula, sheet_index, sheet_names,
        formula.includes(':') ? scan : undefined);
    for (const ref of direct) {
        assert_safe_formula_references(budget, 1);
        if (ref.firstRow !== ref.lastRow || ref.firstColumn !== ref.lastColumn) assert_safe_formula_ranges(budget, 1);
        append(ordinary, row, column, ref);
    }
    // Without a workbook a qualified reference might name the sheet itself.
    const unknown_sheet = !sheet_names[sheet_index] && formula.includes('!')
        && a1_formula_references(formula).some(ref => ref.sheetName !== undefined);
    if (unknown_sheet || recalculates_on_edit(formula, scan)) mark_on_edit(cache.onEdit, row, column);
    if (!scan.needsRangeTokens && !scan.resizeCalls) return;

    const lex = formula_reference_tokens(formula, { cacheOnly: true });
    const resized = scan.resizeCalls
        ? resized_formula_references(formula, scan.resizeCalls, lex.references, sheet_index, sheet_names)
        : undefined;
    // The ordinary list also supplies the open and Save counts. Leave it
    // intact, but don't index a written area read only through a narrower
    // third argument. Omit those occurrences before A1 deduplication, so
    // SUM(B1:C3) in the same formula still contributes its full rectangle.
    const independent = resized?.oversized.size
        ? workbook_a1_formula_references(formula, sheet_index, sheet_names, { skip: resized.oversized })
        : direct;
    const seen = new Set(independent.map(workbook_reference_key));
    if (independent !== direct) {
        const start = ordinary.length - direct.length * STRIDE;
        for (let i = 0; i < direct.length; i++) {
            if (!seen.has(workbook_reference_key(direct[i]))) (cache.superseded ??= []).push(start + i * STRIDE);
        }
    }
    const spans = three_d_formula_issues(formula, lex);
    if (spans.length) {
        if (budget.collected_3d_references >= MAX_WORKBOOK_FORMULA_REFERENCES) {
            mark_on_edit(cache.onEdit, row, column);
            return;
        }
        collect_3d_formula_dependencies(budget, resolve_3d_references(formula, sheet_names, spans, seen),
            row, column, three_d, cache.onEdit);
    }
    // A function, name or parenthesis can supply either end. Knowing the
    // points inside the operands does not cover the area between them.
    if (lex.issues.some(issue => issue.kind === 'rangeOperand'
        || (issue.kind === 'mixedSheets' && (issue.worksheets.length !== 3
            || find_sheet_index(sheet_names, issue.worksheets[1]!) < 0)))) {
        mark_on_edit(cache.onEdit, row, column);
        return;
    }
    const extra: WorkbookA1FormulaReference[] = [];
    for (const token of lex.references) {
        if (token.corners.length !== 2 || resized?.oversized.has(token.start)) continue;
        const sheet = token.sheetName === undefined ? sheet_index : find_sheet_index(sheet_names, token.sheetName);
        if (sheet < 0) {
            mark_on_edit(cache.onEdit, row, column);
            return;
        }
        extra.push(workbook_range_reference(token, sheet));
    }
    if (scan.resizeCalls) {
        if (!resized) {
            mark_on_edit(cache.onEdit, row, column);
            return;
        }
        for (const ref of resized.ranges) extra.push(ref);
    }
    for (const ref of extra) {
        const key = workbook_reference_key(ref);
        if (seen.has(key)) continue;
        seen.add(key);
        if (budget.collected_supplemental_ranges >= MAX_WORKBOOK_FORMULA_RANGES) {
            mark_on_edit(cache.onEdit, row, column);
            return;
        }
        budget.collected_supplemental_ranges++;
        append(cache.ranges ??= [], row, column, ref);
    }
}

function collect_3d_formula_dependencies(
    budget: WorkbookBudget, references: readonly WorkbookA1FormulaReference[],
    row: number, column: number, out: number[], on_edit: number[],
): void {
    const ranges = references.filter((reference) =>
        reference.firstRow !== reference.lastRow
        || reference.firstColumn !== reference.lastColumn).length;
    // A formula past either cap could never be admitted. Skipped, it takes
    // no room from a later one that could.
    if (
        budget.collected_3d_references + references.length > MAX_WORKBOOK_FORMULA_REFERENCES
        || budget.collected_3d_ranges + ranges > MAX_WORKBOOK_FORMULA_RANGES
    ) {
        mark_on_edit(on_edit, row, column);
        return;
    }
    budget.collected_3d_references += references.length;
    budget.collected_3d_ranges += ranges;
    for (const reference of references) append(out, row, column, reference);
}

/**
 * Drop, in place, each formula's optional records that cannot fit beside
 * every ordinary A1 reference the workbook's budget charged, so the metadata
 * carries only what the formula graph could keep. Each formula is checked on
 * its own: which of several fit together depends on the Header Row, so the
 * graph decides that. Structured references are
 * left out of that count: the graph keeps them only under an active Header
 * Row, which can change after open. The graph checks again when it compiles;
 * this only spares a snapshot the records it could never keep.
 */
export function prune_optional_formula_dependencies(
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
                mark_on_edit(on_edit[sheet], records[offset], records[offset + 1]);
            }
            offset = end;
        }
        records.length = kept;
    }
}
