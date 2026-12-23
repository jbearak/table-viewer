import type { DataSource, RawCell, RenderedCell } from './data-source/interface';
import {
    read_source_row_indices,
    read_source_rows_indexed,
} from './data-source/interface';
import {
    acquire_column_analysis,
    type ColumnAnalysis,
    type ColumnAnalysisCache,
} from './column-analysis';
import type {
    FilterEntry,
    SheetTransformState,
    SortDirection,
} from './types';
import {
    canonical_filter_identity_for_raw,
    is_range_filter_operator,
    is_stata_binary_filter_identity,
    raw_value_from_escaped_filter_identity,
    transform_is_active,
    transform_read_columns,
} from './types';
import {
    cell_can_be_numeric,
    filter_value,
    raw_value,
    stata_missing_rank,
} from './transform-values';

// Keep each synchronous source read bounded so cancellation can interrupt a
// transform inside the old 1,000-row scan interval.
const SCAN_ROWS_PER_CHECKPOINT = 128;
const FILTER_ROWS_PER_CHECKPOINT = 1000;
const SORT_KEY_BUILDS_PER_CHECKPOINT = 4096;
const SORT_CHUNK_ROWS = 2048;
const SORT_OPERATIONS_PER_CHECKPOINT = 4096;
/** A decimal spelled in this many characters or fewer has at most this many digits. */
const EXACT_IN_DOUBLE_LENGTH = 15;
/** How many spellings share their exact key between rows. */
const SHARED_EXACT_KEY_LIMIT = 1024;
const COLLATOR = new Intl.Collator(undefined, {
    sensitivity: 'variant',
    numeric: true,
});

export interface TransformResult {
    /** Display-row -> source-row. Undefined is the identity view. */
    indices: Uint32Array | undefined;
    rowCount: number;
}

export type CachedTransformColumn = ColumnAnalysis;
export type TransformColumnCache = ColumnAnalysisCache;

/** Optional cumulative counters for deterministic transform performance tests. */
export interface TransformSortInstrumentation {
    /** Row values read as sort numbers, one per surviving nonmissing cell. */
    numericSortKeyBuilds: number;
    numericSortComparisons: number;
    /** Exact keys built because two row values rounded to one double. */
    exactSortKeyBuilds?: number;
    /** Exact numeric RHS keys built while compiling predicates for a request. */
    numericFilterOperandKeyBuilds?: number;
    /** Case folds performed on insensitive text RHS operands. */
    filterOperandCaseFolds?: number;
    /** Case folds performed on row values while evaluating text predicates. */
    filterRowCaseFolds?: number;
    /** Exact numeric row keys built while evaluating numeric predicates. */
    numericFilterRowKeyBuilds?: number;
    /** Slots in request-local numeric-key arrays. */
    numericSortKeySlots?: number;
    peakNumericSortKeySlots?: number;
    /**
     * Reference slots visible through columns used by the active request.
     * This is not total cache ownership, object memory, or process RSS.
     */
    transformColumnValueSlots?: number;
    peakTransformColumnValueSlots?: number;
    /** Exact accounting for live request-local Uint32 index buffers. */
    indexBufferAllocations?: number;
    indexBufferReleases?: number;
    indexBufferCount?: number;
    indexBufferBytes?: number;
    peakIndexBufferCount?: number;
    peakIndexBufferBytes?: number;
    survivorMaskBytes?: number;
    peakSurvivorMaskBytes?: number;
}

/** Column index → projected row → the cell to read there instead of the source's. */
export type TransformCellOverrides = ReadonlyMap<
    number,
    ReadonlyMap<number, RawCell | null>
>;

