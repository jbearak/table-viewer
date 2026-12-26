import { Buffer } from 'node:buffer';
import {
    DEFERRED_FILTER_IDENTITY,
    type DataSource,
    type RawCell,
} from './data-source/interface';
import {
    read_source_raw_columns_async,
    source_row_projection_signature,
} from './data-source/interface';
import { TextPool } from './text-pool';
import type { FilterColumnKind } from './types';
import {
    FILTER_DISTINCT_VALUE_BYTE_LIMIT,
    FILTER_DISTINCT_VALUE_LIMIT,
} from './types';
import {
    cell_can_be_numeric,
    filter_value,
    peek_filter_value,
    raw_value,
    resolve_filter_value,
} from './transform-values';
import { cancellation_checkpoint, in_runs, throw_if_cancelled } from './work-slices';

const SCAN_ROWS_PER_CHECKPOINT = 128;
const CODE_ROWS_PER_CHECKPOINT = 65_536;
/** Once this many values were seen, half of them new, repeats are too few to look for. */
const MOSTLY_DISTINCT_VALUES = 32_768;
/** Repeats are not looked for past this many values. V8 has no room for 16.7 million in a map. */
const MAX_KNOWN_VALUES = 1_048_576;
const STRING_OVERHEAD_BYTES = 64;
/**
 * What the strings a column scan keeps may hold, as the source counts them
 * (two bytes a character, as JavaScript holds text): 2 GiB, or 1 GiB of
 * text. A source that knows a column's size before reading it (Parquet, by
 * its footer) is refused past this rather than decoded, so a small,
 * well-compressed file cannot make a sort or filter hold gigabytes.
 */
export const COLUMN_SCAN_BYTE_LIMIT = 2 * 1024 * 1024 * 1024;

export interface ColumnAnalysisDistinctEntry {
    readonly value: string | null;
    readonly rawValue: string | null;
}

export type ColumnAnalysisDistinct =
    | {
        readonly exceeded: false;
        readonly entries: readonly ColumnAnalysisDistinctEntry[];
        readonly serializedByteCount: number;
    }
    | { readonly exceeded: true };

/** What a value is, as {@link ColumnValues.valueKinds} holds it. */
const TEXT_VALUE = 0;
const ORDERED_TEXT_VALUE = 1;
const NUMBER_VALUE = 2;
/** A number the numeric summary leaves out: a Stata missing value, or an unsafe integer. */
const UNCOUNTED_NUMBER_VALUE = 3;

/** The two ways a sort compares a column's values. */
export type ColumnOrder = 'number' | 'text';

/** Where the values sorted so far come in one {@link ColumnOrder}, ascending. */
export interface ValueRanks {
    /** Value -> its place from 1, shared by values that compare equal; 0 if not ranked yet. */
    readonly ranks: Uint32Array;
    /** The highest rank given. */
    readonly count: number;
}

/**
 * One column as a sort or filter reads it. The values are numbered from 0 in
 * the order rows first hold them, and each row keeps only its value's number,
 * so a filter asks once per value and a sort only orders ranks. A column of
 * mostly distinct values, or of very many, gives each further row its own, so
 * two values may be spelled alike.
 */
export interface ColumnValues {
    /** Row -> its value's number plus 1; 0 for a missing cell. */
    readonly codes: Uint32Array;
    readonly valueKinds: Uint8Array;
    /** Value -> its raw text. Absent once the cache drops it. */
    readonly texts?: { at(value: number): string };
    /** Value -> exact identity, for the values whose raw text is only a preview of it. */
    readonly identities?: ReadonlyMap<number, string>;
    readonly columnKind: FilterColumnKind;
    readonly ranks: { readonly [order in ColumnOrder]?: ValueRanks };
}

export interface ColumnAnalysis extends ColumnValues {
    readonly texts?: TextPool;
    /** Whether `identities` lists every value that needs one, as a checklist filter requires. */
    readonly filterIdentityComplete: boolean;
    readonly numericSummary?: {
        readonly min: number;
        readonly max: number;
        readonly count: number;
    };
    readonly distinct: ColumnAnalysisDistinct;
    /** The source's row projection when it was read (see `source_row_projection_signature`). */
    readonly rowProjection: string | undefined;
}

/**
 * What a caller reads of a column: its row codes and any ranks already made,
 * the values' text too, or their exact identities as well.
 */
export type ColumnNeed = 'codes' | 'texts' | 'identities';

export interface ColumnAnalysisCache {
    get(sheet_index: number, column_index: number): ColumnAnalysis | undefined;
    set(sheet_index: number, column_index: number, analysis: ColumnAnalysis): void;
}

