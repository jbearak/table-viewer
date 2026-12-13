import { OutputReaders, output_walk_budget } from './formula-output-readers';
import { spill_formula, spill_origin, table_owner } from './xlsx-formula-cache';
import type { A1FormulaReference } from './xlsx-formula';
import type {
    PackedFormulaDependencies,
    PackedStructuredFormulaReferences,
} from './data-source/interface';
import {
    MAX_WORKBOOK_FORMULAS,
    MAX_WORKBOOK_FORMULA_REFERENCES,
    MAX_WORKBOOK_FORMULA_RANGES,
    assert_safe_xlsx_formula_text,
} from './spreadsheet-safety';
import { parse_cell_key } from './cell-key';
import { header_name_key } from './sheet-name-key';
import { HEADER_PREVIEW_CHARACTERS } from './types';
import {
    is_xlsx_formula_text,
    structured_formula_references,
    workbook_a1_formula_references,
} from './xlsx-formula';

const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;
const DEPENDENCY_STRIDE = 7;
/** Numbers per formula dependency in `PackedFormulaDependencies`. */
export const FORMULA_DEPENDENCY_STRIDE = DEPENDENCY_STRIDE;
const RANGE_STRIDE = 5;
const EXACT_STRIDE = 3;
const COLUMN_TREE_LEAVES = MAX_COLUMN;
const RANGE_INDEX_BLOCK_SIZE = 32;
export const STRUCTURED_REFERENCE_STRIDE = 5;

export interface WorkbookCellAddress {
    readonly sheetIndex: number;
    readonly row: number;
    readonly column: number;
}

export interface FormulaSheetImpact {
    readonly size: number;
    has(row: number, column: number): boolean;
    keys(): IterableIterator<string>;
    cells(): IterableIterator<{ readonly row: number; readonly column: number }>;
}

export interface WorkbookFormulaImpact {
    /** Reached grouped outputs with no safe numeric replacements. */
    readonly clearOnly?: boolean;
    readonly size: number;
    forSheet(sheetIndex: number): FormulaSheetImpact;
}

interface InvalidationOptions {
    /** Layout or append changes need not have a point root. */
    readonly contentChanged?: boolean;
    readonly removedRows?: readonly { sheetIndex: number; row: number }[];
    readonly links?: readonly WorkbookCellAddress[];
    /** A reachability query, not an edit (e.g. the #REF! review). */
    readonly dependenciesOnly?: boolean;
    /** A cut that rewrote names will expand affected output groups in its fills pass. */
    readonly followsGroupOutputs?: boolean;
    readonly outputBudget?: { remaining: number };
    /** Legacy write plans need the readers reached specifically through name edges. */
    readonly nameReaders?: WorkbookCellAddress[];
}

export interface WorkbookFormulaGraph {
    invalidatedBy(changed: Iterable<WorkbookCellAddress>, options?: InvalidationOptions): WorkbookFormulaImpact;
    /**
     * `invalidatedBy`, yielding every few thousand cells, for a caller that
     * runs in slices (the host's Save warnings review).
     */
    invalidatedBySteps(changed: Iterable<WorkbookCellAddress>, options?: InvalidationOptions): Generator<void, WorkbookFormulaImpact, void>;
}

/** Cells visited between the yields of `invalidatedBySteps`. */
const CELLS_PER_INVALIDATION_STEP = 2_048;

export interface WorkbookFormulaEdit extends WorkbookCellAddress {
    readonly value: string;
    /** Exact classification chosen by the eventual XLSX writer. */
    readonly writesFormula: boolean;
}

export interface WorkbookFormulaPlan {
    readonly includesGroups?: boolean;
    readonly includesDefinedNames?: boolean;
    readonly sheetCount: number;
    readonly impact: WorkbookFormulaImpact;
    readonly targets: readonly WorkbookCellAddress[];
    /** The edited workbook would exceed the calculation/rendering admission cap. */
    readonly formulaLimitExceeded: boolean;
}

export interface WorkbookFormulaPlanningOptions {
    readonly links?: readonly WorkbookCellAddress[];
    readonly graph?: WorkbookFormulaGraph;
    readonly impact?: WorkbookFormulaImpact;
    readonly includePending?: boolean;
}

export interface WorkbookFormulaEditBatch {
    readonly sheetIndex: number;
    readonly values: Readonly<Record<string, string>>;
    /** Exact writer classification without copying the save payload. */
    readonly isFormulaValue?: (key: string, value: string) => boolean;
}

/**
 * Validate the final formula/reference budgets without copying a large save payload.
 * Source formulas overwritten by an edit are removed before the replacement text is
 * counted, so replacing formulas does not consume the limits twice.
 */