export async function compute_transform(
    source: DataSource,
    sheet_index: number,
    state: SheetTransformState,
    is_cancelled: () => boolean = () => false,
    sort_instrumentation?: TransformSortInstrumentation,
    column_cache?: TransformColumnCache,
    /** Grid rows `state.onlyChangedRows` keeps, ascending. Supplied by the
     *  caller because only a compare source can answer it, and this module is
     *  deliberately ignorant of compare mode. */
    changed_rows?: readonly number[],
    /** Per column, cells read in place of the source's, keyed by projected row:
     *  the unsaved values a view choice or a Reapply reads. */
    cell_overrides?: TransformCellOverrides,
): Promise<TransformResult> {
    const sheet = source.meta().sheets[sheet_index];
    if (!sheet) {
        throw new RangeError(`sheet index ${sheet_index} out of range`);
    }
    if (!transform_is_active(state)) {
        return { indices: undefined, rowCount: sheet.rowCount };
    }

    // Validate every referenced index before acquiring or publishing any column.
    needed_columns(state, sheet.columnCount);
    for (const row of state.hiddenRows ?? []) {
        if (!Number.isInteger(row) || row < 0 || row >= sheet.sourceRowCount) {
            throw new RangeError(`hidden source row ${row} out of range`);
        }
    }
    await cancellation_checkpoint(is_cancelled);
    // Applied as a row mask like hidden rows, so it composes with sorting and
    // filtering instead of being a separate view.
    const only_changed = state.onlyChangedRows && changed_rows !== undefined
        ? new Set(changed_rows)
        : undefined;
    let survivors: Uint32Array | undefined;
    let survivor_mask: Uint8Array | undefined;
    let returned_result = false;
    try {
        const hidden_rows = new Set(state.hiddenRows ?? []);
        const filter_groups = group_enabled_filters(state.filters);
        let survivor_count = sheet.rowCount;
        if (hidden_rows.size > 0 || only_changed !== undefined) {
            survivor_mask = allocate_survivor_mask(
                sheet.rowCount,
                sort_instrumentation,
            );
            survivor_count = 0;
            for (let start = 0; start < sheet.rowCount; start += SCAN_ROWS_PER_CHECKPOINT) {
                const count = Math.min(
                    SCAN_ROWS_PER_CHECKPOINT,
                    sheet.rowCount - start,
                );
                const projected_rows = Uint32Array.from(
                    { length: count },
                    (_, offset) => start + offset,
                );
                const source_rows = read_source_row_indices(
                    source,
                    sheet_index,
                    projected_rows,
                );
                for (let offset = 0; offset < source_rows.length; offset++) {
                    const visible = !hidden_rows.has(source_rows[offset])
                        && (only_changed === undefined || only_changed.has(start + offset));
                    survivor_mask[start + offset] = visible ? 1 : 0;
                    if (visible) survivor_count += 1;
                }
                await cancellation_checkpoint(is_cancelled);
            }
        }
        if (filter_groups.size > 0) {
            await cancellation_checkpoint(is_cancelled);
            if (!survivor_mask) {
                survivor_mask = allocate_survivor_mask(
                    sheet.rowCount,
                    sort_instrumentation,
                );
            }
            survivor_count = 0;
            let first_group = hidden_rows.size === 0 && only_changed === undefined;
            for (const [column_index, filters] of filter_groups) {
                const overrides = cell_overrides?.get(column_index);
                // Operands are checked against the saved column, as a restore or a
                // replay will check them, so a rule unsaved values let in is not
                // one those refuse. The unsaved values only decide which rows match.
                // Number operands pass whatever the column, so only a group with
                // another operand needs the saved column read.
                if (
                    overrides !== undefined
                    && filters.some((filter) => NUMERIC_FILTER_OPERATORS.has(filter.operator)
                        && (!numeric_operand_text(filter.value)
                            || (is_range_filter_operator(filter.operator)
                                && !numeric_operand_text(filter.secondValue))))
                ) {
                    const saved = await acquire_transform_column(
                        source,
                        sheet_index,
                        column_index,
                        sheet.rowCount,
                        false,
                        column_cache,
                        is_cancelled,
                        sort_instrumentation,
                    );
                    const saved_numeric = saved.columnKind === 'numeric';
                    release_transform_column(saved, sort_instrumentation);
                    validate_filter_operands(filters, saved_numeric);
                }
                const column = await acquire_transform_column(
                    source,
                    sheet_index,
                    column_index,
                    sheet.rowCount,
                    filters.some(filter_uses_identity),
                    column_cache,
                    is_cancelled,
                    sort_instrumentation,
                    overrides,
                );
                try {
                    const compiled = compile_filter_group(
                        filters,
                        column.columnKind === 'numeric',
                        // Strict over saved values. Over unsaved ones, checked above
                        // against the saved column: an edit that turns a text column
                        // numeric must not refuse the filter the person already has.
                        overrides === undefined,
                        sort_instrumentation,
                        await present_special_filter_identities(
                            column,
                            filters,
                            is_cancelled,
                        ),
                    );
                    let group_survivors = 0;
                    for (let row = 0; row < sheet.rowCount; row++) {
                        if (first_group || survivor_mask[row] === 1) {
                            const raw = column.values[row] ?? null;
                            const identity = column.filterValues?.[row] ?? raw;
                            let numeric_key: NumericSortKey | undefined;
                            let matches = true;
                            for (const predicate of compiled.predicates) {
                                if (
                                    raw !== null
                                    && predicate.needsNumericKey
                                    && numeric_key === undefined
                                ) {
                                    numeric_key = build_numeric_filter_row_key(
                                        raw,
                                        sort_instrumentation,
                                    );
                                }
                                if (!predicate.matches(
                                    predicate.usesFilterIdentity ? identity : raw,
                                    numeric_key,
                                )) {
                                    matches = false;
                                    break;
                                }
                            }
                            survivor_mask[row] = matches ? 1 : 0;
                            if (matches) group_survivors += 1;
                        }
                        if ((row + 1) % FILTER_ROWS_PER_CHECKPOINT === 0) {
                            await cancellation_checkpoint(is_cancelled);
                        }
                    }
                    if (sheet.rowCount % FILTER_ROWS_PER_CHECKPOINT !== 0) {
                        await cancellation_checkpoint(is_cancelled);
                    }
                    survivor_count = group_survivors;
                    first_group = false;
                } finally {
                    release_transform_column(column, sort_instrumentation);
                }
            }
        }

        await cancellation_checkpoint(is_cancelled);
        survivors = allocate_index_buffer(survivor_count, sort_instrumentation);
        let survivor_position = 0;
        for (let row = 0; row < sheet.rowCount; row++) {
            if (!survivor_mask || survivor_mask[row] === 1) {
                survivors[survivor_position++] = row;
            }
            if ((row + 1) % FILTER_ROWS_PER_CHECKPOINT === 0) {
                await cancellation_checkpoint(is_cancelled);
            }
        }
        if (sheet.rowCount % FILTER_ROWS_PER_CHECKPOINT !== 0) {
            await cancellation_checkpoint(is_cancelled);
        }
        if (survivor_mask) {
            release_survivor_mask(survivor_mask, sort_instrumentation);
            survivor_mask = undefined;
        }
        if (survivors.length < 2) {
            returned_result = true;
            return { indices: survivors, rowCount: survivor_count };
        }

        // Stable passes run from least to most significant key. Because the
        // input starts in source-row order and equality returns zero, this is
        // equivalent to the former multi-key comparator including source ties.
        for (let key_index = state.sort.length - 1; key_index >= 0; key_index--) {
            const key = state.sort[key_index];
            const column = await acquire_transform_column(
                source,
                sheet_index,
                key.colIndex,
                sheet.rowCount,
                false,
                column_cache,
                is_cancelled,
                sort_instrumentation,
                cell_overrides?.get(key.colIndex),
            );
            let numeric_keys: NumericColumnKeys | undefined;
            try {
                if (column.columnKind === 'numeric') {
                    numeric_keys = await prepare_numeric_column_keys(
                        column,
                        survivors,
                        sheet.rowCount,
                        is_cancelled,
                        sort_instrumentation,
                    );
                }
                const compare_rows = numeric_keys
                    ? numeric_row_comparer(column, numeric_keys, key.direction, sort_instrumentation)
                    : (a: number, b: number): number => compare_values(
                        column.values[a] ?? null,
                        column.values[b] ?? null,
                        key.direction,
                    );
                survivors = await cooperative_stable_sort(
                    survivors,
                    compare_rows,
                    is_cancelled,
                    sort_instrumentation,
                );
            } finally {
                release_numeric_column_keys(numeric_keys, sort_instrumentation);
                release_transform_column(column, sort_instrumentation);
            }
        }

        returned_result = true;
        return { indices: survivors, rowCount: survivor_count };
    } finally {
        if (survivor_mask) {
            release_survivor_mask(survivor_mask, sort_instrumentation);
        }
        if (!returned_result && survivors) {
            release_index_buffer(survivors, sort_instrumentation);
        }
    }
}