/** The bytes an analysis holds. */
export function column_analysis_bytes(analysis: ColumnAnalysis): number {
    return analysis.codes.byteLength
        + analysis.valueKinds.byteLength
        + (analysis.distinct.exceeded
            ? 0
            : analysis.distinct.entries.length * STRING_OVERHEAD_BYTES
                + analysis.distinct.serializedByteCount * 2)
        + column_text_bytes(analysis)
        + (analysis.ranks.number?.ranks.byteLength ?? 0)
        + (analysis.ranks.text?.ranks.byteLength ?? 0);
}

/** The part of {@link column_analysis_bytes} that {@link without_texts} frees. */
export function column_text_bytes(analysis: ColumnAnalysis): number {
    let bytes = analysis.texts?.bytes ?? 0;
    for (const identity of analysis.identities?.values() ?? []) {
        bytes += STRING_OVERHEAD_BYTES + identity.length * 2;
    }
    return bytes;
}

/** Keep what a sort needs, and leave the text to be read from the source again. */
export function without_texts(analysis: ColumnAnalysis): ColumnAnalysis {
    return { ...analysis, texts: undefined, identities: undefined };
}

interface MutableDistinctValues {
    readonly entries: Map<string | null, string | null>;
    serializedByteCount: number;
    identityResolutionCount: number;
    identityResolutionRawBytes: number;
}

function utf8_bytes(value: string): number {
    return Buffer.byteLength(value, 'utf8');
}

function raw_storage_bytes(
    cell: RawCell | null | undefined,
    raw: string | null,
): number {
    if (raw === null) return 0;
    return cell?.rawByteLength ?? utf8_bytes(raw);
}

function serialized_option_bytes(
    identity: string | null,
    raw: string | null,
): number {
    if (identity === null) return 0;
    return utf8_bytes(identity) + (
        raw !== null && raw !== identity ? utf8_bytes(raw) : 0
    );
}

function retain_distinct_value(
    distinct: MutableDistinctValues,
    identity: string | null,
    raw: string | null,
): boolean {
    if (distinct.entries.has(identity)) return true;
    if (distinct.entries.size === FILTER_DISTINCT_VALUE_LIMIT) return false;
    const option_bytes = serialized_option_bytes(identity, raw);
    if (
        distinct.serializedByteCount + option_bytes
        > FILTER_DISTINCT_VALUE_BYTE_LIMIT
    ) return false;
    distinct.entries.set(identity, raw);
    distinct.serializedByteCount += option_bytes;
    return true;
}

function iso_date_string(value: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}(?:[T ][0-2]\d:[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-][0-2]\d:?[0-5]\d)?)?$/.test(value)) {
        return false;
    }
    return Number.isFinite(Date.parse(value));
}

type ClassifiedValue =
    | { kind: 'numeric'; numericValue?: number; unsafeInteger?: boolean }
    | { kind: 'orderedText' }
    | { kind: 'text' };

/** Settled by the raw text and storage type alone, so cells that share both share a value. */
function classify_value(
    cell: RawCell | null | undefined,
    raw: string,
): ClassifiedValue {
    if (cell?.rawType === 'date' || iso_date_string(raw)) {
        return { kind: 'orderedText' };
    }
    if (cell_can_be_numeric(cell)) {
        const numericValue = Number(raw);
        if (/^[+-]?\d+$/.test(raw.trim()) && !Number.isSafeInteger(numericValue)) {
            return { kind: 'numeric', unsafeInteger: true };
        }
        return Number.isFinite(numericValue)
            ? { kind: 'numeric', numericValue }
            : { kind: 'numeric' };
    }
    return { kind: 'text' };
}

function value_kind_of(classified: ClassifiedValue): number {
    if (classified.kind === 'text') return TEXT_VALUE;
    if (classified.kind === 'orderedText') return ORDERED_TEXT_VALUE;
    return classified.numericValue === undefined ? UNCOUNTED_NUMBER_VALUE : NUMBER_VALUE;
}

function column_kind_of(kinds_seen: ReadonlySet<number>): FilterColumnKind {
    const numeric = kinds_seen.has(NUMBER_VALUE) || kinds_seen.has(UNCOUNTED_NUMBER_VALUE);
    const ordered = kinds_seen.has(ORDERED_TEXT_VALUE);
    if (kinds_seen.has(TEXT_VALUE) || (numeric && ordered)) return 'text';
    return numeric ? 'numeric' : ordered ? 'orderedText' : 'unknown';
}

function column_too_large_error(limit: number): Error {
    const gib = limit / 2 / 1024 / 1024 / 1024;
    const size = gib >= 1
        ? `${Number(gib.toFixed(2))} GiB`
        : `${Math.floor(limit / 2)} characters`;
    return new Error(
        `This column holds too much text to sort or filter (over ${size}).`,
    );
}

