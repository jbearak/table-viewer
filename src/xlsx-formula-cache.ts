import { EXCEL_FUNCTIONS } from './excel-functions';
import { bounds } from './xlsx-rule-index';
import { a1_formula_reference_at, opaque_span_end_at, structured_formula_reference_at, type A1FormulaReference } from './xlsx-formula';

const RECALCULATE_ON_EDIT = new Set([
    'INDIRECT', 'OFFSET', 'TODAY', 'NOW', 'RAND', 'RANDBETWEEN', 'RANDARRAY',
    'CELL', 'INFO', 'RTD', 'WEBSERVICE', 'STOCKHISTORY',
]);

/** A volatile call or a function whose inputs we can't know (including add-ins). */
export function recalculates_on_edit(formula: string, scan?: { resizeCalls?: number[]; boundCalls?: ReadonlySet<number> }): boolean {
    if (!formula.includes('(')) return false;
    const identifier = /[a-zA-Z0-9_.\\?\u0080-\uFFFF]+/y;
    let site = 0;
    for (let index = 0; index < formula.length;) {
        const end = opaque_span_end_at(formula, index);
        if (end !== undefined) {
            index = end;
            continue;
        }
        identifier.lastIndex = index;
        const word = identifier.exec(formula);
        if (!word) {
            if (formula[index] === '(') site++;
            index++;
            continue;
        }
        const start = index;
        index = identifier.lastIndex;
        while (/\s/.test(formula[index] ?? '')) index++;
        if (formula[index] !== '(') continue;
        const name = word[0].toUpperCase().replace(/^(?:_XLFN\.|_XLWS\.)+/, '');
        // Use this particular opening parenthesis. A foreign call can
        // share a spelling with a resolved local call in the same formula.
        if (scan?.boundCalls?.has(site)) continue;
        if (formula[start - 1] === '!' || formula[start - 1] === ']'
            || RECALCULATE_ON_EDIT.has(name) || !EXCEL_FUNCTIONS.has(name)) return true;
        // Only these two functions size their third argument to the first.
        if (scan && (name === 'SUMIF' || name === 'AVERAGEIF')) (scan.resizeCalls ??= []).push(index);
    }
    return false;
}

/** Additional facts for cache invalidation only. Neither consumes ordinary A1 admission budget. */
export interface FormulaCacheDependencies {
    /** Set on the first sheet only after all cross-sheet bindings finish. */
    groupsCovered?: true;
    /** Attached once, to the first worksheet of a workbook with defined names. */
    names?: import('./xlsx-defined-names').DefinedNameGraph;
    /** Row/column pairs, including owners of 3D records that couldn't fit. */
    readonly onEdit: number[];
    /** Packed offsets charged for admission but superseded by narrower conditional reads. */
    superseded?: number[];
    /** Supplemental range records, admitted after ordinary, Header Row and 3D reads. */
    ranges?: number[];
    /** An array or what-if group with no unambiguous output rectangle. */
    unknownOutput?: boolean;
    /** Possible spill origins, including a one-cell result or a blocked spill. */
    dynamic?: A1FormulaReference[];
    /** Real Excel tables and formula owners that must bypass Header Row binding. */
    tables?: A1FormulaReference[];
    tablesUnknown?: boolean;
    tableOwners?: Record<number, true>;
    /** Inputs of tables and what-if groups. Same packing as ranges. */
    groupInputs?: number[];
    /** Array and what-if outputs, including the top-left anchor. */
    readonly outputs: A1FormulaReference[];
    /** Accumulated during collection so unrelated reads need no index. */
    outputBounds?: A1FormulaReference;
}

export function collect_formula_output(
    cache: FormulaCacheDependencies, type: string | null, ref: string | null, row: number, column: number,
): void {
    if (type !== 'array' && type !== 'dataTable') return;
    const token = ref ? a1_formula_reference_at(ref, 0) : undefined;
    if (ref && token?.length === ref.length && token.reference.firstRow === row
        && token.reference.firstColumn === column && token.reference.sheetName === undefined) {
        // Legacy one-cell arrays calculate like any other formula. A
        // one-cell what-if table still has an opaque, textless anchor.
        if (type === 'array' && token.reference.lastRow === row && token.reference.lastColumn === column) return;
        cache.outputs.push(token.reference);
        cache.outputBounds = cache.outputBounds ? bounds([cache.outputBounds, token.reference]) : token.reference;
    } else {
        cache.unknownOutput = true;
    }
}

/** Newly typed and uncached formulas need a shape guess. Arithmetic on scalar
 * operands and reductions with scalar results cannot spill. Anything
 * else (including names, UDFs and XLOOKUP) may return a rectangle. */
export function spill_formula(text: string): boolean {
    const scalar = /(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|(?:TRUE|FALSE)\b|#REF!/iy;
    const elementwise = /(?:IFERROR|IF|ROUND|ABS|ISERROR)\s*\(/iy;
    const calls: boolean[] = [];
    const reduction = /(?:SUM|AVERAGE|MIN|MAX|COUNT|COUNTA|PRODUCT)\s*\(/iy;
    for (let i = text.startsWith('=') ? 1 : 0; i < text.length;) {
        if (/[\s+*/%&^=<>-]/.test(text[i])) { i++; continue; }
        if (text[i] === '(') { calls.push(false); i++; continue; }
        if (text[i] === ')') { calls.pop(); i++; continue; }
        if (text[i] === ',' && calls.at(-1)) { i++; continue; }
        elementwise.lastIndex = i;
        if (elementwise.test(text)) {
            // Scalar only when every argument is scalar. A comma in
            // nested parentheses may denote a union instead.
            calls.push(true);
            i = elementwise.lastIndex;
            continue;
        }
        if (text[i] === '"') { i = opaque_span_end_at(text, i)!; continue; }
        scalar.lastIndex = i;
        if (scalar.test(text)) { i = scalar.lastIndex; continue; }
        reduction.lastIndex = i;
        if (reduction.test(text)) {
            i = reduction.lastIndex;
            let depth = 1;
            while (i < text.length && depth) {
                const end = opaque_span_end_at(text, i);
                if (end !== undefined) { i = end; continue; }
                if (text[i] === '(') depth++;
                if (text[i++] === ')') depth--;
            }
            if (depth) return true;
            continue;
        }
        const token = a1_formula_reference_at(text, i);
        if (!token) {
            const column = structured_formula_reference_at(text, i);
            if (!column?.reference.intersection) return true;
            i += column.length;
            continue;
        }
        if (token.reference.firstColumn !== token.reference.lastColumn
            || token.reference.firstRow !== token.reference.lastRow) return true;
        i += token.length;
    }
    return false;
}

export function spill_origin(row: number, column: number): A1FormulaReference {
    return { firstRow: row, firstColumn: column, lastRow: row, lastColumn: column };
}

export function table_owner(cache: FormulaCacheDependencies | undefined, row: number, column: number): boolean {
    return cache?.tableOwners?.[row * 16384 + column] === true;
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
    cache: Pick<FormulaCacheDependencies, 'outputs' | 'outputBounds'>, box: A1FormulaReference, consume: (units: number) => void,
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