function filter_uses_identity(entry: FilterEntry): boolean {
    return entry.operator === 'isOneOf'
        && entry.excludedValues?.some((value) => value !== null) === true;
}

function can_be_current_special_filter_identity(value: string): boolean {
    if (is_stata_binary_filter_identity(value)) return true;
    const raw = raw_value_from_escaped_filter_identity(value);
    return raw !== undefined && canonical_filter_identity_for_raw(raw) === value;
}

/** Current special identities take precedence over an ambiguous legacy raw
 * spelling. Only when no exact source value exists may that old spelling stand
 * in for the ordinary raw string now escaped out of the special namespace. */
async function present_special_filter_identities(
    column: ColumnAnalysis,
    filters: readonly FilterEntry[],
    is_cancelled: () => boolean,
): Promise<ReadonlySet<string>> {
    if (column.filterValues === undefined) return new Set();
    const candidates = new Set<string>();
    for (const filter of filters) {
        if (filter.operator !== 'isOneOf') continue;
        for (const value of filter.excludedValues ?? []) {
            if (
                value !== null
                && can_be_current_special_filter_identity(value)
            ) candidates.add(value);
        }
    }
    if (candidates.size === 0) return candidates;
    if (!column.distinct.exceeded) {
        const present = new Set<string>();
        for (const entry of column.distinct.entries) {
            if (entry.value !== null && candidates.has(entry.value)) {
                present.add(entry.value);
            }
        }
        return present;
    }

    const present = new Set<string>();
    for (let row = 0; row < column.filterValues.length; row++) {
        const identity = column.filterValues[row];
        if (identity !== null && identity !== undefined && candidates.has(identity)) {
            present.add(identity);
            if (present.size === candidates.size) return present;
        }
        if ((row + 1) % FILTER_ROWS_PER_CHECKPOINT === 0) {
            await cancellation_checkpoint(is_cancelled);
        }
    }
    if (column.filterValues.length % FILTER_ROWS_PER_CHECKPOINT !== 0) {
        await cancellation_checkpoint(is_cancelled);
    }
    return present;
}

function group_enabled_filters(
    filters: readonly FilterEntry[],
): Map<number, FilterEntry[]> {
    const groups = new Map<number, FilterEntry[]>();
    for (const filter of filters) {
        if (!filter.enabled) continue;
        const group = groups.get(filter.colIndex);
        if (group) group.push(filter);
        else groups.set(filter.colIndex, [filter]);
    }
    return groups;
}

async function acquire_transform_column(
    source: DataSource,
    sheet_index: number,
    column_index: number,
    row_count: number,
    include_filter_identity: boolean,
    column_cache: TransformColumnCache | undefined,
    is_cancelled: () => boolean,
    instrumentation?: TransformSortInstrumentation,
    overrides?: ReadonlyMap<number, RawCell | null>,
): Promise<ColumnAnalysis> {
    const column = await acquire_column_analysis(
        source,
        sheet_index,
        column_index,
        row_count,
        include_filter_identity ? 'complete' : 'bounded',
        column_cache,
        is_cancelled,
        overrides,
    );
    track_transform_column(column, instrumentation);
    return column;
}

function track_transform_column(
    column: ColumnAnalysis,
    instrumentation?: TransformSortInstrumentation,
): void {
    if (!instrumentation) return;
    instrumentation.transformColumnValueSlots =
        (instrumentation.transformColumnValueSlots ?? 0) + column.values.length + (column.filterValues?.length ?? 0);
    instrumentation.peakTransformColumnValueSlots = Math.max(
        instrumentation.peakTransformColumnValueSlots ?? 0,
        instrumentation.transformColumnValueSlots,
    );
}

function release_transform_column(
    column: ColumnAnalysis,
    instrumentation?: TransformSortInstrumentation,
): void {
    if (!instrumentation) return;
    instrumentation.transformColumnValueSlots =
        (instrumentation.transformColumnValueSlots ?? 0)
        - column.values.length
        - (column.filterValues?.length ?? 0);
}

interface NumericColumnKeys {
    /**
     * Each row's value rounded to a double, which settles nearly every
     * comparison: rounding never puts two values in the wrong order, it can
     * only make them equal (see {@link compare_equal_doubles}). NaN is a
     * missing cell, and Infinity a Stata missing value.
     */
    readonly doubles: Float64Array;
    readonly rowPositions?: Uint32Array;
    /** Exact keys by slot, each built the first time a tie needs it. */
    exact?: (NumericSortKey | undefined)[];
    /** The exact keys of the first spellings built, for rows that repeat them. */
    readonly shared: Map<string, NumericSortKey>;
}