export function assert_safe_workbook_formula_edits(
    sheets: readonly {
        readonly name: string;
        readonly formulaDependencies?: PackedFormulaDependencies;
        readonly structuredFormulaReferences?: PackedStructuredFormulaReferences;
        readonly formulaCells?: readonly number[];
    }[],
    batches: readonly WorkbookFormulaEditBatch[],
): void {
    const values_by_sheet = new Map<number, WorkbookFormulaEditBatch['values']>();
    for (const batch of batches) values_by_sheet.set(batch.sheetIndex, batch.values);

    const edited_source_formulas = sheets.map(() => new Set<number>());
    let source_formula_count = 0;
    sheets.forEach((sheet, sheetIndex) => {
        const packed = sheet.formulaCells ?? [];
        source_formula_count += validate_formula_cells(packed);
        const values = values_by_sheet.get(sheetIndex);
        if (!values) return;
        for (let offset = 0; offset + 1 < packed.length; offset += 2) {
            const row = packed[offset];
            const column = packed[offset + 1];
            if (Object.hasOwn(values, `${row}:${column}`)) {
                edited_source_formulas[sheetIndex].add(cell_number(row, column));
            }
        }
    });

    let edited_formula_count = 0;
    for (const batch of batches) {
        if (batch.sheetIndex < 0 || batch.sheetIndex >= sheets.length) continue;
        for (const key in batch.values) {
            if (!Object.hasOwn(batch.values, key)) continue;
            const value = batch.values[key];
            const cell = parse_cell_key(key);
            if (
                !cell
                || !valid_coordinate(cell.sourceRow, cell.sourceColumn)
                || !(batch.isFormulaValue?.(key, value) ?? is_xlsx_formula_text(value))
            ) continue;
            assert_safe_xlsx_formula_text(value);
            edited_formula_count += 1;
        }
    }
    const final_formula_count = source_formula_count
        - edited_source_formulas.reduce((count, edited) => count + edited.size, 0)
        + edited_formula_count;
    if (final_formula_count > MAX_WORKBOOK_FORMULAS) {
        throw new Error('Workbook would contain too many formulas to save safely.');
    }
    const overwritten_formula_count = edited_source_formulas.reduce(
        (count, edited) => count + edited.size,
        0,
    );
    if (overwritten_formula_count === 0 && edited_formula_count === 0) return;

    let final_reference_count = 0;
    let final_range_count = 0;
    sheets.forEach((sheet, sheetIndex) => {
        const dependencies = sheet.formulaDependencies ?? [];
        const edited = edited_source_formulas[sheetIndex];
        for (let offset = 0; offset + DEPENDENCY_STRIDE <= dependencies.length;
            offset += DEPENDENCY_STRIDE) {
            if (edited.has(cell_number(dependencies[offset], dependencies[offset + 1]))) {
                continue;
            }
            final_reference_count += 1;
            if (
                dependencies[offset + 3] !== dependencies[offset + 5]
                || dependencies[offset + 4] !== dependencies[offset + 6]
            ) final_range_count += 1;
        }
        const structured = sheet.structuredFormulaReferences?.references ?? [];
        if (structured.length % STRUCTURED_REFERENCE_STRIDE !== 0) {
            throw new Error('Malformed packed structured formula references');
        }
        for (let offset = 0; offset < structured.length;
            offset += STRUCTURED_REFERENCE_STRIDE) {
            if (edited.has(cell_number(structured[offset], structured[offset + 1]))) continue;
            final_reference_count += 1;
            if (structured[offset + 3] === 0) final_range_count += 1;
        }
    });
    const assert_reference_budgets = (): void => {
        if (final_reference_count > MAX_WORKBOOK_FORMULA_REFERENCES) {
            throw new Error(
                'Workbook has too many formula references to open safely '
                + `(max ${MAX_WORKBOOK_FORMULA_REFERENCES.toLocaleString()})`,
            );
        }
        if (final_range_count > MAX_WORKBOOK_FORMULA_RANGES) {
            throw new Error(
                'Workbook has too many formula ranges to index safely '
                + `(max ${MAX_WORKBOOK_FORMULA_RANGES.toLocaleString()})`,
            );
        }
    };
    assert_reference_budgets();
    const sheet_names = sheets.map((sheet) => sheet.name);
    for (const batch of batches) {
        if (batch.sheetIndex < 0 || batch.sheetIndex >= sheets.length) continue;
        for (const key in batch.values) {
            if (!Object.hasOwn(batch.values, key)) continue;
            const value = batch.values[key];
            const cell = parse_cell_key(key);
            if (
                !cell
                || !valid_coordinate(cell.sourceRow, cell.sourceColumn)
                || !(batch.isFormulaValue?.(key, value) ?? is_xlsx_formula_text(value))
            ) continue;
            const references = workbook_a1_formula_references(
                value,
                batch.sheetIndex,
                sheet_names,
            );
            final_reference_count += references.length;
            for (const reference of references) {
                if (
                    reference.firstRow !== reference.lastRow
                    || reference.firstColumn !== reference.lastColumn
                ) final_range_count += 1;
            }
            const structured = structured_formula_references(value);
            final_reference_count += structured.length;
            final_range_count += structured.filter((reference) => !reference.intersection).length;
            assert_reference_budgets();
        }
    }
}

/** Mark every source formula stale when an edit set is too large to traverse live. */
export function all_workbook_formula_cells_impact(
    sheets: readonly { readonly formulaCells?: readonly number[] }[],
): WorkbookFormulaImpact {
    const affected_by_sheet = sheets.map((sheet) => {
        const affected = new Set<number>();
        const packed = sheet.formulaCells ?? [];
        for (let offset = 0; offset + 1 < packed.length; offset += 2) {
            const row = packed[offset];
            const column = packed[offset + 1];
            if (valid_coordinate(row, column)) affected.add(cell_number(row, column));
        }
        return affected;
    });
    const projections = new Map<number, FormulaSheetImpact>();
    const empty: FormulaSheetImpact = {
        size: 0,
        has: () => false,
        *keys() {},
        *cells() {},
    };
    return {
        size: affected_by_sheet.reduce((size, affected) => size + affected.size, 0),
        forSheet(sheetIndex) {
            const existing = projections.get(sheetIndex);
            if (existing) return existing;
            const affected = affected_by_sheet[sheetIndex];
            if (!affected || affected.size === 0) return empty;
            const projection: FormulaSheetImpact = {
                size: affected.size,
                has: (row, column) => affected.has(cell_number(row, column)),
                *keys() {
                    for (const number of affected) {
                        yield `${Math.floor(number / MAX_COLUMN)}:${number % MAX_COLUMN}`;
                    }
                },
                *cells() {
                    for (const number of affected) {
                        yield {
                            row: Math.floor(number / MAX_COLUMN),
                            column: number % MAX_COLUMN,
                        };
                    }
                },
            };
            projections.set(sheetIndex, projection);
            return projection;
        },
    };
}

/** `base` with `cells` added: each listed formula cell counts as affected too. */
export function workbook_impact_with_cells(
    base: WorkbookFormulaImpact,
    cells: Iterable<WorkbookCellAddress>,
): WorkbookFormulaImpact {
    const added = new Map<number, Set<number>>();
    for (const cell of cells) {
        if (!valid_coordinate(cell.row, cell.column)) continue;
        let sheet = added.get(cell.sheetIndex);
        if (sheet === undefined) added.set(cell.sheetIndex, sheet = new Set());
        sheet.add(cell_number(cell.row, cell.column));
    }
    return impact_with_added_cells(base, added);
}

function impact_with_added_cells(
    base: WorkbookFormulaImpact,
    added_by_sheet: ReadonlyMap<number, ReadonlySet<number>>,
): WorkbookFormulaImpact {
    let added_size = 0;
    for (const [sheetIndex, added] of added_by_sheet) {
        const existing = base.forSheet(sheetIndex);
        for (const number of added) {
            if (!existing.has(
                Math.floor(number / MAX_COLUMN),
                number % MAX_COLUMN,
            )) added_size += 1;
        }
    }
    if (added_size === 0) return base;
    const projections = new Map<number, FormulaSheetImpact>();
    return {
        ...(base.clearOnly ? { clearOnly: true } : {}),
        size: base.size + added_size,
        forSheet(sheetIndex) {
            const projected = projections.get(sheetIndex);
            if (projected) return projected;
            const existing = base.forSheet(sheetIndex);
            const added = added_by_sheet.get(sheetIndex);
            if (!added || added.size === 0) return existing;
            let sheet_added_size = 0;
            for (const number of added) {
                if (!existing.has(
                    Math.floor(number / MAX_COLUMN),
                    number % MAX_COLUMN,
                )) sheet_added_size += 1;
            }
            const created: FormulaSheetImpact = {
                size: existing.size + sheet_added_size,
                has: (row, column) => existing.has(row, column)
                    || added.has(cell_number(row, column)),
                *keys() {
                    yield* existing.keys();
                    for (const number of added) {
                        const row = Math.floor(number / MAX_COLUMN);
                        const column = number % MAX_COLUMN;
                        if (!existing.has(row, column)) yield `${row}:${column}`;
                    }
                },
                *cells() {
                    yield* existing.cells();
                    for (const number of added) {
                        const row = Math.floor(number / MAX_COLUMN);
                        const column = number % MAX_COLUMN;
                        if (!existing.has(row, column)) yield { row, column };
                    }
                },
            };
            projections.set(sheetIndex, created);
            return created;
        },
    };
}