function meets_need(analysis: ColumnAnalysis, need: ColumnNeed): boolean {
    return need === 'codes' || (
        analysis.texts !== undefined
        && (need === 'texts' || analysis.filterIdentityComplete)
    );
}

export async function acquire_column_analysis(
    source: DataSource,
    sheet_index: number,
    column_index: number,
    row_count: number,
    need: ColumnNeed,
    cache: ColumnAnalysisCache | undefined,
    is_cancelled: () => boolean,
    /** The cap on `column_scan_bytes`; tests pass a small one. */
    scan_byte_limit: number = COLUMN_SCAN_BYTE_LIMIT,
): Promise<ColumnAnalysis> {
    const row_projection = source_row_projection_signature(source, sheet_index);
    // Adopting a source clears the cache. A header choice can also move the
    // rows of the source in place, before it is adopted again.
    const kept = cache?.get(sheet_index, column_index);
    const cached = kept?.rowProjection === row_projection && kept?.codes.length === row_count
        ? kept
        : undefined;
    if (cached !== undefined && meets_need(cached, need)) return cached;

    const scan_bytes = source.column_scan_bytes?.(sheet_index, column_index);
    if (scan_bytes !== undefined && scan_bytes > scan_byte_limit) {
        throw column_too_large_error(scan_byte_limit);
    }

    await cancellation_checkpoint(is_cancelled);
    const codes = new Uint32Array(row_count);
    const value_kinds = new Uint8Array(row_count);
    const texts = new TextPool();
    const identities = new Map<number, string>();
    const kinds_seen = new Set<number>();
    let value_count = 0;
    /** Storage type -> raw text -> value, while repeats are worth looking for. */
    let known_values: Map<RawCell['rawType'], Map<string, number>> | undefined = new Map();
    let filter_identity_complete = true;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    let numeric_count = 0;
    let has_unsafe_integer = false;
    let distinct: MutableDistinctValues | undefined = {
        entries: new Map(),
        serializedByteCount: 0,
        identityResolutionCount: 0,
        identityResolutionRawBytes: 0,
    };

    for (let start = 0; start < row_count; start += SCAN_ROWS_PER_CHECKPOINT) {
        const rows = (await read_source_raw_columns_async(
            source,
            sheet_index,
            start,
            Math.min(SCAN_ROWS_PER_CHECKPOINT, row_count - start),
            [column_index],
            is_cancelled,
        )).rows;

        for (let offset = 0; offset < rows.length; offset += 1) {
            const source_cell = rows[offset]?.[0] ?? null;
            const raw = raw_value(source_cell);
            if (raw === null) {
                if (
                    distinct !== undefined
                    && !retain_distinct_value(distinct, null, null)
                ) distinct = undefined;
                continue;
            }

            // A cell with an identity of its own is never taken for another.
            const has_own_identity = source_cell?.filterKey !== undefined
                || source_cell?.[DEFERRED_FILTER_IDENTITY] !== undefined;
            const raw_type = source_cell?.rawType;
            const known = has_own_identity
                ? undefined
                : known_values?.get(raw_type)?.get(raw);
            if (known !== undefined) {
                codes[start + offset] = known + 1;
                if (value_kinds[known] === NUMBER_VALUE) numeric_count += 1;
                continue;
            }
            const value = value_count;
            value_count += 1;
            codes[start + offset] = value + 1;
            texts.push(raw);
            if (known_values !== undefined && !has_own_identity) {
                const of_type = known_values.get(raw_type);
                if (of_type === undefined) known_values.set(raw_type, new Map([[raw, value]]));
                else of_type.set(raw, value);
            }

            let identity = peek_filter_value(source_cell, raw);
            if (identity === undefined) {
                const raw_bytes = raw_storage_bytes(source_cell, raw);
                let distinct_work_allowed = distinct !== undefined;
                if (distinct !== undefined) {
                    if (
                        raw_bytes > FILTER_DISTINCT_VALUE_BYTE_LIMIT
                        || distinct.identityResolutionCount
                            === FILTER_DISTINCT_VALUE_LIMIT
                        || distinct.identityResolutionRawBytes + raw_bytes
                            > FILTER_DISTINCT_VALUE_BYTE_LIMIT
                    ) {
                        distinct = undefined;
                        distinct_work_allowed = false;
                    } else {
                        distinct.identityResolutionCount += 1;
                        distinct.identityResolutionRawBytes += raw_bytes;
                    }
                }
                if (need === 'identities' || distinct_work_allowed) {
                    const resolved = resolve_filter_value(
                        source_cell,
                        is_cancelled,
                        raw,
                    );
                    identity = typeof resolved === 'object' && resolved !== null
                        ? await resolved
                        : resolved;
                    throw_if_cancelled(is_cancelled);
                } else {
                    filter_identity_complete = false;
                }
            } else if (
                distinct !== undefined
                && raw_storage_bytes(source_cell, raw)
                    > FILTER_DISTINCT_VALUE_BYTE_LIMIT
            ) {
                distinct = undefined;
            }

            if (identity !== undefined && identity !== null) {
                if (identity !== raw) identities.set(value, identity);
                if (
                    distinct !== undefined
                    && !retain_distinct_value(distinct, identity, raw)
                ) distinct = undefined;
            }

            const classified = classify_value(source_cell, raw);
            const kind = value_kind_of(classified);
            value_kinds[value] = kind;
            kinds_seen.add(kind);
            if (classified.kind !== 'numeric') continue;
            if (classified.unsafeInteger) has_unsafe_integer = true;
            if (classified.numericValue !== undefined) {
                min = Math.min(min, classified.numericValue);
                max = Math.max(max, classified.numericValue);
                numeric_count += 1;
            }
        }
        if (
            value_count > MAX_KNOWN_VALUES
            || (value_count > MOSTLY_DISTINCT_VALUES && value_count > (start + rows.length) / 2)
        ) known_values = undefined;
        await cancellation_checkpoint(is_cancelled);
    }

    texts.close();
    const published_distinct: ColumnAnalysisDistinct = distinct === undefined
        ? Object.freeze({ exceeded: true as const })
        : Object.freeze({
            exceeded: false as const,
            entries: Object.freeze([...distinct.entries].map(([value, rawValue]) =>
                Object.freeze({ value, rawValue }))),
            serializedByteCount: distinct.serializedByteCount,
        });
    // A partial summary would hide unsafe integers and produce misleading bins.
    const numeric_summary = numeric_count === 0 || has_unsafe_integer
        ? undefined
        : Object.freeze({ min, max, count: numeric_count });
    const analysis: ColumnAnalysis = Object.freeze({
        codes,
        valueKinds: value_kinds.slice(0, value_count),
        texts,
        ...(filter_identity_complete && identities.size > 0 ? { identities } : {}),
        filterIdentityComplete: filter_identity_complete,
        columnKind: column_kind_of(kinds_seen),
        ...(numeric_summary === undefined
            ? {}
            : { numericSummary: numeric_summary }),
        distinct: published_distinct,
        // The same rows number their values the same way each time, so ranks
        // outlive the text they were made from.
        ranks: cached?.ranks ?? {},
        rowProjection: row_projection,
    });
    throw_if_cancelled(is_cancelled);
    if (source_row_projection_signature(source, sheet_index) === row_projection) {
        cache?.set(sheet_index, column_index, analysis);
    }
    return analysis;
}