async function prepare_numeric_column_keys(
    column: ColumnAnalysis,
    survivors: Uint32Array,
    row_count: number,
    is_cancelled: () => boolean,
    instrumentation?: TransformSortInstrumentation,
): Promise<NumericColumnKeys> {
    // One double per survivor for this pass. Processing sort columns
    // sequentially bounds that peak to one column.
    const compact = survivors.length > 0 && survivors.length <= row_count / 2;
    const state: NumericColumnKeys = {
        doubles: new Float64Array(compact ? survivors.length : row_count),
        rowPositions: compact
            ? allocate_index_buffer(row_count, instrumentation)
            : undefined,
        shared: new Map(),
    };
    if (instrumentation) {
        instrumentation.numericSortKeySlots =
            (instrumentation.numericSortKeySlots ?? 0) + state.doubles.length;
        instrumentation.peakNumericSortKeySlots = Math.max(
            instrumentation.peakNumericSortKeySlots ?? 0,
            instrumentation.numericSortKeySlots,
        );
    }
    try {
        let survivor_iterations = 0;
        for (let position = 0; position < survivors.length; position++) {
            const row = survivors[position];
            const raw = column.values[row];
            if (state.rowPositions) state.rowPositions[row] = position + 1;
            let double = Number.NaN;
            if (raw !== null && raw !== undefined) {
                double = stata_missing_rank(raw) === undefined ? Number(raw) : Infinity;
                if (instrumentation) instrumentation.numericSortKeyBuilds += 1;
            }
            state.doubles[state.rowPositions ? position : row] = double;
            survivor_iterations += 1;
            if (survivor_iterations >= SORT_KEY_BUILDS_PER_CHECKPOINT) {
                survivor_iterations = 0;
                await cancellation_checkpoint(is_cancelled);
            }
        }
        if (survivor_iterations > 0 || survivors.length === 0) {
            await cancellation_checkpoint(is_cancelled);
        }
        return state;
    } catch (error) {
        release_numeric_column_keys(state, instrumentation);
        throw error;
    }
}

function release_numeric_column_keys(
    state: NumericColumnKeys | undefined,
    instrumentation?: TransformSortInstrumentation,
): void {
    if (!state) return;
    if (state.rowPositions) {
        release_index_buffer(state.rowPositions, instrumentation);
    }
    if (instrumentation) {
        instrumentation.numericSortKeySlots =
            (instrumentation.numericSortKeySlots ?? 0) - state.doubles.length;
    }
}

function compare_values(
    a: string | null,
    b: string | null,
    direction: SortDirection,
): number {
    const a_missing = a === null;
    const b_missing = b === null;
    if (a_missing && b_missing) return 0;
    if (a_missing) return 1;
    if (b_missing) return -1;

    const ascending = COLLATOR.compare(a, b);
    return direction === 'asc' ? ascending : -ascending;
}

function numeric_row_comparer(
    column: ColumnAnalysis,
    keys: NumericColumnKeys,
    direction: SortDirection,
    instrumentation?: TransformSortInstrumentation,
): (a_row: number, b_row: number) => number {
    const { doubles, rowPositions } = keys;
    const less = direction === 'asc' ? -1 : 1;
    return (a_row, b_row) => {
        const a_slot = rowPositions ? rowPositions[a_row] - 1 : a_row;
        const b_slot = rowPositions ? rowPositions[b_row] - 1 : b_row;
        const a = doubles[a_slot];
        const b = doubles[b_slot];
        // Missing cells come last in either direction.
        const a_missing = a !== a;
        const b_missing = b !== b;
        if (a_missing || b_missing) return a_missing === b_missing ? 0 : a_missing ? 1 : -1;

        if (instrumentation) instrumentation.numericSortComparisons += 1;
        if (a < b) return less;
        if (a > b) return -less;
        const ascending = compare_equal_doubles(
            keys, column.values[a_row]!, column.values[b_row]!, a_slot, b_slot, instrumentation,
        );
        return ascending === 0 ? 0 : direction === 'asc' ? ascending : -ascending;
    };
}

/**
 * Compare two values that round to one double. Different decimals of up to 15
 * significant digits never do, so two short spellings that reach here (`1` and
 * `1.0`) are equal. Longer ones (`9007199254740992` and `9007199254740993`),
 * exponents, and Stata's missing values are compared exactly.
 */
function compare_equal_doubles(
    keys: NumericColumnKeys,
    a_raw: string,
    b_raw: string,
    a_slot: number,
    b_slot: number,
    instrumentation?: TransformSortInstrumentation,
): number {
    if (a_raw === b_raw) return 0;
    if (
        keys.doubles[a_slot] !== Infinity
        && is_short_plain_decimal(a_raw)
        && is_short_plain_decimal(b_raw)
    ) return 0;
    const exact = keys.exact ??= new Array<NumericSortKey | undefined>(keys.doubles.length);
    const key_at = (slot: number, raw: string): NumericSortKey => {
        const known = exact[slot] ??= keys.shared.get(raw);
        if (known !== undefined) return known;
        if (instrumentation) {
            instrumentation.exactSortKeyBuilds = (instrumentation.exactSortKeyBuilds ?? 0) + 1;
        }
        const built = exact[slot] = build_numeric_sort_key(raw);
        if (keys.shared.size < SHARED_EXACT_KEY_LIMIT) keys.shared.set(raw, built);
        return built;
    };
    return compare_numeric_sort_keys(key_at(a_slot, a_raw), key_at(b_slot, b_raw));
}

function is_short_plain_decimal(raw: string): boolean {
    return raw.length <= EXACT_IN_DOUBLE_LENGTH && !raw.includes('e') && !raw.includes('E');
}