/** Project packed pending formula pairs without leaking their storage layout. */
export function pending_workbook_formula_targets(
    sheets: readonly { readonly pendingFormulaCells?: readonly number[] }[],
): readonly WorkbookCellAddress[] {
    const targets: WorkbookCellAddress[] = [];
    sheets.forEach((sheet, sheetIndex) => {
        const pending = sheet.pendingFormulaCells ?? [];
        for (let offset = 0; offset + 1 < pending.length; offset += 2) {
            const row = pending[offset];
            const column = pending[offset + 1];
            if (valid_coordinate(row, column)) targets.push({ sheetIndex, row, column });
        }
    });
    return targets;
}

interface CompiledSourceSheet {
    readonly exact: Uint32Array;
    readonly ranges: Uint32Array;
    readonly rangeIndex: CompiledRangeIndex;
}

export class IndexedRowIntervals {
    private readonly ids: Uint32Array;
    private readonly block_tree_base: number;
    private readonly block_max: Int32Array;

    constructor(range_ids: number[], private readonly ranges: Uint32Array) {
        range_ids.sort((left, right) => {
            const left_offset = left * RANGE_STRIDE;
            const right_offset = right * RANGE_STRIDE;
            return (ranges[left_offset] - ranges[right_offset])
                || (ranges[left_offset + 2] - ranges[right_offset + 2])
                || (left - right);
        });
        this.ids = Uint32Array.from(range_ids);
        const block_count = Math.ceil(this.ids.length / RANGE_INDEX_BLOCK_SIZE);
        let tree_base = 1;
        while (tree_base < block_count) tree_base *= 2;
        this.block_tree_base = tree_base;
        this.block_max = new Int32Array(tree_base * 2).fill(-1);
        for (let block = 0; block < block_count; block += 1) {
            this.block_max[tree_base + block] = this.max_for_block(block, undefined);
        }
        for (let node = tree_base - 1; node > 0; node -= 1) {
            this.block_max[node] = Math.max(
                this.block_max[node * 2],
                this.block_max[node * 2 + 1],
            );
        }
    }

    createState(): Int32Array {
        return this.block_max.slice();
    }

    visit(
        row: number,
        consumed: Uint8Array,
        block_max: Int32Array,
        accept: (range_id: number) => void,
    ): void {
        const limit = this.first_starting_after(row);
        if (limit > 0) this.visit_prefix(1, 0, this.block_tree_base, limit, row, consumed, block_max, accept);
    }

    // Visit the eligible prefix once. Repair each touched ancestor once on
    // the way back, even when every block contains a matching interval.
    private visit_prefix(
        node: number, first: number, last: number, limit: number, row: number,
        consumed: Uint8Array, block_max: Int32Array, accept: (range_id: number) => void,
    ): void {
        const start = first * RANGE_INDEX_BLOCK_SIZE;
        if (start >= limit || block_max[node] < row) return;
        if (last - first === 1) {
            const end = Math.min(limit, start + RANGE_INDEX_BLOCK_SIZE);
            for (let position = start; position < end; position += 1) {
                const id = this.ids[position];
                if (consumed[id] || this.ranges[id * RANGE_STRIDE + 2] < row) continue;
                consumed[id] = 1;
                accept(id);
            }
            block_max[node] = this.max_for_block(first, consumed);
            return;
        }
        const middle = (first + last) >>> 1;
        this.visit_prefix(node * 2, first, middle, limit, row, consumed, block_max, accept);
        this.visit_prefix(node * 2 + 1, middle, last, limit, row, consumed, block_max, accept);
        block_max[node] = Math.max(block_max[node * 2], block_max[node * 2 + 1]);
    }

    private first_starting_after(row: number): number {
        let low = 0;
        let high = this.ids.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (this.ranges[this.ids[middle] * RANGE_STRIDE] <= row) low = middle + 1;
            else high = middle;
        }
        return low;
    }

    private max_for_block(block: number, consumed: Uint8Array | undefined): number {
        const first = block * RANGE_INDEX_BLOCK_SIZE;
        const last = Math.min(first + RANGE_INDEX_BLOCK_SIZE, this.ids.length);
        let max = -1;
        for (let position = first; position < last; position += 1) {
            const range_id = this.ids[position];
            if (consumed?.[range_id]) continue;
            max = Math.max(max, this.ranges[range_id * RANGE_STRIDE + 2]);
        }
        return max;
    }

}

class CompiledRangeIndex {
    private readonly nodes: ReadonlyMap<number, IndexedRowIntervals>;

    constructor(private readonly ranges: Uint32Array) {
        const range_ids_by_node = new Map<number, number[]>();
        for (let range_id = 0; range_id < ranges.length / RANGE_STRIDE; range_id += 1) {
            const offset = range_id * RANGE_STRIDE;
            let first = COLUMN_TREE_LEAVES + ranges[offset + 1];
            let last = COLUMN_TREE_LEAVES + ranges[offset + 3];
            while (first <= last) {
                if ((first & 1) === 1) {
                    const ids = range_ids_by_node.get(first) ?? [];
                    ids.push(range_id);
                    range_ids_by_node.set(first, ids);
                    first += 1;
                }
                if ((last & 1) === 0) {
                    const ids = range_ids_by_node.get(last) ?? [];
                    ids.push(range_id);
                    range_ids_by_node.set(last, ids);
                    last -= 1;
                }
                first >>>= 1;
                last >>>= 1;
            }
        }
        this.nodes = new Map([...range_ids_by_node].map(([node, ids]) => [
            node,
            new IndexedRowIntervals(ids, ranges),
        ]));
    }

    createState(): ReadonlyMap<number, Int32Array> {
        return new Map([...this.nodes].map(([index, node]) => [
            index,
            node.createState(),
        ]));
    }

    visit(
        row: number,
        column: number,
        consumed: Uint8Array,
        state: ReadonlyMap<number, Int32Array>,
        accept: (range_id: number) => void,
    ): void {
        let node = COLUMN_TREE_LEAVES + column;
        while (node > 0) {
            const intervals = this.nodes.get(node);
            const block_max = state.get(node);
            if (intervals && block_max) intervals.visit(row, consumed, block_max, accept);
            node >>>= 1;
        }
    }
}

