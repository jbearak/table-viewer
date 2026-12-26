// Numbers the rows of two sides by what they hold, and places them where a
// shortest edit script is out of reach: a re-sorted file, or one with more
// rows taken out than the diff's limits allow. Pure; the generators yield
// wherever their caller may give the event loop a turn.
import type { EditScript } from './row-alignment';
import type { RowHashes } from './stored-rows';

/** Absent from one side. Exactly one of a row's indexes may be this. */
export const ABSENT = -1;

/**
 * One row of the unified grid. `original`/`modified` are row indexes into each
 * side's projected row space, or {@link ABSENT}. Both being ABSENT is not a
 * representable state any producer here emits.
 */
export interface AlignedRow {
    readonly original: number;
    readonly modified: number;
}

/** Equal rows, on either side, have the same id, from 0 to `count - 1`. */
export interface RowIds {
    readonly original: Uint32Array;
    readonly modified: Uint32Array;
    readonly count: number;
}

const ROWS_PER_YIELD = 65_536;

/** The ids of rows whose hashes are given, the original's `original_rows` first. */
export function* row_ids(
    { a, b }: RowHashes,
    original_rows: number,
): Generator<void, RowIds> {
    const ids = new Uint32Array(a.length);
    // An open-addressed table of the first row, plus 1, with each pair of hashes.
    let size = 16;
    while (size < a.length * 1.5) size *= 2;
    const first = new Uint32Array(size);
    let count = 0;
    for (let row = 0; row < a.length; row++) {
        let slot = (a[row] ^ Math.imul(b[row], 0x27d4eb2f)) & (size - 1);
        while (
            first[slot] !== 0
            && (a[first[slot] - 1] !== a[row] || b[first[slot] - 1] !== b[row])
        ) slot = (slot + 1) & (size - 1);
        if (first[slot] === 0) {
            first[slot] = row + 1;
            ids[row] = count++;
        } else ids[row] = ids[first[slot] - 1];
        if (row % ROWS_PER_YIELD === ROWS_PER_YIELD - 1) yield;
    }
    return { original: ids.subarray(0, original_rows), modified: ids.subarray(original_rows), count };
}

/** How many times each id is on a side. */
function id_counts(side: Uint32Array, count: number): Uint32Array {
    const counts = new Uint32Array(count);
    for (let row = 0; row < side.length; row++) counts[side[row]]++;
    return counts;
}

/**
 * Whether the rows are certainly more than `max_distance` insertions and
 * deletions apart. Rows that are not on the other side are each one, and of
 * the rows that are once on both, only a run in the same order can stay.
 */
export function* too_far_apart(ids: RowIds, max_distance: number): Generator<void, boolean> {
    const { original, modified } = ids;
    // Rows of one side only are no search, however many they are.
    if (original.length === 0 || modified.length === 0) return false;
    if (original.length + modified.length <= max_distance) return false;
    const on_original = id_counts(original, ids.count);
    const on_modified = id_counts(modified, ids.count);
    yield;
    let shared = 0;
    let once = 0;
    for (let id = 0; id < ids.count; id++) {
        shared += Math.min(on_original[id], on_modified[id]);
        if (on_original[id] === 1 && on_modified[id] === 1) once++;
    }
    const at_least = (staying: number) => original.length + modified.length - 2 * staying;
    if (at_least(shared) > max_distance) return true;
    yield;
    const { length } = yield* longest_run_in_order(yield* only_partners(ids, on_original, on_modified));
    return at_least(shared - once + length) > max_distance;
}

/** For each original row that is once on each side, the modified row equal to it; else `ABSENT`. */
function* only_partners(
    { original, modified, count }: RowIds,
    on_original: Uint32Array,
    on_modified: Uint32Array,
): Generator<void, Int32Array> {
    const position = new Uint32Array(count);
    for (let row = 0; row < modified.length; row++) position[modified[row]] = row;
    yield;
    return Int32Array.from(original, (id) => on_original[id] === 1 && on_modified[id] === 1 ? position[id] : ABSENT);
}

/**
 * Of the original rows with a partner in the modified ones, the longest run
 * whose order is the same on both sides, ascending. No two have one partner.
 */