export function matches_filter(
    cell: RenderedCell | null,
    entry: FilterEntry,
): boolean {
    const raw = raw_value(cell);
    const identity = filter_uses_identity(entry) ? filter_value(cell) : raw;
    const present_special = typeof identity === 'string'
        && identity !== raw
        && can_be_current_special_filter_identity(identity)
        ? new Set([identity])
        : undefined;
    const compiled = compile_filter_group(
        [entry],
        raw !== null && cell_can_be_numeric(cell),
        false,
        undefined,
        present_special,
    );
    const predicate = compiled.predicates[0];
    const numeric_key = raw !== null && predicate.needsNumericKey
        ? build_numeric_filter_row_key(raw)
        : undefined;
    return predicate.matches(
        predicate.usesFilterIdentity ? identity : raw,
        numeric_key,
    );
}

interface CompiledFilterPredicate {
    readonly needsNumericKey: boolean;
    readonly usesFilterIdentity: boolean;
    readonly matches: (
        raw: string | null,
        numeric_key: NumericSortKey | undefined,
    ) => boolean;
}

interface CompiledFilterGroup {
    readonly predicates: readonly CompiledFilterPredicate[];
}

/**
 * A structurally valid filter cannot be evaluated in the exact numeric domain.
 * Keep this distinct from source/read/cancellation failures: persisted-state
 * recovery is allowed to discard only this durable preference error.
 */
export class InvalidNumericFilterOperandError extends Error {
    constructor(
        readonly filterId: string,
        readonly operator: FilterEntry['operator'],
        readonly operand: 'value' | 'secondValue',
    ) {
        super('Numeric filter values must be finite numbers or Stata missing tags.');
        this.name = 'InvalidNumericFilterOperandError';
    }
}

const NUMERIC_FILTER_OPERATORS = new Set<FilterEntry['operator']>([
    'equals',
    'notEquals',
    'greaterThan',
    'greaterThanOrEqual',
    'lessThan',
    'lessThanOrEqual',
    'between',
    'notBetween',
]);

function compile_filter_group(
    entries: readonly FilterEntry[],
    numeric_column: boolean,
    strict_numeric_operands: boolean,
    instrumentation?: TransformSortInstrumentation,
    present_special_identities: ReadonlySet<string> = new Set(),
): CompiledFilterGroup {
    if (strict_numeric_operands) {
        validate_filter_operands(entries, numeric_column);
    }
    return {
        predicates: entries.map((entry) => compile_filter(
            entry,
            numeric_column,
            strict_numeric_operands,
            instrumentation,
            present_special_identities,
        )),
    };
}

function compile_filter(
    entry: FilterEntry,
    numeric_column: boolean,
    strict_numeric_operands: boolean,
    instrumentation?: TransformSortInstrumentation,
    present_special_identities: ReadonlySet<string> = new Set(),
): CompiledFilterPredicate {
    if (entry.operator === 'isEmpty') {
        return {
            needsNumericKey: false,
            usesFilterIdentity: false,
            matches: (raw) => raw === null,
        };
    }
    if (entry.operator === 'isNotEmpty') {
        // Sight's correction to Raven's stale include-missing bug.
        return {
            needsNumericKey: false,
            usesFilterIdentity: false,
            matches: (raw) => raw !== null,
        };
    }
    if (entry.operator === 'isOneOf') {
        // Exact canonical-identity exclusion: no case folding or numeric
        // canonicalization. Values absent from the set — including values that
        // appear in the file later — always pass. `null` excludes blanks.
        const excluded = new Set(entry.excludedValues ?? []);
        const legacy_identity_fallbacks = new Set(
            [...excluded].flatMap((value) => {
                if (value === null || present_special_identities.has(value)) return [];
                const canonical = canonical_filter_identity_for_raw(value);
                return canonical === value ? [] : [canonical];
            }),
        );
        return {
            needsNumericKey: false,
            usesFilterIdentity: filter_uses_identity(entry),
            matches: (identity) => !excluded.has(identity)
                && (
                    identity === null
                    || !legacy_identity_fallbacks.has(identity)
                ),
        };
    }

    const raw_rhs = entry.value ?? '';
    if (is_range_filter_operator(entry.operator)) {
        let lower = compile_comparison_operand(
            raw_rhs,
            numeric_column,
            strict_numeric_operands,
            instrumentation,
        );
        let upper = compile_comparison_operand(
            entry.secondValue ?? '',
            numeric_column,
            strict_numeric_operands,
            instrumentation,
        );
        // Lenient compilation (over unsaved values) can read one bound as
        // a number and not the other; a range compares both bounds one way, so it
        // falls back to text for both.
        if ((lower.numeric === undefined) !== (upper.numeric === undefined)) {
            lower = { ...lower, numeric: undefined };
            upper = { ...upper, numeric: undefined };
        }
        // Reversed bounds still describe the same inclusive interval.
        if (compare_compiled_filter_operand(
            upper.text,
            upper.numeric,
            lower,
        ) < 0) {
            const swapped = lower;
            lower = upper;
            upper = swapped;
        }
        const outside = entry.operator === 'notBetween';
        return {
            needsNumericKey: lower.numeric !== undefined
                || upper.numeric !== undefined,
            usesFilterIdentity: false,
            matches: (raw, numeric_key) => {
                if (raw === null) return false;
                const in_range =
                    compare_compiled_filter_operand(raw, numeric_key, lower) >= 0
                    && compare_compiled_filter_operand(raw, numeric_key, upper) <= 0;
                return outside ? !in_range : in_range;
            },
        };
    }

    if (
        numeric_column
        && is_numeric_comparison_operator(entry.operator)
        && numeric_operand_is_usable(raw_rhs, strict_numeric_operands)
    ) {
        const numeric_rhs = compile_numeric_filter_operand(
            raw_rhs,
            instrumentation,
        );
        const compare = numeric_comparison(entry.operator);
        return {
            needsNumericKey: true,
            usesFilterIdentity: false,
            matches: (raw, numeric_key) => raw !== null
                && compare(compare_numeric_sort_keys(
                    numeric_key!,
                    numeric_rhs,
                )),
        };
    }

    const compile_text_value = () => {
        const rhs = entry.caseSensitive
            ? raw_rhs
            : raw_rhs.toLocaleLowerCase();
        if (!entry.caseSensitive && instrumentation) {
            instrumentation.filterOperandCaseFolds =
                (instrumentation.filterOperandCaseFolds ?? 0) + 1;
        }
        const row_value = (raw: string | null): string | null => {
            if (raw === null || entry.caseSensitive) return raw;
            if (instrumentation) {
                instrumentation.filterRowCaseFolds =
                    (instrumentation.filterRowCaseFolds ?? 0) + 1;
            }
            return raw.toLocaleLowerCase();
        };
        return { rhs, row_value };
    };

    switch (entry.operator) {
        case 'contains': {
            const { rhs, row_value } = compile_text_value();
            return text_filter((raw) => row_value(raw)?.includes(rhs) ?? false);
        }
        case 'notContains': {
            const { rhs, row_value } = compile_text_value();
            return text_filter(
                (raw) => raw !== null && !row_value(raw)!.includes(rhs),
            );
        }
        case 'equals': {
            const { rhs, row_value } = compile_text_value();
            return text_filter((raw) => row_value(raw) === rhs);
        }
        case 'notEquals': {
            const { rhs, row_value } = compile_text_value();
            return text_filter(
                (raw) => raw !== null && row_value(raw) !== rhs,
            );
        }
        case 'startsWith': {
            const { rhs, row_value } = compile_text_value();
            return text_filter(
                (raw) => row_value(raw)?.startsWith(rhs) ?? false,
            );
        }
        case 'endsWith': {
            const { rhs, row_value } = compile_text_value();
            return text_filter((raw) => row_value(raw)?.endsWith(rhs) ?? false);
        }
        case 'greaterThan':
            return text_relational_filter(raw_rhs, (value) => value > 0);
        case 'greaterThanOrEqual':
            return text_relational_filter(raw_rhs, (value) => value >= 0);
        case 'lessThan':
            return text_relational_filter(raw_rhs, (value) => value < 0);
        case 'lessThanOrEqual':
            return text_relational_filter(raw_rhs, (value) => value <= 0);
        default: {
            const exhaustive: never = entry.operator;
            throw new Error(`Unhandled filter operator ${exhaustive}`);
        }
    }
}