function valid_coordinate(row: number, column: number): boolean {
    return Number.isSafeInteger(row) && row >= 0 && row < MAX_ROW
        && Number.isSafeInteger(column) && column >= 0 && column < MAX_COLUMN;
}

function cell_number(row: number, column: number): number {
    return row * MAX_COLUMN + column;
}

function validate_formula_cells(packed: readonly number[]): number {
    if (packed.length % 2 !== 0) throw new Error('Malformed packed formula cells');
    let previous = -1;
    for (let offset = 0; offset < packed.length; offset += 2) {
        const row = packed[offset];
        const column = packed[offset + 1];
        if (!valid_coordinate(row, column)) throw new Error('Malformed packed formula cells');
        const number = cell_number(row, column);
        if (number <= previous) throw new Error('Malformed packed formula cells');
        previous = number;
    }
    return packed.length / 2;
}

export interface FormulaDependencySheet {
    readonly formulaCache?: import('./xlsx-formula-cache').FormulaCacheDependencies;
    readonly formulaDependencies?: PackedFormulaDependencies;
    /**
     * Records read through 3D references, in the same layout, one formula's
     * records together. The graph keeps each formula's records only while
     * they fit the caps after every ordinary record, so they never refuse a
     * workbook; Save's limit check leaves them out for the same reason.
     */
    readonly optionalFormulaDependencies?: PackedFormulaDependencies;
    readonly structuredFormulaReferences?: PackedStructuredFormulaReferences;
    readonly formulaCells?: readonly number[];
    readonly sourceRowCount?: number;
    readonly columnNames?: readonly string[];
    /** The webview's snapshot cut `columnNames` (see `header_names_shortened`). */
    readonly columnNamesShortened?: true;
    readonly excelFirstRowHeader?: { readonly active: boolean; readonly sourceRow?: number };
}

/**
 * Columns whose cut name could begin a longer referenced name. A cut name
 * keeps `HEADER_PREVIEW_CHARACTERS`; its last two are left out of the test so
 * a pair or a combining mark split by the cut cannot hide a match.
 */
const cut_name_keys = new WeakMap<readonly string[], readonly (readonly [number, string])[]>();

function cut_name_candidates(column_names: readonly string[], name_key: string): number[] {
    let keys = cut_name_keys.get(column_names);
    if (keys === undefined) {
        const built: (readonly [number, string])[] = [];
        column_names.forEach((name, column) => {
            if (name.length === HEADER_PREVIEW_CHARACTERS) {
                built.push([column, header_name_key(name.slice(0, HEADER_PREVIEW_CHARACTERS - 2))]);
            }
        });
        keys = built;
        cut_name_keys.set(column_names, keys);
    }
    const columns: number[] = [];
    for (const [column, key] of keys) if (name_key.startsWith(key)) columns.push(column);
    return columns;
}

/**
 * Columns of each Header Row sheet by name key, built on first use. Excel
 * matches a structured reference's column name case-insensitively, the same
 * way it matches sheet names.
 */
type HeaderColumnIndex = (ReadonlyMap<string, readonly number[]> | undefined)[];

function header_columns(
    index: HeaderColumnIndex,
    sheet_index: number,
    column_names: readonly string[],
): ReadonlyMap<string, readonly number[]> {
    let by_key = index[sheet_index];
    if (by_key === undefined) {
        const built = new Map<string, number[]>();
        column_names.forEach((name, column) => {
            const key = header_name_key(name);
            const columns = built.get(key);
            if (columns === undefined) built.set(key, [column]);
            else columns.push(column);
        });
        by_key = built;
        index[sheet_index] = by_key;
    }
    return by_key;
}

function resolved_structured_dependencies(
    sheets: readonly FormulaDependencySheet[],
    formula_sheet: number,
    header_index: HeaderColumnIndex,
): number[] {
    const packed = sheets[formula_sheet].structuredFormulaReferences;
    if (!packed) return [];
    if (packed.references.length % STRUCTURED_REFERENCE_STRIDE !== 0) {
        throw new Error('Malformed packed structured formula references');
    }
    const dependencies: number[] = [];
    const name_keys: (string | undefined)[] = [];
    for (let offset = 0; offset < packed.references.length;
        offset += STRUCTURED_REFERENCE_STRIDE) {
        const formula_row = packed.references[offset];
        const formula_column = packed.references[offset + 1];
        const source_sheet = packed.references[offset + 2];
        const intersection = packed.references[offset + 3];
        const name_index = packed.references[offset + 4];
        if (
            !valid_coordinate(formula_row, formula_column)
            || !Number.isSafeInteger(source_sheet)
            || source_sheet < 0
            || source_sheet >= sheets.length
            || (intersection !== 0 && intersection !== 1)
            || !Number.isSafeInteger(name_index)
            || name_index < 0
            || name_index >= packed.names.length
        ) throw new Error('Malformed packed structured formula reference');
        const source = sheets[source_sheet];
        if (!source.excelFirstRowHeader?.active || !source.columnNames) continue;
        const name_key = name_keys[name_index] ??= header_name_key(packed.names[name_index]);
        const exact = header_columns(header_index, source_sheet, source.columnNames)
            .get(name_key) ?? [];
        let first_column: number;
        let last_column: number;
        if (source.columnNamesShortened !== true) {
            if (exact.length !== 1) continue;
            first_column = last_column = exact[0];
        } else {
            // On a sheet whose names the snapshot cut, a name can match any
            // column whose cut name it equals or begins with: depend on the
            // span of them, one record, so no result goes stale.
            const candidates = [...exact, ...cut_name_candidates(source.columnNames, name_key)];
            if (candidates.length === 0) continue;
            first_column = Math.min(...candidates);
            last_column = Math.max(...candidates);
        }
        const header_row = source.excelFirstRowHeader.sourceRow ?? 0;
        const source_row_count = source.sourceRowCount ?? 0;
        const first_row = intersection === 1 ? formula_row : header_row + 1;
        const last_row = intersection === 1 ? formula_row : source_row_count - 1;
        if (
            first_row <= header_row
            || first_row < 0
            || last_row < first_row
            || last_row >= source_row_count
        ) continue;
        dependencies.push(
            formula_row,
            formula_column,
            source_sheet,
            first_row,
            first_column,
            last_row,
            last_column,
        );
    }
    return dependencies;
}

/** The source dependency graph of a workbook snapshot, compiled once per metadata. */
const formula_graphs = new WeakMap<object, WorkbookFormulaGraph | null>();

