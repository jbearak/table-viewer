import { EXCEL_FUNCTIONS } from './excel-functions';
import { bounds } from './xlsx-rule-index';
import { a1_formula_reference_at, opaque_span_end_at, type A1FormulaReference } from './xlsx-formula';

const RECALCULATE_ON_EDIT = new Set([
    'INDIRECT', 'OFFSET', 'TODAY', 'NOW', 'RAND', 'RANDBETWEEN', 'RANDARRAY',
    'CELL', 'INFO', 'RTD', 'WEBSERVICE', 'STOCKHISTORY',
]);

/** A volatile call or a function whose inputs we can't know (including add-ins). */
export function recalculates_on_edit(formula: string, scan?: { resizeCalls?: number[]; boundCalls?: ReadonlySet<string> }): boolean {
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
        // A qualified named call must not hide a built-in of the same
        // spelling elsewhere in the expression, e.g. NOW()+Data!NOW(3).
        if (scan?.boundCalls?.has(word[0].toUpperCase())
            && (formula[start - 1] === '!' || !EXCEL_FUNCTIONS.has(name))) continue;
        if (formula[start - 1] === '!' || formula[start - 1] === ']'
            || RECALCULATE_ON_EDIT.has(name) || !EXCEL_FUNCTIONS.has(name)) return true;
        // Only these two functions size their third argument to the first.
        if (scan && (name === 'SUMIF' || name === 'AVERAGEIF')) (scan.resizeCalls ??= []).push(index);
    }
    return false;
}

/** Additional facts for cache invalidation only. Neither consumes ordinary A1 admission budget. */
export interface FormulaCacheDependencies {
    /** Attached once, to the first worksheet of a workbook with defined names. */
    names?: import('./xlsx-defined-names').DefinedNameGraph;
    /** Row/column pairs, including owners of 3D records that couldn't fit. */
    readonly onEdit: number[];
    /** Packed offsets charged for admission but superseded by narrower conditional reads. */
    superseded?: number[];
    /** Supplemental range records, admitted after ordinary, Header Row and 3D reads. */
    ranges?: number[];
    /** Array and what-if outputs, including the top-left anchor. */
    readonly outputs: A1FormulaReference[];
    /** Accumulated during collection so unrelated reads need no index. */
    outputBounds?: A1FormulaReference;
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
        cache.outputBounds = cache.outputBounds ? bounds([cache.outputBounds, token.reference]) : token.reference;
    }
}

// The output list belongs to an immutable snapshot. Header projections
// share its index, and releasing the snapshot releases the index.
const output_indexes = new WeakMap<readonly A1FormulaReference[], A1FormulaReference[]>();

function overlaps(a: A1FormulaReference, b: A1FormulaReference): boolean {
    return a.firstRow <= b.lastRow && b.firstRow <= a.lastRow
        && a.firstColumn <= b.lastColumn && b.firstColumn <= a.lastColumn;
}

/** Check for grouped outputs without ever expanding their cells. */
export function reads_grouped_output(
    cache: FormulaCacheDependencies, box: A1FormulaReference, consume: (units: number) => void,
): boolean {
    const { outputs, outputBounds } = cache;
    const n = outputs.length;
    if (!n || (outputBounds && !overlaps(box, outputBounds))) return false;
    let tree = output_indexes.get(outputs);
    if (!tree) {
        // Leaves [n, 2n) follow worksheet order. Each parent bounds its
        // two children. Charge all nodes before allocating or reading them.
        consume(2 * n - 1);
        tree = new Array<A1FormulaReference>(2 * n);
        for (let i = 0; i < n; i++) tree[n + i] = outputs[i];
        for (let i = n - 1; i > 0; i--) tree[i] = bounds([tree[i * 2], tree[i * 2 + 1]]);
        output_indexes.set(outputs, tree);
    }
    const visit = (node: number): boolean => {
        consume(1);
        if (!overlaps(tree[node], box)) return false;
        return node >= n || visit(node * 2) || visit(node * 2 + 1);
    };
    return visit(1);
}