type NumericComparisonOperator =
    | 'equals'
    | 'notEquals'
    | 'greaterThan'
    | 'greaterThanOrEqual'
    | 'lessThan'
    | 'lessThanOrEqual';

function numeric_comparison(
    operator: NumericComparisonOperator,
): (comparison: number) => boolean {
    switch (operator) {
        case 'equals': return (value) => value === 0;
        case 'notEquals': return (value) => value !== 0;
        case 'greaterThan': return (value) => value > 0;
        case 'greaterThanOrEqual': return (value) => value >= 0;
        case 'lessThan': return (value) => value < 0;
        case 'lessThanOrEqual': return (value) => value <= 0;
        default: {
            const exhaustive: never = operator;
            throw new Error(`Unhandled numeric filter operator ${exhaustive}`);
        }
    }
}

function is_numeric_comparison_operator(
    operator: FilterEntry['operator'],
): operator is NumericComparisonOperator {
    return operator === 'equals'
        || operator === 'notEquals'
        || operator === 'greaterThan'
        || operator === 'greaterThanOrEqual'
        || operator === 'lessThan'
        || operator === 'lessThanOrEqual';
}

function text_relational_filter(
    rhs: string,
    accepts: (comparison: number) => boolean,
): CompiledFilterPredicate {
    return text_filter(
        (raw) => raw !== null && accepts(COLLATOR.compare(raw, rhs)),
    );
}

function text_filter(
    matches: CompiledFilterPredicate['matches'],
): CompiledFilterPredicate {
    return { needsNumericKey: false, usesFilterIdentity: false, matches };
}

interface CompiledComparisonOperand {
    readonly text: string;
    readonly numeric: NumericSortKey | undefined;
}

function compile_comparison_operand(
    value: string,
    numeric_column: boolean,
    strict_numeric_operands: boolean,
    instrumentation?: TransformSortInstrumentation,
): CompiledComparisonOperand {
    if (
        numeric_column
        && numeric_operand_is_usable(value, strict_numeric_operands)
    ) {
        return {
            text: value,
            numeric: compile_numeric_filter_operand(value, instrumentation),
        };
    }
    return { text: value, numeric: undefined };
}

function compare_compiled_filter_operand(
    raw: string,
    numeric_key: NumericSortKey | undefined,
    operand: CompiledComparisonOperand,
): number {
    return operand.numeric
        ? compare_numeric_sort_keys(numeric_key!, operand.numeric)
        : COLLATOR.compare(raw, operand.text);
}

function numeric_operand_is_usable(
    value: string,
    strict: boolean,
): boolean {
    // Lenient still needs text: `Number(' ')` is 0, which would compare a blank
    // operand as zero.
    return strict
        ? numeric_operand_text(value)
        : value.trim() !== ''
            && (Number.isFinite(Number(value)) || stata_missing_rank(value) !== undefined);
}

function compile_numeric_filter_operand(
    value: string,
    instrumentation?: TransformSortInstrumentation,
): NumericSortKey {
    if (instrumentation) {
        instrumentation.numericFilterOperandKeyBuilds =
            (instrumentation.numericFilterOperandKeyBuilds ?? 0) + 1;
    }
    return build_numeric_sort_key(value);
}