export function formula_graph_of(sheets: readonly FormulaDependencySheet[]): WorkbookFormulaGraph | undefined {
    let graph = formula_graphs.get(sheets);
    if (graph === undefined) {
        try {
            graph = compile_workbook_formula_graph(sheets);
        } catch {
            graph = null;
        }
        formula_graphs.set(sheets, graph);
    }
    return graph ?? undefined;
}

/** Compile the packed topology once for one immutable workbook snapshot. */
export function compile_workbook_formula_graph(
    sheets: readonly FormulaDependencySheet[],
): WorkbookFormulaGraph {
    const formula_sheets: number[] = [];
    const formula_rows: number[] = [];
    const formula_columns: number[] = [];
    const formula_ordinals = new Map<number, Map<number, number>>();
    const exact_by_sheet = sheets.map(() => [] as number[]);
    const ranges_by_sheet = sheets.map(() => [] as number[]);
    let range_count = 0;
    let reference_count = 0;
    let formula_cell_count = 0;
    const header_index: HeaderColumnIndex = [];
    const on_edit = new Set<number>();
    const unknown_group = sheets.some(s => s.formulaCache?.unknownOutput);
    const all_cells = sheets.map(({ formulaCells }) => ({ formulaCells }));
    const clear_all = () => ({ ...all_workbook_formula_cells_impact(all_cells), clearOnly: true });
    const outputs = sheets.map(() => new Map<number, A1FormulaReference>());
    const dynamic = sheets.map(() => new Map<number, A1FormulaReference>());

    const formula_ordinal = (sheet: number, row: number, column: number): number => {
        let by_cell = formula_ordinals.get(sheet);
        if (!by_cell) {
            by_cell = new Map();
            formula_ordinals.set(sheet, by_cell);
        }
        const number = cell_number(row, column);
        const existing = by_cell.get(number);
        if (existing !== undefined) return existing;
        const ordinal = formula_sheets.length;
        by_cell.set(number, ordinal);
        formula_sheets.push(sheet);
        formula_rows.push(row);
        formula_columns.push(column);
        return ordinal;
    };

    sheets.forEach((sheet, formula_sheet) => {
        formula_cell_count += validate_formula_cells(sheet.formulaCells ?? []);
        if (formula_cell_count > MAX_WORKBOOK_FORMULAS) {
            throw new Error(
                'Workbook has too many formulas to calculate safely '
                + `(max ${MAX_WORKBOOK_FORMULAS.toLocaleString()})`,
            );
        }
        const dependencies = [
            ...(sheet.formulaDependencies ?? []),
            ...resolved_structured_dependencies(sheets, formula_sheet, header_index),
        ];
        if (dependencies.length % DEPENDENCY_STRIDE !== 0) {
            throw new Error('Malformed packed formula dependencies');
        }
        reference_count += dependencies.length / DEPENDENCY_STRIDE;
        const superseded = sheet.formulaCache?.superseded;
        let next = 0;
        for (let offset = 0; offset < dependencies.length; offset += DEPENDENCY_STRIDE) {
            const replaced = superseded?.[next] === offset;
            if (replaced) next++;
            const table = offset >= (sheet.formulaDependencies?.length ?? 0)
                && dependencies[offset + 2] === formula_sheet
                && table_owner(sheet.formulaCache, dependencies[offset], dependencies[offset + 1]);
            add_dependency(formula_sheet, dependencies, offset, replaced || table);
        }
    });
    sheets.forEach((sheet, formula_sheet) => {
        const cache = sheet.formulaCache;
        if (cache) {
            for (let i = 0; i < cache.onEdit.length; i += 2) {
                on_edit.add(formula_ordinal(formula_sheet, cache.onEdit[i], cache.onEdit[i + 1]));
            }
            for (const output of cache.outputs) {
                outputs[formula_sheet].set(cell_number(output.firstRow, output.firstColumn), output);
            }
            for (const area of cache.dynamic ?? []) {
                dynamic[formula_sheet].set(cell_number(area.firstRow, area.firstColumn), area);
            }
        }
        if (sheet.optionalFormulaDependencies) admit_optional(formula_sheet, sheet.optionalFormulaDependencies);
    });
    // Supplemental rectangles follow every sheet's 3D records. They can
    // never take a slot from an ordinary or active Header Row reference.
    sheets.forEach((sheet, formula_sheet) => {
        if (sheet.formulaCache?.ranges) admit_optional(formula_sheet, sheet.formulaCache.ranges);
    });

    sheets.forEach((sheet, index) => {
        if (sheet.formulaCache?.groupInputs) admit_optional(index, sheet.formulaCache.groupInputs);
    });

    function admit_optional(formula_sheet: number, optional: readonly number[]): void {
        if (optional.length % DEPENDENCY_STRIDE !== 0) {
            throw new Error('Malformed packed formula dependencies');
        }
        let offset = 0;
        while (offset < optional.length) {
            let end = offset;
            let references = 0;
            let ranges = 0;
            while (
                end < optional.length
                && optional[end] === optional[offset]
                && optional[end + 1] === optional[offset + 1]
            ) {
                references += 1;
                if (optional[end + 3] !== optional[end + 5] || optional[end + 4] !== optional[end + 6]) {
                    ranges += 1;
                }
                end += DEPENDENCY_STRIDE;
            }
            if (
                reference_count + references <= MAX_WORKBOOK_FORMULA_REFERENCES
                && range_count + ranges <= MAX_WORKBOOK_FORMULA_RANGES
            ) {
                reference_count += references;
                for (let record = offset; record < end; record += DEPENDENCY_STRIDE) {
                    add_dependency(formula_sheet, optional, record);
                }
            } else {
                // A skipped optional batch must never leave a stale result.
                on_edit.add(formula_ordinal(formula_sheet, optional[offset], optional[offset + 1]));
            }
            offset = end;
        }
    }

    function add_dependency(
        formula_sheet: number, dependencies: ArrayLike<number>, offset: number, replaced = false,
    ): void {
        const formula_row = dependencies[offset];
        const formula_column = dependencies[offset + 1];
        const source_sheet = dependencies[offset + 2];
        const first_row = dependencies[offset + 3];
        const first_column = dependencies[offset + 4];
        const last_row = dependencies[offset + 5];
        const last_column = dependencies[offset + 6];
        if (
            !valid_coordinate(formula_row, formula_column)
            || !Number.isSafeInteger(source_sheet)
            || source_sheet < 0
            || source_sheet >= sheets.length
            || !valid_coordinate(first_row, first_column)
            || !valid_coordinate(last_row, last_column)
            || first_row > last_row
            || first_column > last_column
        ) throw new Error('Malformed packed formula dependency record');
        // Match reader admission even for a written range whose effective
        // SUMIF/AVERAGEIF read is indexed separately.
        const point = first_row === last_row && first_column === last_column;
        if (!point) {
            range_count += 1;
            if (range_count > MAX_WORKBOOK_FORMULA_RANGES) {
                throw new Error(
                    'Workbook has too many formula ranges to index safely '
                    + `(max ${MAX_WORKBOOK_FORMULA_RANGES.toLocaleString()})`,
                );
            }
        }
        if (replaced) return;
        const ordinal = formula_ordinal(formula_sheet, formula_row, formula_column);
        if (point) {
            exact_by_sheet[source_sheet].push(first_row, first_column, ordinal);
        } else {
            ranges_by_sheet[source_sheet].push(first_row, first_column, last_row, last_column, ordinal);
        }
    }

    // Name ordinals follow real formula ordinals and never become cell
    // addresses. Resolve all reader addresses before reserving that suffix.
    const names = sheets[0]?.formulaCache?.names;
    const name_readers: number[][] = [];
    if (names) {
        for (let i = 0; i < names.readers.length; i += 4) {
            const r = names.readers;
            (name_readers[r[i]] ??= []).push(formula_ordinal(r[i + 1], r[i + 2], r[i + 3]));
        }
        const base = formula_sheets.length;
        for (let i = 0; i < names.aliases.length; i += 2) {
            (name_readers[names.aliases[i]] ??= []).push(base + names.aliases[i + 1]);
        }
        for (const id of names.onEdit) on_edit.add(base + id);
        const refs = names.sources;
        for (let i = 0; i < refs.length; i += 6) {
            const ordinal = base + refs[i];
            const sheet = refs[i + 1];
            const point = refs[i + 2] === refs[i + 4] && refs[i + 3] === refs[i + 5];
            if (reference_count >= MAX_WORKBOOK_FORMULA_REFERENCES
                || (!point && range_count >= MAX_WORKBOOK_FORMULA_RANGES)) {
                on_edit.add(ordinal);
                continue;
            }
            reference_count++;
            if (point) exact_by_sheet[sheet].push(refs[i + 2], refs[i + 3], ordinal);
            else {
                range_count++;
                ranges_by_sheet[sheet].push(refs[i + 2], refs[i + 3], refs[i + 4], refs[i + 5], ordinal);
            }
        }
    }

    const sources = sheets.map((_, sheet_index): CompiledSourceSheet => {
        const exact = exact_by_sheet[sheet_index];
        const exact_order = Array.from(
            { length: exact.length / EXACT_STRIDE },
            (_, index) => index,
        );
        exact_order.sort((left, right) => {
            const left_offset = left * EXACT_STRIDE;
            const right_offset = right * EXACT_STRIDE;
            return (exact[left_offset] - exact[right_offset])
                || (exact[left_offset + 1] - exact[right_offset + 1])
                || (exact[left_offset + 2] - exact[right_offset + 2]);
        });
        const sorted_exact = new Uint32Array(exact.length);
        exact_order.forEach((record, target) => {
            const source_offset = record * EXACT_STRIDE;
            const target_offset = target * EXACT_STRIDE;
            sorted_exact[target_offset] = exact[source_offset];
            sorted_exact[target_offset + 1] = exact[source_offset + 1];
            sorted_exact[target_offset + 2] = exact[source_offset + 2];
        });

        const ranges = ranges_by_sheet[sheet_index];
        const packed_ranges = Uint32Array.from(ranges);
        return {
            exact: sorted_exact,
            ranges: packed_ranges,
            rangeIndex: new CompiledRangeIndex(packed_ranges),
        };
    });
    const formula_sheets_array = Uint32Array.from(formula_sheets);
    const formula_rows_array = Uint32Array.from(formula_rows);
    const formula_columns_array = Uint32Array.from(formula_columns);
    // Drop the allocation-heavy build structures before the graph enters the
    // edit session. Only typed coordinate/index arrays survive on the hot path.
    formula_ordinals.clear();
    formula_sheets.length = 0;
    formula_rows.length = 0;
    formula_columns.length = 0;
    exact_by_sheet.length = 0;
    ranges_by_sheet.length = 0;

    function* invalidated_steps(changed: Iterable<WorkbookCellAddress>, options?: InvalidationOptions): Generator<void, WorkbookFormulaImpact, void> {
        let since_yield = 0;
        const queued_by_sheet = new Map<number, Set<number>>();
        const queue: WorkbookCellAddress[] = [];
        const enqueue_cell = (cell: WorkbookCellAddress): boolean => {
            if (
                !Number.isSafeInteger(cell.sheetIndex)
                || cell.sheetIndex < 0
                || cell.sheetIndex >= sources.length
                || !valid_coordinate(cell.row, cell.column)
            ) return false;
            const number = cell_number(cell.row, cell.column);
            const queued = queued_by_sheet.get(cell.sheetIndex) ?? new Set<number>();
            if (queued.has(number)) return false;
            queued.add(number);
            queued_by_sheet.set(cell.sheetIndex, queued);
            queue.push(cell);
            return true;
        };
        const index = new Map<number, OutputReaders>();
        const output_budget = options?.outputBudget ?? output_walk_budget();
        let remaining = 1_048_576;
        // Repeated edits have the writer's last-write-wins semantics.
        const typed_spills = new Set<string>();
        for (const cell of changed) {
            enqueue_cell(cell);
            if ('writesFormula' in cell) {
                if (cell.writesFormula && 'value' in cell && typeof cell.value === 'string' && spill_formula(cell.value)) {
                    typed_spills.add(`${cell.sheetIndex}:${cell.row}:${cell.column}`);
                } else if (typed_spills.size) typed_spills.delete(`${cell.sheetIndex}:${cell.row}:${cell.column}`);
            }
        }
        for (const cell of options?.links ?? []) enqueue_cell(cell);
        const removed = new Map<number, { first: number; last: number }>();
        for (const { sheetIndex, row } of options?.removedRows ?? []) {
            const span = removed.get(sheetIndex);
            if (span) {
                span.first = Math.min(span.first, row);
                span.last = Math.max(span.last, row);
            } else removed.set(sheetIndex, { first: row, last: row });
        }
        const edited = !options?.dependenciesOnly && (queue.length > 0 || removed.size > 0 || options?.contentChanged);

        if (edited && unknown_group) return clear_all();
        const name_queue: number[] = [];
        let name_cursor = 0;
        const visited = new Uint8Array(formula_sheets_array.length + (names?.count ?? 0));
        const consumed_ranges = sources.map(
            (source) => new Uint8Array(source.ranges.length / RANGE_STRIDE),
        );
        const range_index_states: Array<ReadonlyMap<number, Int32Array> | undefined>
            = new Array(sources.length);
        const affected_by_sheet = new Map<number, Set<number>>();
        let affected_size = 0;
        const enqueue_formula = (ordinal: number): void => {
            if (visited[ordinal]) return;
            visited[ordinal] = 1;
            if (ordinal >= formula_sheets_array.length) {
                name_queue.push(ordinal - formula_sheets_array.length);
                return;
            }
            affected_size += 1;
            const sheet = formula_sheets_array[ordinal];
            const row = formula_rows_array[ordinal];
            const column = formula_columns_array[ordinal];
            const affected = affected_by_sheet.get(sheet) ?? new Set<number>();
            affected.add(cell_number(row, column));
            affected_by_sheet.set(sheet, affected);
            enqueue_cell({ sheetIndex: sheet, row, column });
        };
        const visit_range = (source: CompiledSourceSheet, range_id: number): void => {
            const offset = range_id * RANGE_STRIDE;
            enqueue_formula(source.ranges[offset + 4]);
        };
        const visit_exact = (source: CompiledSourceSheet, cell: WorkbookCellAddress): void => {
            let low = 0;
            let high = source.exact.length / EXACT_STRIDE;
            while (low < high) {
                const middle = (low + high) >>> 1;
                const offset = middle * EXACT_STRIDE;
                const before = source.exact[offset] < cell.row
                    || (source.exact[offset] === cell.row
                        && source.exact[offset + 1] < cell.column);
                if (before) low = middle + 1;
                else high = middle;
            }
            for (let record = low; record < source.exact.length / EXACT_STRIDE; record += 1) {
                const offset = record * EXACT_STRIDE;
                if (
                    source.exact[offset] !== cell.row
                    || source.exact[offset + 1] !== cell.column
                ) break;
                enqueue_formula(source.exact[offset + 2]);
            }
        };
        if (edited) {
            for (const ordinal of on_edit) {
                enqueue_formula(ordinal);
                if (++since_yield >= CELLS_PER_INVALIDATION_STEP) { since_yield = 0; yield; }
            }
        }
        // A suffix can be sparse and span every column. Check the compiled
        // records once, including cross-sheet readers and admitted 3D edges.
        for (const [sheet, span] of removed) {
            const source = sources[sheet];
            if (!source) continue;
            for (let i = 0; i < source.exact.length; i += EXACT_STRIDE) {
                if (source.exact[i] > span.last) break;
                if (source.exact[i] >= span.first) enqueue_formula(source.exact[i + 2]);
                if (++since_yield >= CELLS_PER_INVALIDATION_STEP) { since_yield = 0; yield; }
            }
            for (let i = 0; i < source.ranges.length; i += RANGE_STRIDE) {
                if (source.ranges[i] <= span.last && source.ranges[i + 2] >= span.first) {
                    consumed_ranges[sheet][i / RANGE_STRIDE] = 1;
                    enqueue_formula(source.ranges[i + 4]);
                }
                if (++since_yield >= CELLS_PER_INVALIDATION_STEP) { since_yield = 0; yield; }
            }
        }
        let wave_start = 0;
        while (wave_start < queue.length || name_cursor < name_queue.length) {
            // Close exact edges before touching ranges. Deep exact chains
            // then become one point wave instead of repeating the spatial
            // query once per link.
            const points_by_sheet = new Map<number, WorkbookCellAddress[]>();
            let exact_cursor = wave_start;
            while (exact_cursor < queue.length || name_cursor < name_queue.length) {
                if (name_cursor < name_queue.length) {
                    for (const reader of name_readers[name_queue[name_cursor++]] ?? []) {
                        // Even if a direct A1 edge already visited this cell, its
                        // result may also depend on an unverified named input.
                        if (options?.nameReaders && reader < formula_sheets_array.length) {
                            options.nameReaders.push({
                                sheetIndex: formula_sheets_array[reader],
                                row: formula_rows_array[reader],
                                column: formula_columns_array[reader],
                            });
                        }
                        enqueue_formula(reader);
                        if (++since_yield >= CELLS_PER_INVALIDATION_STEP) { since_yield = 0; yield; }
                    }
                    continue;
                }
                if (++since_yield >= CELLS_PER_INVALIDATION_STEP) {
                    since_yield = 0;
                    yield;
                }
                const cell = queue[exact_cursor];
                const sheet = cell.sheetIndex;
                const source = sources[sheet];
                visit_exact(source, cell);
                const key = cell_number(cell.row, cell.column);
                const growth = typed_spills.size && typed_spills.has(`${sheet}:${cell.row}:${cell.column}`)
                    ? spill_origin(cell.row, cell.column) : dynamic[sheet].get(key);
                // Keep small groups on the point fast path. Oversized
                // rectangles and spills query one shared, consumable index.
                const box = growth
                    ? { ...growth, lastRow: MAX_ROW - 1, lastColumn: MAX_COLUMN - 1 }
                    : !options?.followsGroupOutputs && outputs[sheet].get(key);
                if (box && (source.exact.length || source.ranges.length)) {
                    const area = (box.lastRow - box.firstRow + 1) * (box.lastColumn - box.firstColumn + 1);
                    if (growth || area > remaining) {
                        let readers = index.get(sheet);
                        if (!readers) {
                            // Bound rebuilds across additional verification walks in one Save.
                            const leaves = source.exact.length / EXACT_STRIDE + source.ranges.length / RANGE_STRIDE;
                            if ((output_budget.remaining -= 2 * leaves - 1) < 0) return clear_all();
                            readers = new OutputReaders(source, output_budget);
                            index.set(sheet, readers);
                            yield* readers.build();
                        }
                        if (!(yield* readers.visit(box, enqueue_formula))) return clear_all();
                    } else {
                        remaining -= area;
                        const state = source.ranges.length
                            ? range_index_states[sheet] ??= source.rangeIndex.createState() : undefined;
                        for (let row = box.firstRow; row <= box.lastRow; row++) {
                            for (let column = box.firstColumn; column <= box.lastColumn; column++) {
                                if (row === cell.row && column === cell.column) continue;
                                visit_exact(source, { sheetIndex: sheet, row, column });
                                if (state) source.rangeIndex.visit(row, column, consumed_ranges[sheet], state,
                                    id => visit_range(source, id));
                                if (++since_yield >= CELLS_PER_INVALIDATION_STEP) { since_yield = 0; yield; }
                            }
                        }
                    }
                }
                const points = points_by_sheet.get(cell.sheetIndex) ?? [];
                points.push(cell);
                points_by_sheet.set(cell.sheetIndex, points);
                exact_cursor += 1;
            }
            const wave_end = queue.length;
            for (const [sheet_index, points] of points_by_sheet) {
                const source = sources[sheet_index];
                if (source.ranges.length === 0) continue;
                const range_index_state = range_index_states[sheet_index]
                    ?? source.rangeIndex.createState();
                range_index_states[sheet_index] = range_index_state;
                for (const cell of points) {
                    if (++since_yield >= CELLS_PER_INVALIDATION_STEP) {
                        since_yield = 0;
                        yield;
                    }
                    source.rangeIndex.visit(
                        cell.row,
                        cell.column,
                        consumed_ranges[sheet_index],
                        range_index_state,
                        (id) => visit_range(source, id),
                    );
                }
            }
            wave_start = wave_end;
        }

        const empty: FormulaSheetImpact = {
            size: 0,
            has: () => false,
            *keys() {},
            *cells() {},
        };
        const projections = new Map<number, FormulaSheetImpact>();
        return {
            size: affected_size,
            forSheet(sheetIndex) {
                const projected = projections.get(sheetIndex);
                if (projected) return projected;
                const affected = affected_by_sheet.get(sheetIndex);
                if (!affected) return empty;
                const created: FormulaSheetImpact = {
                    size: affected.size,
                    has: (row, column) => affected.has(cell_number(row, column)),
                    *keys() {
                        for (const number of affected) {
                            yield `${Math.floor(number / MAX_COLUMN)}:${number % MAX_COLUMN}`;
                        }
                    },
                    *cells() {
                        for (const number of affected) {
                            yield {
                                row: Math.floor(number / MAX_COLUMN),
                                column: number % MAX_COLUMN,
                            };
                        }
                    },
                };
                projections.set(sheetIndex, created);
                return created;
            },
        };
    }

    return {
        invalidatedBy(changed, options) {
            const steps = invalidated_steps(changed, options);
            let step = steps.next();
            while (!step.done) step = steps.next();
            return step.value;
        },
        invalidatedBySteps: invalidated_steps,
    };
}