function* longest_run_in_order(partners: Int32Array): Generator<void, Uint32Array> {
    // `ends[n]` is the row that ends the best run of n + 1 rows so far.
    const ends = new Uint32Array(partners.length);
    const before = new Int32Array(partners.length);
    let length = 0;
    for (let row = 0; row < partners.length; row++) {
        const partner = partners[row];
        if (partner !== ABSENT) {
            let low = 0;
            let high = length;
            // Rows mostly keep their order, so the end is tried first.
            if (length > 0 && partners[ends[length - 1]] < partner) low = length;
            while (low < high) {
                const middle = (low + high) >>> 1;
                if (partners[ends[middle]] < partner) low = middle + 1;
                else high = middle;
            }
            before[row] = low === 0 ? ABSENT : ends[low - 1];
            ends[low] = row;
            if (low === length) length++;
        }
        if (row % ROWS_PER_YIELD === ROWS_PER_YIELD - 1) yield;
    }
    const run = new Uint32Array(length);
    for (let row = length === 0 ? ABSENT : ends[length - 1]; length > 0; row = before[row]) {
        run[--length] = row;
    }
    return run;
}

export interface PlacedRows {
    /** Every row of both sides once, the modified side's in order. */
    readonly rows: AlignedRow[];
    /** For each modified row, the original row equal to it that it was moved from, or `ABSENT`. */
    readonly origins: Int32Array;
}

/**
 * Align two sides by the rows they share. Without the rows that only one side
 * has, `diff` may find what stays: `diff(left, right, true)`, which may give up
 * early. If not, rows that are once on each side and keep their order stay
 * where they are, and between two of those `diff` finds what else stays. A row
 * left over that is also left over on the other side
 * moved, the first to the first; unless rows that are there many times keep
 * their order over a longer run than all that stay, when it is they that stay.
 * What then remains between two rows that stay is a changed row where both
 * sides have one, and else a deleted or an added one.
 *
 * Undefined when fewer than half the rows of the shorter side are on the other
 * (the files do not correspond, and positions say as much), or when `diff`
 * gives up.
 */