function build_numeric_filter_row_key(
    raw: string,
    instrumentation?: TransformSortInstrumentation,
): NumericSortKey {
    if (instrumentation) {
        instrumentation.numericFilterRowKeyBuilds =
            (instrumentation.numericFilterRowKeyBuilds ?? 0) + 1;
    }
    return build_numeric_sort_key(raw);
}

export interface TransformedRowWindow {
    startRow: number;
    rows: (RenderedCell | null)[][];
    /** Canonical physical source row for each entry in rows. */
    sourceRows: number[];
}

export function transformed_window(
    source: DataSource,
    sheet_index: number,
    start_row: number,
    count: number,
    indices: Uint32Array | undefined,
): TransformedRowWindow {
    if (!indices) {
        const window = source.read_rows(sheet_index, start_row, count);
        const projected_rows = Uint32Array.from(
            { length: window.rows.length },
            (_, offset) => window.startRow + offset,
        );
        return {
            ...window,
            sourceRows: Array.from(
                read_source_row_indices(source, sheet_index, projected_rows),
            ),
        };
    }
    const start = Math.max(0, Math.min(start_row, indices.length));
    const end = Math.min(start + Math.max(0, count), indices.length);
    const logical_rows = indices.subarray(start, end);
    return {
        startRow: start,
        rows: read_source_rows_indexed(source, sheet_index, logical_rows).rows,
        sourceRows: Array.from(
            read_source_row_indices(source, sheet_index, logical_rows),
        ),
    };
}

/**
 * Which columns the permutation reads, bounds-checked. The membership rule itself
 * lives in `transform_read_columns` so the host and the webview cannot drift on
 * what "a column the displayed order depends on" means; the bounds check stays
 * here, because only the host holds the sheet's column count.
 */
function needed_columns(
    state: SheetTransformState,
    column_count: number,
): number[] {
    const columns = [...transform_read_columns(state)];
    for (const column of columns) validate_column(column, column_count);
    return columns;
}

function validate_column(col: number, count: number): void {
    if (!Number.isInteger(col) || col < 0 || col >= count) {
        throw new RangeError(`column index ${col} out of range`);
    }
}

interface ExactDecimal {
    readonly sign: -1 | 0 | 1;
    /** Significant decimal digits with leading and trailing zeroes removed. */
    readonly digits: string;
    /** Decimal digit count plus exponent, precomputed for hot comparisons. */
    readonly magnitude: bigint;
}

interface StataMissingSortKey {
    readonly stataMissingRank: number;
}

type NumericSortKey = ExactDecimal | StataMissingSortKey;