/**
 * The column with some cells read as `overrides` has them, keyed by projected
 * row: the unsaved values a view choice or a Reapply sorts and filters by. The
 * new values come after the column's own, so its ranks still hold. They
 * describe no saved column, so the result is never cached.
 */
export async function with_cell_overrides(
    column: ColumnAnalysis,
    overrides: ReadonlyMap<number, RawCell | null>,
    is_cancelled: () => boolean,
): Promise<ColumnValues> {
    const saved_texts = column.texts!;
    const saved_count = column.valueKinds.length;
    const codes = column.codes.slice();
    const texts: string[] = [];
    const kinds: number[] = [];
    const identities = new Map(column.identities);
    for (const [row, cell] of overrides) {
        if (row >= codes.length) continue;
        const raw = raw_value(cell);
        if (raw === null) {
            codes[row] = 0;
            continue;
        }
        const value = saved_count + texts.length;
        codes[row] = value + 1;
        texts.push(raw);
        kinds.push(value_kind_of(classify_value(cell, raw)));
        const identity = filter_value(cell);
        if (identity !== null && identity !== raw) identities.set(value, identity);
    }
    const value_kinds = new Uint8Array(saved_count + kinds.length);
    value_kinds.set(column.valueKinds);
    value_kinds.set(kinds, saved_count);

    // A replaced value may have been the only one of its kind.
    const kind_held = new Uint8Array(UNCOUNTED_NUMBER_VALUE + 1);
    await in_runs(codes.length, CODE_ROWS_PER_CHECKPOINT, is_cancelled, (start, end) => {
        for (let row = start; row < end; row += 1) {
            if (codes[row] !== 0) kind_held[value_kinds[codes[row] - 1]] = 1;
        }
    });
    return {
        codes,
        valueKinds: value_kinds,
        texts: {
            at: (value) => value < saved_count
                ? saved_texts.at(value)
                : texts[value - saved_count],
        },
        ...(identities.size > 0 ? { identities } : {}),
        columnKind: column_kind_of(new Set(
            [...kind_held.keys()].filter((kind) => kind_held[kind] === 1),
        )),
        ranks: column.ranks,
    };
}