export async function place_by_content(
    { original, modified, count }: RowIds,
    prefix: number,
    suffix: number,
    turn: () => Promise<void> | undefined,
    max_distance: number,
    diff: (left: Uint32Array, right: Uint32Array, all?: boolean) => Promise<EditScript>,
): Promise<PlacedRows | undefined> {
    const on_original = id_counts(original, count);
    const on_modified = id_counts(modified, count);
    let shared = 0;
    let on_both = 0;
    let once = 0;
    for (let id = 0; id < count; id++) {
        const [left, right] = [on_original[id], on_modified[id]];
        if (left === 0 || right === 0) continue;
        shared += Math.min(left, right);
        on_both += left + right;
        if (left === 1 && right === 1) once++;
    }
    const ends = prefix + suffix;
    if ((ends + shared) * 2 < ends + Math.min(original.length, modified.length)) return undefined;
    await turn();

    // For each original row, the modified row it stays with.
    const stays = new Int32Array(original.length).fill(ABSENT);
    const in_gap = new Uint8Array(count);

    /** Find what stays of rows [left, left_end) and [right, right_end); false when `diff` gave up. */
    async function match_between(
        left: number, left_end: number, right: number, right_end: number, all = false,
    ): Promise<boolean> {
        while (left < left_end && right < right_end && original[left] === modified[right]) {
            stays[left++] = right++;
        }
        while (
            left < left_end && right < right_end
            && original[left_end - 1] === modified[right_end - 1]
        ) stays[--left_end] = --right_end;
        if (left === left_end || right === right_end) return true;
        // Only rows on both sides of the gap can stay in it.
        for (let row = left; row < left_end; row++) in_gap[original[row]] = 1;
        const from_right: number[] = [];
        for (let row = right; row < right_end; row++) {
            if (in_gap[modified[row]] === 0) continue;
            in_gap[modified[row]] = 2;
            from_right.push(row);
        }
        const from_left: number[] = [];
        for (let row = left; row < left_end; row++) {
            if (in_gap[original[row]] === 2) from_left.push(row);
        }
        for (let row = left; row < left_end; row++) in_gap[original[row]] = 0;
        if (from_left.length === 0) return true;
        const script = await diff(
            Uint32Array.from(from_left, (row) => original[row]),
            Uint32Array.from(from_right, (row) => modified[row]),
            all,
        );
        if (script.degraded) return false;
        let i = 0;
        let j = 0;
        for (const op of script.ops) {
            if (op.kind === 'delete') i += op.count;
            else if (op.kind === 'insert') j += op.count;
            else for (let k = 0; k < op.count; k++) stays[from_left[i++]] = from_right[j++];
        }
        return true;
    }

    async function run_in_turns<Result>(work: Generator<void, Result>): Promise<Result> {
        let step = work.next();
        for (; !step.done; step = work.next()) await turn();
        return step.value;
    }
    const only = await run_in_turns(only_partners({ original, modified, count }, on_original, on_modified));
    const anchors = await run_in_turns(longest_run_in_order(only));
    // As in `too_far_apart`, of the rows on both sides.
    const near = on_both - 2 * (shared - once + anchors.length) <= max_distance;
    const matched_all = near && await match_between(0, original.length, 0, modified.length, true);
    for (let n = 0, left = 0, right = 0; !matched_all && n <= anchors.length; n++) {
        const left_end = n < anchors.length ? anchors[n] : original.length;
        const right_end = n < anchors.length ? only[anchors[n]] : modified.length;
        if (left < left_end && right < right_end
            && !await match_between(left, left_end, right, right_end)) return undefined;
        if (n < anchors.length) stays[left_end] = right_end;
        left = left_end + 1;
        right = right_end + 1;
        if (n % 1024 === 1023) await turn();
    }

    // Pair what is left over on both sides, the first to the first.
    await turn();
    const partners = stays.slice();
    const matched = new Uint8Array(modified.length);
    let staying = 0;
    for (const row of stays) {
        if (row === ABSENT) continue;
        matched[row] = 1;
        staying++;
    }
    // The first left over original row of each id, and the next of the same id.
    const first = new Int32Array(count).fill(ABSENT);
    const next = new Int32Array(original.length);
    for (let row = original.length - 1; row >= 0; row--) {
        if (stays[row] !== ABSENT) continue;
        next[row] = first[original[row]];
        first[original[row]] = row;
    }
    let pairs = staying;
    for (let row = 0; row < modified.length; row++) {
        const origin = matched[row] === 1 ? ABSENT : first[modified[row]];
        if (origin === ABSENT) continue;
        first[modified[row]] = next[origin];
        partners[origin] = row;
        pairs++;
    }
    await turn();
    if (pairs > staying) {
        const longest = await run_in_turns(longest_run_in_order(partners));
        if (longest.length > staying) {
            stays.fill(ABSENT);
            for (const row of longest) stays[row] = partners[row];
        }
    }
    const origins = new Int32Array(prefix + modified.length + suffix).fill(ABSENT);
    const moved = new Uint8Array(original.length);
    for (let row = 0; row < original.length; row++) {
        if (partners[row] === stays[row]) continue;
        moved[row] = 1;
        origins[prefix + partners[row]] = prefix + row;
    }
    await turn();

    const rows: AlignedRow[] = [];
    for (let row = 0; row < prefix; row++) rows.push({ original: row, modified: row });
    let right = 0;
    let left = 0;
    for (let row = 0; row <= original.length; row++) {
        if (row % ROWS_PER_YIELD === ROWS_PER_YIELD - 1) await turn();
        if (row < original.length && stays[row] === ABSENT) continue;
        const right_end = row < original.length ? stays[row] : modified.length;
        for (; right < right_end; right++) {
            const origin = origins[prefix + right];
            if (origin === ABSENT) while (left < row && moved[left] === 1) left++;
            rows.push({
                original: origin !== ABSENT ? origin : left < row ? prefix + left++ : ABSENT,
                modified: prefix + right,
            });
        }
        for (; left < row; left++) {
            if (moved[left] === 0) rows.push({ original: prefix + left, modified: ABSENT });
        }
        if (row < original.length) {
            rows.push({ original: prefix + row, modified: prefix + right++ });
            left = row + 1;
        }
    }
    for (let row = 0; row < suffix; row++) {
        rows.push({
            original: prefix + original.length + row,
            modified: prefix + modified.length + row,
        });
    }
    return { rows, origins };
}