function parse_canonical_decimal(value: string): ExactDecimal | undefined {
    const match = /^([+-]?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
    if (!match) return undefined;
    if (!Number.isFinite(Number(value))) return undefined;

    const fraction = match[3] ?? '';
    let digits = `${match[2]}${fraction}`.replace(/^0+/, '');
    if (digits === '') {
        return {
            sign: 0,
            digits: '',
            magnitude: 0n,
        };
    }

    // An index scan, not /0+$/: that regex retries from every zero in an
    // inner run, so a long numeric-text cell made sorting quadratic.
    let significant = digits.length;
    while (digits.charCodeAt(significant - 1) === 0x30) significant -= 1;
    const trailing_zeroes = digits.length - significant;
    if (trailing_zeroes > 0) digits = digits.slice(0, -trailing_zeroes);
    const exponent = BigInt(match[4] ?? '0')
        - BigInt(fraction.length)
        + BigInt(trailing_zeroes);
    return {
        sign: match[1] === '-' ? -1 : 1,
        digits,
        magnitude: BigInt(digits.length) + exponent,
    };
}

function build_numeric_sort_key(value: string): NumericSortKey {
    const missing_rank = stata_missing_rank(value);
    if (missing_rank !== undefined) return { stataMissingRank: missing_rank };
    const exact = parse_canonical_decimal(value);
    if (exact) return exact;

    // Finite rawType:number cells may use non-canonical text such as `1.` or
    // `.5`. Canonicalize their actual IEEE-754 value once so every key shares
    // the same exact, transitive comparison domain.
    return parse_canonical_decimal(String(Number(value)))!;
}

function compare_numeric_sort_keys(a: NumericSortKey, b: NumericSortKey): number {
    const a_missing = 'stataMissingRank' in a;
    const b_missing = 'stataMissingRank' in b;
    if (a_missing || b_missing) {
        if (a_missing && b_missing) return a.stataMissingRank - b.stataMissingRank;
        return a_missing ? 1 : -1;
    }
    return compare_exact_decimals(a, b);
}

function compare_exact_decimals(a: ExactDecimal, b: ExactDecimal): number {
    if (a.sign !== b.sign) return a.sign < b.sign ? -1 : 1;
    if (a.sign === 0) return 0;

    const magnitude = compare_decimal_magnitudes(a, b);
    return a.sign === 1 ? magnitude : -magnitude;
}

function compare_decimal_magnitudes(a: ExactDecimal, b: ExactDecimal): number {
    if (a.magnitude !== b.magnitude) {
        return a.magnitude < b.magnitude ? -1 : 1;
    }

    const length = Math.max(a.digits.length, b.digits.length);
    for (let index = 0; index < length; index++) {
        const a_digit = a.digits.charCodeAt(index) || 48;
        const b_digit = b.digits.charCodeAt(index) || 48;
        if (a_digit !== b_digit) return a_digit < b_digit ? -1 : 1;
    }
    return 0;
}

function validate_filter_operands(
    filters: readonly FilterEntry[],
    numeric_column: boolean,
): void {
    if (!numeric_column) return;
    for (const entry of filters) {
        if (!NUMERIC_FILTER_OPERATORS.has(entry.operator)) continue;
        if (!numeric_operand_text(entry.value)) {
            throw new InvalidNumericFilterOperandError(
                entry.id,
                entry.operator,
                'value',
            );
        }
        if (
            is_range_filter_operator(entry.operator)
            && !numeric_operand_text(entry.secondValue)
        ) {
            throw new InvalidNumericFilterOperandError(
                entry.id,
                entry.operator,
                'secondValue',
            );
        }
    }
}

function numeric_operand_text(value: string | undefined): boolean {
    return value !== undefined
        && (
            stata_missing_rank(value) !== undefined
            || (value.trim() !== '' && Number.isFinite(Number(value)))
        );
}

async function cooperative_stable_sort(
    rows: Uint32Array,
    compare: (a: number, b: number) => number,
    is_cancelled: () => boolean,
    instrumentation?: TransformSortInstrumentation,
): Promise<Uint32Array> {
    if (rows.length < 2) {
        await cancellation_checkpoint(is_cancelled);
        return rows;
    }

    // Native sort remains useful for small bounded runs. Global ordering is then
    // produced by cooperative merge passes, avoiding one monolithic event-loop
    // block for a large sheet.
    for (let start = 0; start < rows.length; start += SORT_CHUNK_ROWS) {
        const end = Math.min(start + SORT_CHUNK_ROWS, rows.length);
        rows.subarray(start, end).sort(compare);
        await cancellation_checkpoint(is_cancelled);
    }

    if (rows.length <= SORT_CHUNK_ROWS) return rows;

    let source = rows;
    const scratch = allocate_index_buffer(rows.length, instrumentation);
    let target = scratch;
    let returned_buffer = false;
    try {
        for (
            let width = SORT_CHUNK_ROWS;
            width < rows.length;
            width *= 2
        ) {
            let operations = 0;
            for (let left = 0; left < rows.length; left += width * 2) {
                const middle = Math.min(left + width, rows.length);
                const right = Math.min(left + width * 2, rows.length);
                let a = left;
                let b = middle;
                let out = left;
                while (a < middle && b < right) {
                    target[out++] = compare(source[a], source[b]) <= 0
                        ? source[a++]
                        : source[b++];
                    operations += 1;
                    if (operations >= SORT_OPERATIONS_PER_CHECKPOINT) {
                        operations = 0;
                        await cancellation_checkpoint(is_cancelled);
                    }
                }
                while (a < middle) {
                    target[out++] = source[a++];
                    operations += 1;
                    if (operations >= SORT_OPERATIONS_PER_CHECKPOINT) {
                        operations = 0;
                        await cancellation_checkpoint(is_cancelled);
                    }
                }
                while (b < right) {
                    target[out++] = source[b++];
                    operations += 1;
                    if (operations >= SORT_OPERATIONS_PER_CHECKPOINT) {
                        operations = 0;
                        await cancellation_checkpoint(is_cancelled);
                    }
                }
            }
            if (operations > 0) await cancellation_checkpoint(is_cancelled);
            [source, target] = [target, source];
        }

        // The caller adopts the buffer containing the last merge pass. Logically
        // release the other buffer immediately; no final full-size copy is needed.
        release_index_buffer(target, instrumentation);
        returned_buffer = true;
        return source;
    } finally {
        if (!returned_buffer) {
            // On cancellation/comparator failure, the caller still owns `rows`.
            release_index_buffer(scratch, instrumentation);
        }
    }
}

function allocate_index_buffer(
    length: number,
    instrumentation?: TransformSortInstrumentation,
): Uint32Array {
    const result = new Uint32Array(length);
    if (instrumentation) {
        const bytes = result.byteLength;
        instrumentation.indexBufferAllocations =
            (instrumentation.indexBufferAllocations ?? 0) + 1;
        instrumentation.indexBufferCount =
            (instrumentation.indexBufferCount ?? 0) + 1;
        instrumentation.indexBufferBytes =
            (instrumentation.indexBufferBytes ?? 0) + bytes;
        instrumentation.peakIndexBufferCount = Math.max(
            instrumentation.peakIndexBufferCount ?? 0,
            instrumentation.indexBufferCount,
        );
        instrumentation.peakIndexBufferBytes = Math.max(
            instrumentation.peakIndexBufferBytes ?? 0,
            instrumentation.indexBufferBytes,
        );
    }
    return result;
}

function allocate_survivor_mask(
    length: number,
    instrumentation?: TransformSortInstrumentation,
): Uint8Array {
    const result = new Uint8Array(length);
    if (instrumentation) {
        instrumentation.survivorMaskBytes =
            (instrumentation.survivorMaskBytes ?? 0) + result.byteLength;
        instrumentation.peakSurvivorMaskBytes = Math.max(
            instrumentation.peakSurvivorMaskBytes ?? 0,
            instrumentation.survivorMaskBytes,
        );
    }
    return result;
}

function release_survivor_mask(
    mask: Uint8Array,
    instrumentation?: TransformSortInstrumentation,
): void {
    if (!instrumentation) return;
    instrumentation.survivorMaskBytes =
        (instrumentation.survivorMaskBytes ?? 0) - mask.byteLength;
}

function release_index_buffer(
    buffer: Uint32Array,
    instrumentation?: TransformSortInstrumentation,
): void {
    if (!instrumentation) return;
    instrumentation.indexBufferReleases =
        (instrumentation.indexBufferReleases ?? 0) + 1;
    instrumentation.indexBufferCount =
        (instrumentation.indexBufferCount ?? 0) - 1;
    instrumentation.indexBufferBytes =
        (instrumentation.indexBufferBytes ?? 0) - buffer.byteLength;
}

async function cancellation_checkpoint(
    is_cancelled: () => boolean,
): Promise<void> {
    if (is_cancelled()) throw cancelled_error();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (is_cancelled()) throw cancelled_error();
}

function cancelled_error(): Error {
    const error = new Error('Transform cancelled');
    error.name = 'AbortError';
    return error;
}
