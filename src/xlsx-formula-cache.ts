import { EXCEL_FUNCTIONS } from './excel-functions';
import { a1_formula_reference_at, opaque_span_end_at, type A1FormulaReference } from './xlsx-formula';

const RECALCULATE_ON_EDIT = new Set([
    'INDIRECT', 'OFFSET', 'TODAY', 'NOW', 'RAND', 'RANDBETWEEN', 'RANDARRAY',
    'CELL', 'INFO', 'RTD', 'WEBSERVICE', 'STOCKHISTORY',
]);

/** A volatile call or a function whose inputs we can't know (including add-ins). */
export function recalculates_on_edit(formula: string): boolean {
    if (!formula.includes('(')) return false;
    const identifier = /[\p{L}\p{N}\p{M}_.\\?]+/uy;
    for (let index = 0; index < formula.length;) {
        const end = opaque_span_end_at(formula, index);
        if (end !== undefined) {
            index = end;
            continue;
        }
        identifier.lastIndex = index;
        const word = identifier.exec(formula);
        if (!word) {
            index++;
            continue;
        }
        const start = index;
        index = identifier.lastIndex;
        while (/\s/.test(formula[index] ?? '')) index++;
        if (formula[index] !== '(') continue;
        const name = word[0].toUpperCase().replace(/^(?:_XLFN\.|_XLWS\.)+/, '');
        if (formula[start - 1] === '!' || formula[start - 1] === ']'
            || RECALCULATE_ON_EDIT.has(name) || !EXCEL_FUNCTIONS.has(name)) return true;
    }
    return false;
}

/** Additional facts for cache invalidation only. Neither consumes ordinary A1 admission budget. */
export interface FormulaCacheDependencies {
    /** Row/column pairs, including owners of 3D records that couldn't fit. */
    readonly onEdit: number[];
    /** Array and what-if outputs, including the top-left anchor. */
    readonly outputs: A1FormulaReference[];
}

export function collect_formula_output(
    cache: FormulaCacheDependencies, type: string | null, ref: string | null, row: number, column: number,
): void {
    if ((type !== 'array' && type !== 'dataTable') || !ref) return;
    const token = a1_formula_reference_at(ref, 0);
    if (token?.length === ref.length && token.reference.firstRow === row
        && token.reference.firstColumn === column && token.reference.sheetName === undefined) {
        // Legacy one-cell arrays calculate like any other formula. A
        // one-cell what-if table still has an opaque, textless anchor.
        if (type === 'array' && token.reference.lastRow === row && token.reference.lastColumn === column) return;
        cache.outputs.push(token.reference);
    }
}