/** Plain suffix changes and structured Header Row renames both drop
 * every stored result. A replacement can leave the count unchanged.
 * Live layouts have their own worksheet-wide plan. */
export function plan_workbook_cache_reset(
    sheets: readonly { readonly sourceRowCount: number; readonly formulaCells?: readonly number[] }[],
    prospectiveRowCounts: readonly number[],
    removedRows: readonly { sheetIndex: number; row: number }[],
    headerRename: boolean,
): WorkbookFormulaPlan | undefined {
    if (!headerRename && !removedRows.length
        && !sheets.some((s, i) => prospectiveRowCounts[i] !== s.sourceRowCount)) return undefined;
    return {
        sheetCount: sheets.length,
        impact: all_workbook_formula_cells_impact(sheets),
        targets: [],
        formulaLimitExceeded: false,
    };
}

/**
 * Name every formula whose displayed or saved cache must be recalculated.
 * Callers may reuse a compiled graph and root-only impact so ordinary typing
 * changes values without recompiling or retraversing immutable topology.
 */
export function plan_workbook_formula_recalculation(
    sheets: readonly (FormulaDependencySheet & {
        readonly pendingFormulaCells?: readonly number[];
    })[],
    edits: readonly WorkbookFormulaEdit[],
    options: WorkbookFormulaPlanningOptions = {},
): WorkbookFormulaPlan {
    const dependency_impact = options.impact
        ?? (options.graph ?? compile_workbook_formula_graph(sheets)).invalidatedBy(edits, { links: options.links });
    const targets = new Map<string, WorkbookCellAddress>();
    const overwritten = new Set(edits.filter(edit => !edit.writesFormula)
        .map(edit => `${edit.sheetIndex}:${edit.row}:${edit.column}`));
    const edited_formula_cells = new Map<number, Set<number>>();
    let target_limit_exceeded = false;
    sheets.forEach((sheet, sheetIndex) => {
        if (dependency_impact.clearOnly) return;
        for (const { row, column } of dependency_impact.forSheet(sheetIndex).cells()) {
            if (overwritten.has(`${sheetIndex}:${row}:${column}`)) continue;
            if (targets.size >= MAX_WORKBOOK_FORMULAS) {
                target_limit_exceeded = true;
                break;
            }
            targets.set(`${sheetIndex}:${row}:${column}`, { sheetIndex, row, column });
        }
    });
    if (options.includePending && !dependency_impact.clearOnly) {
        for (const target of pending_workbook_formula_targets(sheets)) {
            const key = `${target.sheetIndex}:${target.row}:${target.column}`;
            if (targets.has(key) || overwritten.has(key)) continue;
            if (targets.size >= MAX_WORKBOOK_FORMULAS) {
                target_limit_exceeded = true;
                break;
            }
            targets.set(key, target);
        }
    }
    let final_formula_count = sheets.reduce(
        (count, sheet) => count + Math.floor((sheet.formulaCells?.length ?? 0) / 2),
        0,
    );
    const source_has_formula = (edit: WorkbookFormulaEdit): boolean => {
        const packed = sheets[edit.sheetIndex]?.formulaCells ?? [];
        const wanted = cell_number(edit.row, edit.column);
        let low = 0;
        let high = Math.floor(packed.length / 2);
        while (low < high) {
            const middle = (low + high) >>> 1;
            const offset = middle * 2;
            const existing = cell_number(packed[offset], packed[offset + 1]);
            if (existing < wanted) low = middle + 1;
            else high = middle;
        }
        return low < packed.length / 2
            && packed[low * 2] === edit.row
            && packed[low * 2 + 1] === edit.column;
    };
    for (const edit of edits) {
        const is_formula = edit.writesFormula;
        const was_formula = source_has_formula(edit);
        if (is_formula !== was_formula) final_formula_count += is_formula ? 1 : -1;
        if (is_formula) {
            const edited = edited_formula_cells.get(edit.sheetIndex) ?? new Set<number>();
            edited.add(cell_number(edit.row, edit.column));
            edited_formula_cells.set(edit.sheetIndex, edited);
            if (dependency_impact.clearOnly) continue;
            const key = `${edit.sheetIndex}:${edit.row}:${edit.column}`;
            if (targets.has(key)) continue;
            if (targets.size >= MAX_WORKBOOK_FORMULAS) {
                target_limit_exceeded = true;
                continue;
            }
            targets.set(key, {
                sheetIndex: edit.sheetIndex,
                row: edit.row,
                column: edit.column,
            });
        }
    }
    const impact = impact_with_added_cells(dependency_impact, edited_formula_cells);
    return {
        sheetCount: sheets.length,
        ...(sheets[0]?.formulaCache?.groupsCovered && !options.impact && !options.graph ? { includesGroups: true } : {}),
        ...(sheets[0]?.formulaCache?.names && !options.impact && !options.graph ? { includesDefinedNames: true } : {}),
        impact,
        formulaLimitExceeded: target_limit_exceeded
            || final_formula_count > MAX_WORKBOOK_FORMULAS,
        targets: [...targets.values()].sort((left, right) =>
            (left.sheetIndex - right.sheetIndex)
            || (left.row - right.row)
            || (left.column - right.column)),
    };
}
