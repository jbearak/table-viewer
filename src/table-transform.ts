import type { DataSource, RawCell, RenderedCell } from './data-source/interface';
import {
    read_source_row_indices,
    read_source_rows_indexed,
} from './data-source/interface';
import {
    acquire_column_analysis,
    with_cell_overrides,
    type ColumnAnalysis,
    type ColumnAnalysisCache,
    type ColumnNeed,
    type ColumnOrder,
    type ColumnValues,
    type ValueRanks,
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
    infinite_number,
    filter_value,
    raw_value,
    stata_missing_rank,
} from './transform-values';
import {
    cancellation_checkpoint,
    in_runs,
    take_turn,
    throw_if_cancelled,
} from './work-slices';

const ROW_MAPPINGS_PER_CHECKPOINT = 4096;
const FILTER_ROWS_PER_CHECKPOINT = 1000;
const SORT_KEY_BUILDS_PER_CHECKPOINT = 4096;
const SORT_CHUNK_ROWS = 512;
const SORT_OPERATIONS_PER_CHECKPOINT = 4096;
/** Each may be compared with a dozen or more of the ranks already made. */
const RANKED_VALUES_PER_CHECKPOINT = 512;
/** Steps over row and rank numbers alone, a few nanoseconds each. */
const RANK_STEPS_PER_CHECKPOINT = 65_536;
const MAX_RADIX_BITS = 16;
/** A decimal spelled in this many characters or fewer has at most this many digits. */
const EXACT_IN_DOUBLE_LENGTH = 15;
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
    /** Column values ranked so far, whether read as numbers or text. */
    rankedValues?: number;
    /** Values read as sort numbers, one per value a surviving row holds. */
    numericSortKeyBuilds: number;
    numericSortComparisons: number;
    /** Exact keys built because two values rounded to one double. */
    exactSortKeyBuilds?: number;
    /** Exact numeric RHS keys built while compiling predicates for a request. */
    numericFilterOperandKeyBuilds?: number;
    /** Case folds performed on insensitive text RHS operands. */
    filterOperandCaseFolds?: number;
    /** Case folds performed on column values while evaluating text predicates. */
    filterRowCaseFolds?: number;
    /** Column values read as numbers while evaluating numeric predicates. */
    numericFilterRowKeyBuilds?: number;
    /** Slots in request-local numeric-key arrays. */
    numericSortKeySlots?: number;
    peakNumericSortKeySlots?: number;
    /** Rows of the columns the active request holds; not what the cache holds. */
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
    // Even the smallest sheet takes a turn, so a newer request sent right
    // behind this one replaces it before it reads anything.
    await take_turn(is_cancelled);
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
            const projected_rows = new Uint32Array(ROW_MAPPINGS_PER_CHECKPOINT);
            for (let start = 0; start < sheet.rowCount; start += ROW_MAPPINGS_PER_CHECKPOINT) {
                const count = Math.min(
                    ROW_MAPPINGS_PER_CHECKPOINT,
                    sheet.rowCount - start,
                );
                for (let offset = 0; offset < count; offset++) {
                    projected_rows[offset] = start + offset;
                }
                const source_rows = read_source_row_indices(
                    source,
                    sheet_index,
                    projected_rows.subarray(0, count),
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
                const saved = await acquire_transform_column(
                    source,
                    sheet_index,
                    column_index,
                    sheet.rowCount,
                    filters.some(filter_uses_identity) ? 'identities' : 'texts',
                    column_cache,
                    is_cancelled,
                    sort_instrumentation,
                );
                try {
                    // Operands are checked against the saved column, as a restore or a
                    // replay will check them, so a rule unsaved values let in is not
                    // one those refuse. The unsaved values only decide which rows match.
                    if (overrides !== undefined) {
                        validate_filter_operands(filters, saved.columnKind === 'numeric');
                    }
                    const column = overrides === undefined
                        ? saved
                        : await with_cell_overrides(saved, overrides, is_cancelled);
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
                    // One answer per value, by row code: the first surviving
                    // row that holds a value asks for the rest.
                    const verdicts = new Uint8Array(column.valueKinds.length + 1);
                    let group_survivors = 0;
                    for (let row = 0; row < sheet.rowCount; row++) {
                        if (first_group || survivor_mask[row] === 1) {
                            const code = column.codes[row];
                            if (verdicts[code] === UNDECIDED) {
                                verdicts[code] = code_matches(
                                    column, code, compiled, sort_instrumentation,
                                ) ? KEPT : FILTERED_OUT;
                            }
                            const matches = verdicts[code] === KEPT;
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
                    release_transform_column(saved, sort_instrumentation);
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
            const { colIndex, direction } = state.sort[key_index];
            const { codes, ranks } = await rank_column(
                source,
                sheet_index,
                colIndex,
                sheet.rowCount,
                survivors,
                cell_overrides?.get(colIndex),
                column_cache,
                is_cancelled,
                sort_instrumentation,
            );
            survivors = await sort_by_rank(
                survivors, codes, ranks, direction, is_cancelled, sort_instrumentation,
            );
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

/** What a filter group answers for one value, while its rows are read. */
const UNDECIDED = 0;
const KEPT = 1;
const FILTERED_OUT = 2;

/** Whether every predicate keeps the rows that hold the value of `code`. */
function code_matches(
    column: ColumnValues,
    code: number,
    compiled: CompiledFilterGroup,
    instrumentation?: TransformSortInstrumentation,
): boolean {
    const raw = code === 0 ? null : column.texts!.at(code - 1);
    const identity = code === 0 ? null : column.identities?.get(code - 1) ?? raw;
    let number: ComparedNumber | undefined;
    for (const predicate of compiled.predicates) {
        if (raw !== null && predicate.needsNumber && number === undefined) {
            number = read_filter_row_number(raw, instrumentation);
        }
        if (!predicate.matches(predicate.usesFilterIdentity ? identity : raw, number)) {
            return false;
        }
    }
    return true;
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
    column: ColumnValues,
    filters: readonly FilterEntry[],
    is_cancelled: () => boolean,
): Promise<ReadonlySet<string>> {
    if (column.identities === undefined) return new Set();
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

    const present = new Set<string>();
    for (let row = 0; row < column.codes.length; row++) {
        const code = column.codes[row];
        const identity = code === 0
            ? null
            : column.identities.get(code - 1) ?? column.texts!.at(code - 1);
        if (identity !== null && candidates.has(identity)) {
            present.add(identity);
            if (present.size === candidates.size) return present;
        }
        if ((row + 1) % FILTER_ROWS_PER_CHECKPOINT === 0) {
            await cancellation_checkpoint(is_cancelled);
        }
    }
    if (column.codes.length % FILTER_ROWS_PER_CHECKPOINT !== 0) {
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
    need: ColumnNeed,
    column_cache: TransformColumnCache | undefined,
    is_cancelled: () => boolean,
    instrumentation?: TransformSortInstrumentation,
): Promise<ColumnAnalysis> {
    const column = await acquire_column_analysis(
        source,
        sheet_index,
        column_index,
        row_count,
        need,
        column_cache,
        is_cancelled,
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
        (instrumentation.transformColumnValueSlots ?? 0) + column.codes.length;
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
        (instrumentation.transformColumnValueSlots ?? 0) - column.codes.length;
}

const NO_VALUES = new Uint32Array(0);
/** A column in which no surviving row holds a value. */
const NO_RANKS: ValueRanks = { ranks: NO_VALUES, count: 0 };

/**
 * The ranks a sort orders `rows` by. What it ranks of the saved column it
 * keeps in the cache, so the next sort of the column finds it done; `overrides`
 * are ranked among those for this sort alone.
 */
async function rank_column(
    source: DataSource,
    sheet_index: number,
    column_index: number,
    row_count: number,
    rows: Uint32Array,
    overrides: ReadonlyMap<number, RawCell | null> | undefined,
    column_cache: TransformColumnCache | undefined,
    is_cancelled: () => boolean,
    instrumentation?: TransformSortInstrumentation,
): Promise<{ readonly codes: Uint32Array; readonly ranks: ValueRanks }> {
    let saved = await acquire_transform_column(
        source,
        sheet_index,
        column_index,
        row_count,
        overrides === undefined ? 'codes' : 'texts',
        column_cache,
        is_cancelled,
        instrumentation,
    );
    try {
        const unsaved = overrides === undefined
            ? undefined
            : await with_cell_overrides(saved, overrides, is_cancelled);
        // One unsaved text in a number column sorts the whole column as text.
        const order = (unsaved ?? saved).columnKind === 'numeric' ? 'number' : 'text';
        // Only values the rows still hold: a text that an unsaved number replaced
        // has no place among numbers. The unsaved values are numbered last.
        const unranked = await unranked_values(unsaved ?? saved, order, rows, is_cancelled);
        let saved_end = unranked.length;
        while (saved_end > 0 && unranked[saved_end - 1] >= saved.valueKinds.length) saved_end -= 1;
        if (saved_end > 0) {
            if (saved.texts === undefined) {
                const reread = await acquire_column_analysis(
                    source, sheet_index, column_index, row_count, 'texts', column_cache, is_cancelled,
                );
                // Its own ranks may be fewer: the cache can drop the column meanwhile.
                saved = { ...reread, ranks: saved.ranks };
            }
            const ranks = await rank_values(
                saved, order, unranked.subarray(0, saved_end), is_cancelled, instrumentation,
            );
            saved = { ...saved, ranks: { ...saved.ranks, [order]: ranks } };
            throw_if_cancelled(is_cancelled);
            column_cache?.set(sheet_index, column_index, saved);
        }
        const saved_ranks = saved.ranks[order] ?? NO_RANKS;
        if (unsaved === undefined) return { codes: saved.codes, ranks: saved_ranks };

        const column = { ...unsaved, ranks: saved.ranks };
        const new_values = unranked.subarray(saved_end);
        return {
            codes: column.codes,
            ranks: new_values.length === 0
                ? saved_ranks
                : await rank_values(column, order, new_values, is_cancelled, instrumentation),
        };
    } finally {
        release_transform_column(saved, instrumentation);
    }
}

/** The values that `rows` hold and `column` has not ranked yet, ascending. */
async function unranked_values(
    column: ColumnValues,
    order: ColumnOrder,
    rows: Uint32Array,
    is_cancelled: () => boolean,
): Promise<Uint32Array> {
    const { codes, valueKinds } = column;
    const ranks = column.ranks[order]?.ranks;
    const wanted = new Uint8Array(valueKinds.length);
    let count = 0;
    await in_runs(rows.length, RANK_STEPS_PER_CHECKPOINT, is_cancelled, (start, end) => {
        for (let position = start; position < end; position++) {
            const code = codes[rows[position]];
            // Past the end of `ranks` come the unsaved values, which none cover.
            if (code === 0 || wanted[code - 1] === 1 || ranks?.[code - 1]) continue;
            wanted[code - 1] = 1;
            count += 1;
        }
    });
    if (count === 0) return NO_VALUES;
    const values = new Uint32Array(count);
    let position = 0;
    await in_runs(wanted.length, RANK_STEPS_PER_CHECKPOINT, is_cancelled, (start, end) => {
        for (let value = start; value < end; value++) {
            if (wanted[value] === 1) values[position++] = value;
        }
    });
    return values;
}

/**
 * The column's ranks with `values` ranked too. Only they are sorted: their
 * places among the ranks already made are then searched for, so a filter that
 * lets a few more rows through costs a few comparisons.
 */
async function rank_values(
    column: ColumnValues,
    order: ColumnOrder,
    values: Uint32Array,
    is_cancelled: () => boolean,
    instrumentation?: TransformSortInstrumentation,
): Promise<ValueRanks> {
    const texts = column.texts!;
    const known = column.ranks[order];
    let doubles: Float64Array | undefined;
    // Sorted by position in `values`, so what a comparison reads is dense.
    let sorted: Uint32Array | undefined;
    try {
        let compare: (a: number, b: number) => number;
        if (order === 'number') {
            doubles = allocate_sort_numbers(values.length, instrumentation);
            const numbers = doubles;
            await in_runs(values.length, SORT_KEY_BUILDS_PER_CHECKPOINT, is_cancelled, (start, end) => {
                for (let position = start; position < end; position++) {
                    numbers[position] = sort_number(texts.at(values[position]));
                }
                if (instrumentation) instrumentation.numericSortKeyBuilds += end - start;
            });
            compare = number_comparer(numbers, (position) => texts.at(values[position]), instrumentation);
        } else {
            const spellings = new Array<string>(values.length);
            await in_runs(values.length, SORT_KEY_BUILDS_PER_CHECKPOINT, is_cancelled, (start, end) => {
                for (let position = start; position < end; position++) {
                    spellings[position] = texts.at(values[position]);
                }
            });
            compare = (a, b) => COLLATOR.compare(spellings[a], spellings[b]);
        }
        const positions = sorted = allocate_index_buffer(values.length, instrumentation);
        await in_runs(values.length, RANK_STEPS_PER_CHECKPOINT, is_cancelled, (start, end) => {
            for (let position = start; position < end; position++) positions[position] = position;
        });
        const ascending = sorted = await cooperative_stable_sort(
            positions, compare, is_cancelled, instrumentation,
        );

        const ranks = new Uint32Array(column.valueKinds.length);
        let count = 0;
        const known_values = known && await value_of_each_rank(known, is_cancelled);
        // Known rank -> its rank among the new values.
        const moved = new Uint32Array((known?.count ?? 0) + 1);
        let next_known = 1;
        const move_known_before = (end: number) => {
            while (next_known < end) moved[next_known++] = ++count;
        };
        await in_runs(ascending.length, RANKED_VALUES_PER_CHECKPOINT, is_cancelled, (start, end) => {
            for (let position = start; position < end; position++) {
                if (position === 0 || compare(ascending[position - 1], ascending[position]) !== 0) {
                    let shares_known_rank = false;
                    if (known !== undefined && known_values !== undefined) {
                        const raw = texts.at(values[ascending[position]]);
                        const compare_known = (rank: number) => compare_spellings(
                            order, texts.at(known_values[rank]), raw,
                        );
                        const place = first_rank_not_below(next_known, known.count, compare_known);
                        move_known_before(place);
                        shares_known_rank = place <= known.count && compare_known(place) === 0;
                        if (shares_known_rank) move_known_before(place + 1);
                    }
                    if (!shares_known_rank) count += 1;
                }
                ranks[values[ascending[position]]] = count;
            }
        });
        if (known !== undefined) {
            move_known_before(known.count + 1);
            await in_runs(known.ranks.length, RANK_STEPS_PER_CHECKPOINT, is_cancelled, (start, end) => {
                for (let value = start; value < end; value++) {
                    if (known.ranks[value] !== 0) ranks[value] = moved[known.ranks[value]];
                }
            });
        }
        if (instrumentation) {
            instrumentation.rankedValues = (instrumentation.rankedValues ?? 0) + values.length;
        }
        return { ranks, count };
    } finally {
        if (sorted) release_index_buffer(sorted, instrumentation);
        if (doubles) release_sort_numbers(doubles, instrumentation);
    }
}

/** Rank -> one value that has it. */
async function value_of_each_rank(
    { ranks, count }: ValueRanks,
    is_cancelled: () => boolean,
): Promise<Uint32Array> {
    const values = new Uint32Array(count + 1);
    await in_runs(ranks.length, RANK_STEPS_PER_CHECKPOINT, is_cancelled, (start, end) => {
        for (let value = start; value < end; value++) values[ranks[value]] = value;
    });
    return values;
}

/**
 * The first rank from `from` to `last` that does not compare below, or
 * `last + 1`. The step doubles from `from`, so ranking many values in turn
 * costs no more than one pass over the ranks.
 */
function first_rank_not_below(
    from: number,
    last: number,
    compare: (rank: number) => number,
): number {
    let low = from;
    let high = from;
    for (let step = 1; high <= last && compare(high) < 0; step *= 2) {
        low = high + 1;
        high += step;
    }
    high = Math.min(high, last + 1);
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (compare(middle) < 0) low = middle + 1;
        else high = middle;
    }
    return low;
}

/**
 * Order `rows` by the ranks of the values they hold, equal ranks keeping their
 * order and missing cells last in either direction. It is a radix sort, so a
 * million rows take a few passes over whole numbers.
 */
async function sort_by_rank(
    rows: Uint32Array,
    codes: Uint32Array,
    { ranks, count }: ValueRanks,
    direction: SortDirection,
    is_cancelled: () => boolean,
    instrumentation?: TransformSortInstrumentation,
): Promise<Uint32Array> {
    const missing = count + 1;
    const bits = 32 - Math.clz32(missing);
    const passes = Math.ceil(bits / MAX_RADIX_BITS);
    const digit_bits = Math.ceil(bits / passes);
    const digit_mask = (1 << digit_bits) - 1;
    let source = rows;
    let target: Uint32Array | undefined;
    try {
        target = allocate_index_buffer(rows.length, instrumentation);
        for (let pass = 0; pass < passes; pass++) {
            const from = source;
            const to: Uint32Array = target;
            const shift = pass * digit_bits;
            const digit_of = (row: number): number => {
                const code = codes[row];
                const key = code === 0
                    ? missing
                    : direction === 'asc' ? ranks[code - 1] : missing - ranks[code - 1];
                return (key >>> shift) & digit_mask;
            };
            const next = new Uint32Array(digit_mask + 2);
            await in_runs(from.length, RANK_STEPS_PER_CHECKPOINT, is_cancelled, (start, end) => {
                for (let position = start; position < end; position++) {
                    next[digit_of(from[position]) + 1] += 1;
                }
            });
            for (let digit = 1; digit < next.length; digit++) next[digit] += next[digit - 1];
            await in_runs(from.length, RANK_STEPS_PER_CHECKPOINT, is_cancelled, (start, end) => {
                for (let position = start; position < end; position++) {
                    const row = from[position];
                    to[next[digit_of(row)]++] = row;
                }
            });
            [source, target] = [to, from];
        }
        // The caller adopts the buffer the last pass filled, and gave up `rows`.
        release_index_buffer(target, instrumentation);
        target = undefined;
        return source;
    } finally {
        // On cancellation the caller still owns `rows`.
        if (target) release_index_buffer(target === rows ? source : target, instrumentation);
    }
}

/**
 * A number's text and the double it rounds to, which settles nearly every
 * comparison: rounding never puts two values in the wrong order, it can only
 * make them equal (see {@link same_number}). A Stata missing value is Infinity,
 * which the exact keys put after an infinite number.
 */
interface ComparedNumber {
    readonly raw: string;
    readonly double: number;
    /** Built the first time a tie needs it. */
    exact?: NumericSortKey;
}

function sort_number(raw: string): number {
    return stata_missing_rank(raw) === undefined ? infinite_number(raw) ?? Number(raw) : Infinity;
}

/**
 * Whether two values that round to the same `double` are equal without a look
 * at their exact digits. Different decimals of up to 15 significant digits
 * never round alike, so two short spellings that do (`1` and `1.0`) are equal.
 * Longer ones (`9007199254740992` and `9007199254740993`), exponents, and
 * Stata's missing values are compared exactly.
 */
function same_number(double: number, a_raw: string, b_raw: string): boolean {
    return a_raw === b_raw || (
        double !== Infinity && is_short_plain_decimal(a_raw) && is_short_plain_decimal(b_raw)
    );
}

function is_short_plain_decimal(raw: string): boolean {
    return raw.length <= EXACT_IN_DOUBLE_LENGTH && !raw.includes('e') && !raw.includes('E');
}

function compare_numbers(a: ComparedNumber, b: ComparedNumber): number {
    if (a.double < b.double) return -1;
    if (a.double > b.double) return 1;
    if (same_number(a.double, a.raw, b.raw)) return 0;
    a.exact ??= build_numeric_sort_key(a.raw);
    b.exact ??= build_numeric_sort_key(b.raw);
    return compare_numeric_sort_keys(a.exact, b.exact);
}

/** {@link compare_numbers} over a dense array of doubles, for a sort. */
function number_comparer(
    doubles: Float64Array,
    raw_at: (position: number) => string,
    instrumentation?: TransformSortInstrumentation,
): (a: number, b: number) => number {
    let exact: (NumericSortKey | undefined)[] | undefined;
    const exact_at = (position: number, raw: string): NumericSortKey => {
        exact ??= new Array<NumericSortKey | undefined>(doubles.length);
        const known = exact[position];
        if (known !== undefined) return known;
        if (instrumentation) {
            instrumentation.exactSortKeyBuilds = (instrumentation.exactSortKeyBuilds ?? 0) + 1;
        }
        return exact[position] = build_numeric_sort_key(raw);
    };
    return (a, b) => {
        if (instrumentation) instrumentation.numericSortComparisons += 1;
        if (doubles[a] < doubles[b]) return -1;
        if (doubles[a] > doubles[b]) return 1;
        const a_raw = raw_at(a);
        const b_raw = raw_at(b);
        return same_number(doubles[a], a_raw, b_raw)
            ? 0
            : compare_numeric_sort_keys(exact_at(a, a_raw), exact_at(b, b_raw));
    };
}

function compare_spellings(order: ColumnOrder, a: string, b: string): number {
    return order === 'text'
        ? COLLATOR.compare(a, b)
        : compare_numbers({ raw: a, double: sort_number(a) }, { raw: b, double: sort_number(b) });
}

function allocate_sort_numbers(
    length: number,
    instrumentation?: TransformSortInstrumentation,
): Float64Array {
    if (instrumentation) {
        instrumentation.numericSortKeySlots = (instrumentation.numericSortKeySlots ?? 0) + length;
        instrumentation.peakNumericSortKeySlots = Math.max(
            instrumentation.peakNumericSortKeySlots ?? 0,
            instrumentation.numericSortKeySlots,
        );
    }
    return new Float64Array(length);
}

function release_sort_numbers(
    numbers: Float64Array,
    instrumentation?: TransformSortInstrumentation,
): void {
    if (!instrumentation) return;
    instrumentation.numericSortKeySlots = (instrumentation.numericSortKeySlots ?? 0) - numbers.length;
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
    const number = raw !== null && predicate.needsNumber
        ? read_filter_row_number(raw)
        : undefined;
    return predicate.matches(
        predicate.usesFilterIdentity ? identity : raw,
        number,
    );
}

interface CompiledFilterPredicate {
    readonly needsNumber: boolean;
    readonly usesFilterIdentity: boolean;
    readonly matches: (
        raw: string | null,
        number: ComparedNumber | undefined,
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
            needsNumber: false,
            usesFilterIdentity: false,
            matches: (raw) => raw === null,
        };
    }
    if (entry.operator === 'isNotEmpty') {
        // Sight's correction to Raven's stale include-missing bug.
        return {
            needsNumber: false,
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
            needsNumber: false,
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
            needsNumber: lower.numeric !== undefined
                || upper.numeric !== undefined,
            usesFilterIdentity: false,
            matches: (raw, number) => {
                if (raw === null) return false;
                const in_range =
                    compare_compiled_filter_operand(raw, number, lower) >= 0
                    && compare_compiled_filter_operand(raw, number, upper) <= 0;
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
            needsNumber: true,
            usesFilterIdentity: false,
            matches: (raw, number) => raw !== null
                && compare(compare_numbers(number!, numeric_rhs)),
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
    return { needsNumber: false, usesFilterIdentity: false, matches };
}

interface CompiledComparisonOperand {
    readonly text: string;
    readonly numeric: ComparedNumber | undefined;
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
    number: ComparedNumber | undefined,
    operand: CompiledComparisonOperand,
): number {
    return operand.numeric
        ? compare_numbers(number!, operand.numeric)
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
            && (Number.isFinite(Number(value))
                || stata_missing_rank(value) !== undefined
                || infinite_number(value) !== undefined);
}

function compile_numeric_filter_operand(
    value: string,
    instrumentation?: TransformSortInstrumentation,
): ComparedNumber {
    if (instrumentation) {
        instrumentation.numericFilterOperandKeyBuilds =
            (instrumentation.numericFilterOperandKeyBuilds ?? 0) + 1;
    }
    return { raw: value, double: sort_number(value) };
}

function read_filter_row_number(
    raw: string,
    instrumentation?: TransformSortInstrumentation,
): ComparedNumber {
    if (instrumentation) {
        instrumentation.numericFilterRowKeyBuilds =
            (instrumentation.numericFilterRowKeyBuilds ?? 0) + 1;
    }
    return { raw, double: sort_number(raw) };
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

/** More digits than any double has before its decimal point. */
const INFINITE_MAGNITUDE = 1_000_000n;

function build_numeric_sort_key(value: string): NumericSortKey {
    const missing_rank = stata_missing_rank(value);
    if (missing_rank !== undefined) return { stataMissingRank: missing_rank };
    const infinite = infinite_number(value);
    if (infinite !== undefined) return { sign: infinite > 0 ? 1 : -1, digits: '1', magnitude: INFINITE_MAGNITUDE };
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
            || infinite_number(value) !== undefined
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
