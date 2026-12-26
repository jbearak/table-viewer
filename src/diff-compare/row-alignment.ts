// Row alignment for compare sessions. Pure (no vscode, no host imports):
// operates on DataSource values so it is unit-testable with in-memory fixtures.
//
// Why this module exists: comparing row N against row N reports a moved or
// inserted row as a screenful of changed cells, because every row below the
// insertion point shifts. Aligning the two sides first is what makes
// added/deleted mean what they say.
import {
    read_source_raw_rows_async,
    read_source_raw_rows_indexed_async,
    type DataSource,
    type RawCell,
    type SheetMeta,
} from '../data-source/interface';
import { MAX_SHEET_COLUMNS } from '../spreadsheet-safety';
import {
    cells_exactly_equal,
    has_cell_comparison_identity,
    materialize_cell_comparison_text,
} from '../cell-display';
import type { SheetPairing } from './compare-source';
import {
    ABSENT,
    place_by_content,
    row_ids,
    too_far_apart,
    type AlignedRow,
    type PlacedRows,
    type RowIds,
} from './row-placement';
import { stored_row_pair, type RowHashes, type StoredRowPair } from './stored-rows';

export { ABSENT, type AlignedRow } from './row-placement';

export interface SheetAlignment {
    readonly rows: readonly AlignedRow[];
    /** Rows present only in the modified side. */
    readonly addedRows: number;
    /** Rows present only in the original side. */
    readonly deletedRows: number;
    /**
     * Indexes into `rows` of the paired rows that differ, ascending. Recorded
     * during the same pass that counts the cells, so the "only changed rows"
     * filter costs no extra reads. One-sided rows are not listed here — a
     * consumer wanting every *interesting* row takes these plus the rows with
     * an ABSENT side.
     */
    readonly changedRowIndices: readonly number[];
    /** Differing cells across all paired rows. */
    readonly changedCells: number;
    /**
     * Indexes into `rows` of rows the move pass paired, ascending. These are
     * ordinary two-index rows in every other respect — a moved-and-edited row
     * also appears in `changedRowIndices` — so this is purely the "how did it
     * get paired" annotation the grid needs to band it differently.
     */
    readonly movedRowIndices: readonly number[];
    /**
     * The inexact move phase hit its work cap and left some rows unpaired.
     * Reported rather than silent: the alignment is still correct, but it is
     * not the *whole* answer about moves, and a caller claiming otherwise
     * would be lying about coverage.
     */
    readonly moveSearchTruncated: boolean;
    /**
     * The aligner exceeded its effort cap, and rows could not be placed by what
     * they hold either (too few are on both sides, or too many repeat), and
     * returned the positional identity alignment instead. Callers must say so:
     * an all-changed grid produced this way is not a finding about the files.
     */
    readonly degraded: boolean;
}

export interface AlignSheetOptions {
    /**
     * Cap on the diff's edit distance (D in Myers' O(ND)). Exceeding it means
     * the files are too dissimilar to align usefully — two unrelated exports,
     * or one re-sorted — so alignment degrades to positional, unless the rows
     * are compared as stored and `place_by_content` can place them. This bounds the
     * semantic search distance; a separate internal ceiling bounds cumulative
     * frontier work. A wholly one-sided run costs nothing to search and is
     * allowed through however long it is.
     */
    readonly maxEditDistance?: number;
    /** Rows or linear alignment units between cancellation checks. */
    readonly rowsPerCheckpoint?: number;
    /** Cap on leftover rows per side entering the inexact move phase. See
     *  {@link MOVE_SEARCH_LIMIT}. */
    readonly maxMoveSearchRows?: number;
    readonly isCancelled?: () => boolean;
    /** Reports progress as rows are hashed, for the window's progress state. */
    readonly onProgress?: (scannedRows: number, totalRows: number) => void;
}

export class AlignmentCancelledError extends Error {
    constructor() {
        super('Row alignment was cancelled.');
        this.name = 'AlignmentCancelledError';
    }
}

class MoveWorkExhaustedError extends Error {
    constructor() {
        super('Optional move-detection work was exhausted.');
        this.name = 'MoveWorkExhaustedError';
    }
}

async function alignment_source_read<T>(read: () => Promise<T>): Promise<T> {
    try {
        return await read();
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            throw new AlignmentCancelledError();
        }
        throw error;
    }
}

async function alignment_source_pair<Original, Modified>(
    read_original: (is_cancelled: () => boolean) => Promise<Original>,
    read_modified: (is_cancelled: () => boolean) => Promise<Modified>,
    is_cancelled: () => boolean,
): Promise<[Original, Modified]> {
    let peer_failed = false;
    const child_cancelled = () => peer_failed || is_cancelled();
    const observe = async <Value>(promise: Promise<Value>): Promise<Value> => {
        try {
            return await promise;
        } catch (error) {
            peer_failed = true;
            throw error;
        }
    };
    // Invoke both operations before awaiting either one. Once one fails, its
    // sibling sees cancellation, but the pair does not reject until both reads
    // have settled — callers may close either source as soon as this returns.
    const original_read = observe(alignment_source_read(
        () => read_original(child_cancelled),
    ));
    const modified_read = observe(alignment_source_read(
        () => read_modified(child_cancelled),
    ));
    const [original_result, modified_result] = await Promise.allSettled([
        original_read,
        modified_read,
    ]);
    const failures = [original_result, modified_result].filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    const substantive = failures.find(
        (failure) => !(failure.reason instanceof AlignmentCancelledError)
            && !(failure.reason instanceof MoveWorkExhaustedError),
    );
    if (substantive !== undefined) throw substantive.reason;
    const exhausted = failures.find(
        (failure) => failure.reason instanceof MoveWorkExhaustedError,
    );
    if (exhausted !== undefined) throw exhausted.reason;
    if (failures.length > 0) throw failures[0].reason;
    if (original_result.status !== 'fulfilled' || modified_result.status !== 'fulfilled') {
        throw new AlignmentCancelledError();
    }
    return [original_result.value, modified_result.value];
}

const DEFAULT_ROWS_PER_CHECKPOINT = 4096;
const NEVER_CANCELLED = () => false;

/**
 * Shape limits bound admitted input, checkpoint cadences bound uninterrupted
 * work before a real event-loop yield, and cumulative ceilings terminate a
 * variable-cost phase. Only checkpoint counters reset after yielding.
 */
/** Eager hash cells/code units between real event-loop checkpoints. */
const HASH_WORK_PER_CHECKPOINT = 262_144;
/** Eager changed-cell comparisons between real event-loop checkpoints. */
const CHANGE_CELLS_PER_CHECKPOINT = 65_536;
/** Divide-and-conquer steps between cancellation checks in the Myers walk. */
const MYERS_STEPS_PER_CHECKPOINT = 256;
/** Frontier diagonals and snake cells between cancellation checkpoints. */
const MYERS_WORK_PER_CHECKPOINT = 1_000_000;
/** Cumulative frontier diagonals and snake cells allowed in one Myers diff. */
const MYERS_TOTAL_WORK_CEILING = 100_000_000;
/** The same for each row, for placing rows by what they hold after a diff that gave up or would have at once. */
const PLACEMENT_WORK_PER_ROW = 5;
/** What a diff of all the rows both sides have may take first, as a share of that and at least: a few ms. */
const WHOLE_PLACEMENT_SHARE = 1 / 4;
const LEAST_WHOLE_PLACEMENT_WORK = 1_000_000;
/** Work between event-loop turns of an alignment of stored rows, in ms. */
const STORED_TURN_MS = 8;
/** Rows of a side hashed between its progress reports. */
const STORED_ROWS_PER_PROGRESS = 16_384;
/** Rows between checkpoints of the steps that only move row numbers about. */
const STORED_ROWS_PER_CHECKPOINT = 65_536;

/**
 * Yield to a real event-loop turn, not just a microtask.
 *
 * `await Promise.resolve()` drains into the microtask queue, which runs to
 * completion before any I/O or IPC callback — so a `cancelCompare` arriving
 * from the renderer would not be delivered until alignment had already
 * finished. A macrotask is what actually lets the cancel through.
 */
function yield_to_event_loop(): Promise<void> {
    return new Promise((resolve) => { setTimeout(resolve, 0); });
}

function rows_per_checkpoint(requested: number | undefined): number {
    return requested !== undefined && Number.isFinite(requested)
        ? Math.max(1, Math.floor(requested))
        : DEFAULT_ROWS_PER_CHECKPOINT;
}

/** Rows read from a side in one batched call while hashing. */
const HASH_READ_BATCH = 512;
/** Independent FNV offset bases tried when exact validation finds a selector
 * collision. The first preserves the established hash and its regressions. */
const ROW_HASH_SEEDS = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b] as const;
/** Exact cell comparisons between real event-loop checkpoints. */
const EXACT_MOVE_CELLS_PER_CHECKPOINT = 256;

/**
 * Default semantic distance limit. Myers costs O(ND) with D the edit distance,
 * so a useful revision stays far below this while unrelated files reach it.
 * The independent cumulative work ceiling prevents valid long inputs at or
 * below this distance from multiplying that admitted search into O(ND) work.
 *
 * Chosen against the cost of *failing*. Reaching this distance on unrelated
 * inputs is quadratic in it — two unrelated 50,000-row files take about 0.2 s
 * at 10,000 and about 1.6 s at 40,000. 20,000 differing rows is far past any
 * edit someone would still call a revision.
 */
const DEFAULT_MAX_EDIT_DISTANCE = 20_000;

/**
 * Minimum similarity for two leftover rows to be called a move, as a fraction
 * of the longer row's characters.
 *
 * 50% is git's `DEFAULT_RENAME_SCORE` (30000 of MAX_SCORE 60000). Carried over
 * because git is the only fully inspectable pipeline doing this job, not
 * because 50% is derived: git never justified it, and JGit picked 60% for the
 * same task. Fixed rather than exposed as a setting until it misbehaves on a
 * real file.
 */
function is_at_least_half(part: number, whole: number): boolean {
    // Cross-multiplied rather than divided so the boundary is exact integer
    // arithmetic that cannot land on the wrong side of the threshold.
    return part * 2 >= whole;
}

/** Best candidates retained per destination row, as git's
 *  `NUM_CANDIDATE_PER_DST`. Bounds memory on a file where hundreds of leftover
 *  rows are all plausible matches for each other. */
const MOVE_CANDIDATES_PER_DESTINATION = 4;

/**
 * Cap on leftover rows *per side* entering the inexact phase, mirroring
 * `diff.renameLimit`. The phase is O(n*m) in these counts, so this bounds it at
 * ~10^6 scored pairs. Exact-hash moves are found before the cap applies and are
 * never discarded for being numerous — a re-sorted million-row file is the case
 * that most needs move detection and costs nothing to detect.
 */
const MOVE_SEARCH_LIMIT = 1000;

/** Scored pairs between cancellation checks in the inexact phase. The scoring
 *  loop can run a million comparisons with no read between them, so reads are
 *  not sufficient yield points here. */
const MOVE_SCORES_PER_CHECKPOINT = 20_000;
/** Candidate normalization and similarity work between event-loop checkpoints. */
const MOVE_EAGER_WORK_PER_CHECKPOINT = HASH_WORK_PER_CHECKPOINT;
/** Candidate cells read together before compatibility raw rows can be released. */
const MOVE_NORMALIZATION_READ_CELLS_PER_BATCH = MOVE_EAGER_WORK_PER_CHECKPOINT;
/** Cells admitted across both sides of one optional move search. */
const MOVE_NORMALIZATION_CELL_CEILING = 2 * MOVE_SEARCH_LIMIT * MAX_SHEET_COLUMNS;
/** Cumulative normalization and similarity work allowed in one move search. */
const MOVE_TOTAL_EAGER_WORK_CEILING = 128 * 1024 * 1024;

type ComparisonCell = RawCell | null | undefined;

interface CumulativeWorkCeiling {
    readonly limit: number;
    used: number;
}

interface HashWorkState {
    sinceCheckpoint: number;
}

interface MyersWorkState {
    readonly ceiling: CumulativeWorkCeiling;
    sinceCheckpoint: number;
}

interface MoveWorkState {
    readonly normalizedCells: CumulativeWorkCeiling;
    readonly eagerCeiling: CumulativeWorkCeiling;
    pairsSinceCheckpoint: number;
    eagerSinceCheckpoint: number;
}

function exhaust_move_work(is_cancelled: () => boolean): never {
    if (is_cancelled()) throw new AlignmentCancelledError();
    throw new MoveWorkExhaustedError();
}

function charge_move_eager_work(
    work: MoveWorkState,
    units: number,
    is_cancelled: () => boolean,
): void | Promise<void> {
    work.eagerCeiling.used = Math.min(
        work.eagerCeiling.limit,
        work.eagerCeiling.used + units,
    );
    work.eagerSinceCheckpoint += units;
    if (work.eagerSinceCheckpoint < MOVE_EAGER_WORK_PER_CHECKPOINT) return;
    return yield_to_event_loop().then(() => {
        work.pairsSinceCheckpoint = 0;
        work.eagerSinceCheckpoint = 0;
        if (is_cancelled()) throw new AlignmentCancelledError();
    });
}

/** Visit comparison text synchronously until either materialization or the
 * visitor itself defers, then resume without imposing a microtask on ordinary
 * cells. */
function visit_materialized_comparison_cells(
    cell_count: number,
    cell_at: (index: number) => ComparisonCell,
    is_cancelled: () => boolean,
    visit: (text: string, index: number) => void | Promise<void>,
): void | Promise<void> {
    const continue_after_visit = (
        visited: void | Promise<void>,
        next_index: number,
    ): void | Promise<void> => visited === undefined
        ? continue_at(next_index)
        : Promise.resolve(visited).then(() => continue_at(next_index));
    const continue_at = (start: number): void | Promise<void> => {
        for (let index = start; index < cell_count; index++) {
            const text = materialize_cell_comparison_text(cell_at(index), is_cancelled);
            if (typeof text === 'string') {
                const visited = visit(text, index);
                if (visited === undefined) continue;
                return Promise.resolve(visited).then(() => continue_at(index + 1));
            }
            return text.then((resolved) =>
                continue_after_visit(visit(resolved, index), index + 1));
        }
    };
    return continue_at(0);
}

/**
 * FNV-1a over the row's raw cell text, length-prefixed per cell so cell
 * boundaries cannot be forged.
 *
 * A separator byte was the obvious encoding and is wrong: a cell whose text
 * contains that byte feeds the hash exactly what two cells split at it would,
 * so `['a\u001fb']` and `['a','b']` collide *deterministically*. Because
 * prefix/suffix trimming pairs rows on hash alone, that is not a near-miss —
 * it silently aligns two structurally different rows. Lengths cannot appear in
 * the text stream, so the encoding is unambiguous.
 *
 * Chance collisions between unrelated rows remain possible at 32 bits. Hashes
 * are only alignment/candidate selectors: paired selector matches are validated
 * exactly before publication and retried with an independent seed on collision,
 * while the exact-move phase verifies candidates before consuming delete/add rows.
 */
function hash_row(
    cells: readonly (RawCell | null)[],
    column_count: number,
    is_cancelled: () => boolean,
    seed: number,
    work: HashWorkState,
): number | Promise<number> {
    let hash = seed;
    const mix = (value: number) => {
        hash ^= value;
        hash = Math.imul(hash, 0x01000193);
    };
    const mix_text = (tagged_text: string): void | Promise<void> => {
        const comparison_identity = tagged_text.startsWith('comparison:');
        const text_start = comparison_identity ? 'comparison:'.length : 'raw:'.length;
        const text_length = tagged_text.length - text_start;
        // Preserve the established raw-row encoding while keeping deferred/eager
        // comparison identities in a disjoint namespace. Complementing the
        // identity length cannot collide with an ordinary nonnegative length.
        mix(comparison_identity ? ~text_length : text_length);
        work.sinceCheckpoint += 1;
        const continue_at = (start: number): void | Promise<void> => {
            let position = start;
            while (
                position < tagged_text.length
                && work.sinceCheckpoint < HASH_WORK_PER_CHECKPOINT
            ) {
                mix(tagged_text.charCodeAt(position));
                position += 1;
                work.sinceCheckpoint += 1;
            }
            if (work.sinceCheckpoint < HASH_WORK_PER_CHECKPOINT) return;
            work.sinceCheckpoint = 0;
            return yield_to_event_loop().then(() => {
                if (is_cancelled()) throw new AlignmentCancelledError();
                return continue_at(position);
            });
        };
        return continue_at(text_start);
    };
    mix(column_count);
    const materialized = visit_materialized_comparison_cells(
        column_count,
        (index) => cells[index],
        is_cancelled,
        mix_text,
    );
    const finish = () => {
        // >>> 0 so the value is a stable unsigned int rather than a sign-flipped
        // one, since it is stored in a Uint32Array and compared for equality.
        return hash >>> 0;
    };
    return materialized === undefined ? finish() : materialized.then(finish);
}

async function hash_side(
    source: DataSource,
    sheet_index: number,
    row_count: number,
    column_count: number,
    seed: number,
    scanned_before: number,
    total_rows: number,
    options: AlignSheetOptions,
    work: HashWorkState,
): Promise<Uint32Array> {
    const hashes = new Uint32Array(row_count);
    const checkpoint = rows_per_checkpoint(options.rowsPerCheckpoint);
    const is_cancelled = options.isCancelled ?? NEVER_CANCELLED;
    let since_checkpoint = 0;
    for (let start = 0; start < row_count; start += HASH_READ_BATCH) {
        const count = Math.min(HASH_READ_BATCH, row_count - start);
        const { rows } = await alignment_source_read(() =>
            read_source_raw_rows_async(
                source,
                sheet_index,
                start,
                count,
                is_cancelled,
            ));
        for (let offset = 0; offset < count; offset++) {
            const hash = hash_row(
                rows[offset] ?? [],
                column_count,
                is_cancelled,
                seed,
                work,
            );
            hashes[start + offset] = typeof hash === 'number'
                ? hash
                : await alignment_source_read(() => hash);
        }
        since_checkpoint += count;
        if (since_checkpoint >= checkpoint) {
            since_checkpoint = 0;
            options.onProgress?.(scanned_before + start + count, total_rows);
            // Yield so the host stays responsive and a cancel is observed
            // promptly on a file large enough for this to matter.
            await yield_to_event_loop();
            work.sinceCheckpoint = 0;
            if (options.isCancelled?.()) throw new AlignmentCancelledError();
        }
    }
    return hashes;
}

/** The positional alignment: row N against row N, each side clamped to its own
 *  row count. This is what the compare grid did before alignment existed, and
 *  it remains the degraded fallback. */
export function identity_alignment(
    original_rows: number,
    modified_rows: number,
): AlignedRow[] {
    const rows: AlignedRow[] = [];
    const total = Math.max(original_rows, modified_rows);
    for (let row = 0; row < total; row++) {
        rows.push({
            original: row < original_rows ? row : ABSENT,
            modified: row < modified_rows ? row : ABSENT,
        });
    }
    return rows;
}

/** A hunk of the middle diff: `count` rows consumed from each side, or from
 *  one side only when the other has none. */
export interface EditScript {
    /** Paired runs and one-sided runs, in unified order. */
    readonly ops: readonly { kind: 'equal' | 'delete' | 'insert'; count: number }[];
    readonly degraded: boolean;
}
/**
 * Myers' O(ND) diff over two hash arrays, in O(min(N+M, max_distance)) memory.
 *
 * The textbook formulation records every frontier so the path can be walked
 * back at the end, which costs O(D^2) memory — at a distance cap of 100,000
 * that is tens of gigabytes, so the process dies long before the cap it was
 * supposed to degrade at. This is instead Myers' linear-space refinement: find
 * the middle snake of the edit path by running the forward and reverse
 * frontiers until they overlap, emit it, and recurse into the two halves. Same
 * O(ND) time and the same edit script; the frontiers are the only large
 * allocation, and there are two of them rather than D.
 *
 * `degraded` is returned when the edit distance exceeds `max_distance` or the
 * cumulative frontier/snake work ceiling is exhausted. In either case `ops` is
 * meaningless and the caller falls back to positional.
 *
 * Equality here is hash equality. Paired edit-script rows are later reported by
 * exact cell comparison, while hash-selected move candidates are verified before
 * they consume their delete/add rows.
 */
async function myers_diff(
    left: Uint32Array,
    right: Uint32Array,
    max_distance: number,
    options: AlignSheetOptions,
    /** Shared by several diffs that are bounded together. */
    ceiling: CumulativeWorkCeiling = { limit: MYERS_TOTAL_WORK_CEILING, used: 0 },
): Promise<EditScript> {
    const builder = new OpBuilder();
    const frontier_extent = Math.min(
        left.length + right.length,
        Math.max(0, Math.floor(max_distance)),
    );
    const frontiers = new MiddleSnakeFrontiers(frontier_extent);
    const work_state: MyersWorkState = {
        ceiling,
        sinceCheckpoint: 0,
    };
    let steps = 0;

    /**
     * Emit the diff of `left[l0, l1)` against `right[r0, r1)` in order.
     *
     * Iterative over an explicit stack rather than recursive: the recursion
     * depth is O(D), and a deep one on a large diff would overflow the call
     * stack — the same way the 200k-row fixture once did.
     */
    type Work =
        | { kind: 'split'; l0: number; l1: number; r0: number; r1: number }
        /** An op whose position in the script is already decided, held on the
         *  stack so it is emitted between its two halves rather than before
         *  them — the script is ordered, and a snake belongs after everything
         *  to its left. */
        | { kind: 'emit'; op: 'equal' | 'delete' | 'insert'; count: number };
    const stack: Work[] = [
        { kind: 'split', l0: 0, l1: left.length, r0: 0, r1: right.length },
    ];
    while (stack.length > 0) {
        const work = stack.pop()!;
        if (work.kind === 'emit') { builder.emit(work.op, work.count); continue; }
        const { l0, l1, r0, r1 } = work;
        const n = l1 - l0;
        const m = r1 - r0;
        if (n === 0 && m === 0) continue;
        // Deliberately not charged against either search limit, even though a
        // one-sided run of 100,000 rows has edit distance 100,000. There is no
        // frontier work here — the answer is known in constant time. Degrading
        // would replace a correct, free answer with a positional one, which for
        // an empty side is meaningless.
        if (n === 0) { builder.emit('insert', m); continue; }
        if (m === 0) { builder.emit('delete', n); continue; }

        // Myers is the expensive half of alignment and, unlike hashing, has no
        // natural batch boundary. Without a checkpoint a Cancel is not observed
        // until the whole diff finishes, which on the files that make
        // cancelling worth offering is precisely too late.
        if (++steps % MYERS_STEPS_PER_CHECKPOINT === 0) {
            await yield_to_event_loop();
            work_state.sinceCheckpoint = 0;
            if (options.isCancelled?.()) throw new AlignmentCancelledError();
        }

        // Both limits are handed to the search rather than checked after it
        // returns: the middle-snake search is itself O(ND), so it must stop
        // before finishing work the caller will discard.
        //
        // Each sub-problem receives the whole semantic distance limit. A
        // parent's distance already accounts for every edit its children will
        // find, so deducting D during descent would charge the same edits twice.
        // Cumulative frontier/snake work is different: one shared state is
        // charged across the complete divide-and-conquer walk.
        const snake = await frontiers.find(
            left,
            right,
            l0,
            l1,
            r0,
            r1,
            max_distance,
            work_state,
            options.isCancelled ?? NEVER_CANCELLED,
        );
        if (snake === undefined) return { ops: [], degraded: true };

        if (snake.distance <= 1) {
            // One edit or none: the halves are a common prefix, a single
            // insert or delete, and a common suffix — cheaper to state
            // directly than to recurse for.
            emit_single_edit(builder, left, right, l0, l1, r0, r1);
            continue;
        }
        // Pushed in reverse of emission order: left half, then the snake the
        // two halves meet on, then the right half.
        stack.push({ kind: 'split', l0: snake.x1, l1, r0: snake.y1, r1 });
        stack.push({ kind: 'emit', op: 'equal', count: snake.x1 - snake.x0 });
        stack.push({ kind: 'split', l0, l1: snake.x0, r0, r1: snake.y0 });
    }
    return { ops: builder.ops(), degraded: false };
}

/**
 * The one-edit case of the divide step.
 *
 * With a common prefix and suffix trimmed off, `n` and `m` differ by at most
 * one and the remainder is a single insert or delete.
 */
function emit_single_edit(
    builder: OpBuilder,
    left: Uint32Array,
    right: Uint32Array,
    l0: number,
    l1: number,
    r0: number,
    r1: number,
): void {
    let prefix = 0;
    while (l0 + prefix < l1 && r0 + prefix < r1 && left[l0 + prefix] === right[r0 + prefix]) {
        prefix++;
    }
    builder.emit('equal', prefix);
    const remaining_left = l1 - l0 - prefix;
    const remaining_right = r1 - r0 - prefix;
    const shared = Math.min(remaining_left, remaining_right);
    if (remaining_left > remaining_right) builder.emit('delete', 1);
    else if (remaining_right > remaining_left) builder.emit('insert', 1);
    builder.emit('equal', shared);
}

/**
 * Accumulates ops in emission order, coalescing adjacent runs of a kind.
 *
 * The divide-and-conquer walk produces the script in fragments — a snake here,
 * a single edit there — and consumers downstream reason about runs, so the
 * joining has to happen somewhere. Doing it on the way in keeps the op list
 * proportional to the number of hunks rather than to the number of rows.
 */
class OpBuilder {
    private readonly emitted: { kind: 'equal' | 'delete' | 'insert'; count: number }[] = [];

    emit(kind: 'equal' | 'delete' | 'insert', count: number): void {
        if (count <= 0) return;
        const last = this.emitted[this.emitted.length - 1];
        if (last?.kind === kind) last.count += count;
        else this.emitted.push({ kind, count });
    }

    ops(): { kind: 'equal' | 'delete' | 'insert'; count: number }[] {
        return this.emitted;
    }
}

/** Where the forward and reverse frontiers met, and what it cost to get there. */
interface MiddleSnake {
    /** Start of the shared run, in each side's coordinates. */
    readonly x0: number;
    readonly y0: number;
    /** End of the shared run, exclusive. */
    readonly x1: number;
    readonly y1: number;
    /** Edit distance of the whole sub-problem this snake splits. */
    readonly distance: number;
}

/**
 * The two frontier buffers the middle-snake search needs, allocated once.
 *
 * Reused across every step of the divide-and-conquer walk. The buffers cover
 * only diagonals reachable within the whole edit-distance budget; sub-problems
 * use the same fixed offset, and allocating per step would put the garbage
 * collector in the inner loop.
 */
class MiddleSnakeFrontiers {
    private readonly forward: Int32Array;
    private readonly reverse: Int32Array;
    private readonly offset: number;

    constructor(max_distance: number) {
        const width = 2 * max_distance + 3;
        this.forward = new Int32Array(width);
        this.reverse = new Int32Array(width);
        this.offset = max_distance + 1;
    }

    /**
     * Find the middle snake of `left[l0, l1)` against `right[r0, r1)`.
     *
     * Runs the forward frontier from the top-left and the reverse frontier from
     * the bottom-right one step at a time; the first time they overlap on a
     * diagonal, that overlap is on a shortest edit path, and its snake splits
     * the problem into two strictly smaller ones. Returns undefined if the
     * frontiers cannot meet within the distance budget or the shared cumulative
     * work ceiling, which is the caller's signal to degrade to positional.
     */
    async find(
        left: Uint32Array,
        right: Uint32Array,
        l0: number,
        l1: number,
        r0: number,
        r1: number,
        /** Edit distance still affordable; searching past it is wasted work
         *  because the caller degrades either way. */
        budget: number,
        work_state: MyersWorkState,
        is_cancelled: () => boolean,
    ): Promise<MiddleSnake | undefined> {
        if (is_cancelled()) throw new AlignmentCancelledError();
        const n = l1 - l0;
        const m = r1 - r0;
        const delta = n - m;
        if (Math.abs(delta) > budget) return undefined;
        const odd = (delta & 1) !== 0;
        // Each search step d resolves an edit distance of about 2d, so a
        // budget of B is exhausted by the time d reaches B/2. The `+ 1` keeps
        // the odd-delta case reachable, where step d proves a distance of
        // 2d - 1; the exact distance is re-checked at each return site.
        const half = Math.min(Math.ceil((n + m) / 2), Math.floor(budget / 2) + 1);
        const offset = this.offset;
        const forward = this.forward;
        const reverse = this.reverse;
        forward[offset + 1] = 0;
        reverse[offset + 1] = 0;
        const checkpoint = async (): Promise<void> => {
            await yield_to_event_loop();
            work_state.sinceCheckpoint = 0;
            if (is_cancelled()) throw new AlignmentCancelledError();
        };

        for (let d = 0; d <= half; d++) {
            for (let k = -d; k <= d; k += 2) {
                if (work_state.ceiling.used >= work_state.ceiling.limit) return undefined;
                work_state.ceiling.used += 1;
                work_state.sinceCheckpoint += 1;
                if (work_state.sinceCheckpoint >= MYERS_WORK_PER_CHECKPOINT) {
                    await checkpoint();
                }
                const index = offset + k;
                let x = (k === -d || (k !== d && forward[index - 1] < forward[index + 1]))
                    ? forward[index + 1]
                    : forward[index - 1] + 1;
                let y = x - k;
                const snake_start_x = x;
                const snake_start_y = y;
                while (x < n && y < m && left[l0 + x] === right[r0 + y]) {
                    if (work_state.ceiling.used >= work_state.ceiling.limit) return undefined;
                    work_state.ceiling.used += 1;
                    work_state.sinceCheckpoint += 1;
                    if (work_state.sinceCheckpoint >= MYERS_WORK_PER_CHECKPOINT) {
                        await checkpoint();
                    }
                    x++;
                    y++;
                }
                forward[index] = x;
                // On an odd delta the forward frontier is the one that can
                // overtake a reverse path already laid down at d-1.
                if (odd && k >= delta - (d - 1) && k <= delta + (d - 1)) {
                    if (x + reverse[offset + delta - k] >= n) {
                        // d only grows, so a distance over budget here means
                        // every later overlap is over budget too: give up now.
                        if (2 * d - 1 > budget) return undefined;
                        return {
                            x0: l0 + snake_start_x,
                            y0: r0 + snake_start_y,
                            x1: l0 + x,
                            y1: r0 + y,
                            distance: 2 * d - 1,
                        };
                    }
                }
            }
            for (let k = -d; k <= d; k += 2) {
                if (work_state.ceiling.used >= work_state.ceiling.limit) return undefined;
                work_state.ceiling.used += 1;
                work_state.sinceCheckpoint += 1;
                if (work_state.sinceCheckpoint >= MYERS_WORK_PER_CHECKPOINT) {
                    await checkpoint();
                }
                const index = offset + k;
                let x = (k === -d || (k !== d && reverse[index - 1] < reverse[index + 1]))
                    ? reverse[index + 1]
                    : reverse[index - 1] + 1;
                let y = x - k;
                const snake_start_x = x;
                const snake_start_y = y;
                while (
                    x < n && y < m
                    && left[l1 - 1 - x] === right[r1 - 1 - y]
                ) {
                    if (work_state.ceiling.used >= work_state.ceiling.limit) return undefined;
                    work_state.ceiling.used += 1;
                    work_state.sinceCheckpoint += 1;
                    if (work_state.sinceCheckpoint >= MYERS_WORK_PER_CHECKPOINT) {
                        await checkpoint();
                    }
                    x++;
                    y++;
                }
                reverse[index] = x;
                if (!odd && k >= delta - d && k <= delta + d) {
                    if (x + forward[offset + delta - k] >= n) {
                        if (2 * d > budget) return undefined;
                        // Reverse coordinates count from the end; flip them
                        // back so the caller only ever sees forward ones.
                        return {
                            x0: l1 - x,
                            y0: r1 - y,
                            x1: l1 - snake_start_x,
                            y1: r1 - snake_start_y,
                            distance: 2 * d,
                        };
                    }
                }
            }
        }
        return undefined;
    }
}

/**
 * Align a matched sheet pair by content.
 *
 * Hashes both sides, trims the common prefix and suffix (which on an ordinary
 * edit removes nearly everything before the expensive step), then Myers-diffs
 * the remaining middle. Cost scales with the number of differences, not the
 * file size, so two similar million-row files align quickly and two unrelated
 * ones hit the effort cap and degrade to positional.
 */
export async function align_sheet(
    original: DataSource,
    modified: DataSource,
    pairing: SheetPairing,
    options: AlignSheetOptions = {},
): Promise<SheetAlignment> {
    if (pairing.status !== 'matched') {
        throw new Error('align_sheet requires a matched sheet pairing.');
    }
    const original_sheet = original.meta().sheets[pairing.originalIndex];
    const modified_sheet = modified.meta().sheets[pairing.modifiedIndex];
    if (!original_sheet || !modified_sheet) {
        throw new RangeError('sheet pairing indexes a missing sheet');
    }
    // Before any work, not only at checkpoints. A sheet small enough to hash
    // without reaching one — an empty side, or a handful of rows — otherwise
    // ran to completion after the user had already cancelled, and a workbook
    // of such sheets ignored Cancel entirely.
    if (options.isCancelled?.()) throw new AlignmentCancelledError();
    const original_rows = original_sheet.rowCount;
    const modified_rows = modified_sheet.rowCount;
    const column_count = Math.max(original_sheet.columnCount, modified_sheet.columnCount);
    const total_rows = original_rows + modified_rows;
    const max_distance = options.maxEditDistance ?? DEFAULT_MAX_EDIT_DISTANCE;
    const hash_work: HashWorkState = { sinceCheckpoint: 0 };

    const stored = stored_row_pair(original, modified, pairing);
    if (stored !== undefined) {
        const aligned = await align_stored_rows(
            stored, original, modified, pairing, original_rows, modified_rows, max_distance, options,
        );
        if (aligned !== undefined) return aligned;
    }

    for (let attempt = 0; attempt < ROW_HASH_SEEDS.length; attempt++) {
        // The first scan owns user-visible progress. A collision retry starts
        // only after that scan reached its end, so reporting its rows from zero
        // would make the progress bar run backwards.
        const hash_options = attempt === 0 && stored === undefined
            ? options
            : { ...options, onProgress: undefined };
        const seed = ROW_HASH_SEEDS[attempt];
        const original_hashes = await hash_side(
            original,
            pairing.originalIndex,
            original_rows,
            column_count,
            seed,
            0,
            total_rows,
            hash_options,
            hash_work,
        );
        const modified_hashes = await hash_side(
            modified,
            pairing.modifiedIndex,
            modified_rows,
            column_count,
            seed,
            original_rows,
            total_rows,
            hash_options,
            hash_work,
        );

        // Trim matching ends. Cheap, and on a normal edit it leaves the Myers step
        // a handful of rows regardless of how large the file is.
        const { prefix, suffix } = matching_ends(original_hashes, modified_hashes);
        const script = await myers_diff(
            original_hashes.subarray(prefix, original_rows - suffix),
            modified_hashes.subarray(prefix, modified_rows - suffix),
            max_distance,
            options,
        );

        // A degraded alignment is positional and means "these files do not
        // correspond". Hunting moves inside it would spend real time decorating an
        // answer already known to be meaningless, and would produce a misleading
        // hybrid where some rows are move-eligible and the positional body is not.
        if (script.degraded) {
            return positional_degraded_alignment(
                original,
                modified,
                pairing,
                original_sheet,
                modified_sheet,
                options,
            );
        }

        const initial_rows = await build_rows(
            script,
            prefix,
            suffix,
            original_rows,
            modified_rows,
            options,
        );
        const detected = await detect_moves(
            original,
            modified,
            pairing,
            initial_rows,
            original_hashes,
            modified_hashes,
            options,
            (candidates, claim) => verify_exact_move_candidates(
                original, modified, pairing, candidates, claim, options,
            ),
        );
        if (detected.hashCollision) continue;
        const { rows, movedRowIndices, moveSearchTruncated } = detected;
        const counted = await count_changes(
            original,
            modified,
            pairing,
            original_sheet,
            modified_sheet,
            rows,
            options,
            original_hashes,
            modified_hashes,
        );
        if (!counted.hashCollision) {
            return {
                rows,
                degraded: false,
                movedRowIndices,
                moveSearchTruncated,
                ...changes_without_collision(counted),
            };
        }
    }

    // Every independent selector collided on an exact mismatch. Positional is
    // less clever but exact: do not publish a row pairing no seed could validate.
    return positional_degraded_alignment(
        original,
        modified,
        pairing,
        original_sheet,
        modified_sheet,
        options,
    );
}

/** How many rows the two sides share at their start, and at their end after that. */
function matching_ends(
    original: Uint32Array,
    modified: Uint32Array,
): { prefix: number; suffix: number } {
    const shortest = Math.min(original.length, modified.length);
    let prefix = 0;
    while (prefix < shortest && original[prefix] === modified[prefix]) prefix++;
    let suffix = 0;
    while (
        suffix < shortest - prefix
        && original[original.length - 1 - suffix] === modified[modified.length - 1 - suffix]
    ) suffix++;
    return { prefix, suffix };
}

/** Runs `work` to its end, giving the event loop a turn when one is due at a yield. */
async function run_in_turns<T>(
    work: Generator<void, T>,
    turn: () => Promise<void> | undefined,
): Promise<T> {
    return alignment_source_read(async () => {
        for (;;) {
            const step = work.next();
            if (step.done) return step.value;
            const waiting = turn();
            if (waiting !== undefined) await waiting;
        }
    });
}

/** Throws once cancelled, and gives the event loop a turn after `STORED_TURN_MS` of work. */
function turn_giver(is_cancelled: () => boolean): () => Promise<void> | undefined {
    let began = performance.now();
    const check = () => { if (is_cancelled()) throw new AlignmentCancelledError(); };
    return () => {
        check();
        if (performance.now() - began < STORED_TURN_MS) return undefined;
        return new Promise<void>((resolve) => { setImmediate(resolve); }).then(() => {
            began = performance.now();
            check();
        });
    };
}

/**
 * `align_sheet` for two sheets whose rows are stored alike: the same trim,
 * diff and move search over hashes of the rows as they are stored. Each side
 * is read once for them and once more to compare the pairs of rows, and a side
 * whose moved rows are scattered once again for those (see `same_rows`).
 * Where the diff gives up, rows are placed by what they hold instead.
 *
 * Undefined when two different rows were paired because their hashes agree.
 * The caller then compares raw cells, with other hashes.
 */
async function align_stored_rows(
    stored: StoredRowPair,
    original: DataSource,
    modified: DataSource,
    pairing: Extract<SheetPairing, { status: 'matched' }>,
    original_rows: number,
    modified_rows: number,
    max_distance: number,
    options: AlignSheetOptions,
): Promise<SheetAlignment | undefined> {
    const turn = turn_giver(options.isCancelled ?? NEVER_CANCELLED);
    // Building rows does far less per row than reading them, so a checkpoint
    // at every few thousand would mostly wait.
    const row_options = {
        ...options,
        rowsPerCheckpoint: options.rowsPerCheckpoint ?? STORED_ROWS_PER_CHECKPOINT,
    };
    const ids = await run_in_turns(row_ids(
        await hash_stored_rows(stored, original_rows, modified_rows, turn, options),
        original_rows,
    ), turn);
    const { prefix, suffix } = matching_ends(ids.original, ids.modified);
    const middle: RowIds = {
        original: ids.original.subarray(prefix, original_rows - suffix),
        modified: ids.modified.subarray(prefix, modified_rows - suffix),
        count: ids.count,
    };
    // A diff sure to exceed its distance limit is not begun.
    const too_far = await run_in_turns(too_far_apart(middle, max_distance), turn);
    const script = too_far
        ? undefined
        : await myers_diff(middle.original, middle.modified, max_distance, options);
    let rows: readonly AlignedRow[];
    let placed: PlacedRows | undefined;
    if (script !== undefined && !script.degraded) {
        rows = await build_rows(
            script, prefix, suffix, original_rows, modified_rows, row_options,
        );
    } else {
        // The work of a diff that was not begun is free to use, unless the
        // numbers of rows alone would have ended it. No pair is to take longer
        // than the diff and a comparison by position would have.
        const lengths_apart = Math.abs(original_rows - modified_rows);
        const ceiling = {
            limit: too_far && lengths_apart <= max_distance
                ? MYERS_TOTAL_WORK_CEILING
                : PLACEMENT_WORK_PER_ROW * (original_rows + modified_rows),
            used: 0,
        };
        placed = await place_by_content(
            middle, prefix, suffix, turn, max_distance,
            (left, right, all) => myers_diff(
                left, right, max_distance, options,
                all
                    ? { limit: Math.max(LEAST_WHOLE_PLACEMENT_WORK, ceiling.limit * WHOLE_PLACEMENT_SHARE), used: 0 }
                    : ceiling,
            ),
        );
        if (placed === undefined) {
            rows = identity_alignment(original_rows, modified_rows);
            const counted = await count_stored_changes(stored, rows, [], turn);
            return {
                rows,
                degraded: true,
                movedRowIndices: [],
                moveSearchTruncated: false,
                ...changes_without_collision(counted),
            };
        }
        rows = placed.rows;
    }
    const detected = await detect_moves(
        original, modified, pairing, rows, ids.original, ids.modified, row_options,
        // Every pair is compared below, and a wrong one discards them all.
        async (candidates, claim) => {
            for (const { originalRow, modifiedRow } of candidates) claim(originalRow, modifiedRow);
            return false;
        },
    );
    const moved = placed === undefined
        ? detected.movedRowIndices
        : all_moved_rows(detected.rows, detected.movedRowIndices, placed.origins);
    const counted = await count_stored_changes(stored, detected.rows, moved, turn, ids);
    if (counted.hashCollision) return undefined;
    return {
        rows: detected.rows,
        degraded: false,
        movedRowIndices: moved,
        moveSearchTruncated: detected.moveSearchTruncated,
        ...changes_without_collision(counted),
    };
}

/** The hashes of both sides' rows, the original's first. */
async function hash_stored_rows(
    stored: StoredRowPair,
    original_rows: number,
    modified_rows: number,
    turn: () => Promise<void> | undefined,
    options: AlignSheetOptions,
): Promise<RowHashes> {
    const total = original_rows + modified_rows;
    const hashes = { a: new Int32Array(total), b: new Int32Array(total) };
    const step = options.rowsPerCheckpoint === undefined
        ? STORED_ROWS_PER_PROGRESS
        : rows_per_checkpoint(options.rowsPerCheckpoint);
    for (const [side, rows, offset] of [
        ['original', original_rows, 0],
        ['modified', modified_rows, original_rows],
    ] as const) {
        for (let start = 0; start < rows; start += step) {
            const count = Math.min(step, rows - start);
            await run_in_turns(stored.hash_rows(side, start, count, hashes, offset), turn);
            if (count === step) options.onProgress?.(offset + start + count, total);
        }
    }
    return hashes;
}

/**
 * `count_changes` for rows compared as they are stored, `moved` being the grid
 * rows that moved. With `ids`, two rows paired as equal that turn out to
 * differ are a hash collision.
 */
async function count_stored_changes(
    stored: StoredRowPair,
    rows: readonly AlignedRow[],
    moved: readonly number[],
    turn: () => Promise<void> | undefined,
    ids?: RowIds,
): Promise<CountedChanges> {
    const changes = {
        addedRows: 0,
        deletedRows: 0,
        changedCells: 0,
        changedRowIndices: [] as number[],
        hashCollision: false,
    };
    // Rows that stayed are in the same order on both sides, so each side is
    // read once for them. Rows that moved are kept apart: at most
    // `MOVE_SEARCH_LIMIT` of those differ, and the rest are equal by their ids.
    // Where most rows moved, equal ones that stayed are taken with them: a
    // re-sorted file is not read once more for the few still in order.
    const mostly_moved = moved.length * 2 > rows.length;
    const stayed = new Uint32Array(rows.length);
    const same = new Uint32Array(mostly_moved ? rows.length : moved.length);
    const edited: number[] = [];
    let stayed_count = 0;
    let same_count = 0;
    for (let grid_row = 0, next = 0; grid_row < rows.length; grid_row++) {
        const row = rows[grid_row];
        if (row.modified === ABSENT) changes.deletedRows++;
        else if (row.original === ABSENT) changes.addedRows++;
        else {
            const has_moved = moved[next] === grid_row;
            if (has_moved) next++;
            const equal = ids?.original[row.original] === ids?.modified[row.modified];
            if (equal && (has_moved || mostly_moved)) same[same_count++] = grid_row;
            else if (has_moved) edited.push(grid_row);
            else stayed[stayed_count++] = grid_row;
        }
        if (grid_row % STORED_ROWS_PER_CHECKPOINT === STORED_ROWS_PER_CHECKPOINT - 1) await turn();
    }
    const originals = (grid_rows: Uint32Array) => grid_rows.map((row) => rows[row].original);
    const modifieds = (grid_rows: Uint32Array) => grid_rows.map((row) => rows[row].modified);

    for (const grid_rows of [stayed.subarray(0, stayed_count), Uint32Array.from(edited)]) {
        for (let next = 0; next < grid_rows.length;) {
            const batch = grid_rows.subarray(next, next + stored.rows_per_comparison);
            const [original, modified] = [originals(batch), modifieds(batch)];
            const counts = new Uint32Array(batch.length);
            if (!await run_in_turns(stored.count_differences(original, modified, counts), turn)) continue;
            next += batch.length;
            for (let i = 0; i < batch.length; i++) {
                if (counts[i] === 0) continue;
                changes.changedCells += counts[i];
                changes.changedRowIndices.push(batch[i]);
                if (ids !== undefined && ids.original[original[i]] === ids.modified[modified[i]]) {
                    changes.hashCollision = true;
                }
            }
        }
    }
    if (edited.length > 0) changes.changedRowIndices.sort((left, right) => left - right);
    if (same_count > 0 && !changes.hashCollision) {
        const grid_rows = same.subarray(0, same_count);
        await turn();
        changes.hashCollision = !await run_in_turns(
            stored.same_rows(originals(grid_rows), modifieds(grid_rows)), turn,
        );
    }
    return changes;
}

/** The grid rows `place_by_content` moved, with the ones found after it. */
function all_moved_rows(
    rows: readonly AlignedRow[],
    found: readonly number[],
    origins: Int32Array,
): number[] {
    const moved: number[] = [];
    let next = 0;
    for (let row = 0; row < rows.length; row++) {
        if (found[next] === row) next++;
        else if (rows[row].modified === ABSENT || origins[rows[row].modified] === ABSENT) continue;
        moved.push(row);
    }
    return moved;
}

function changes_without_collision(counted: CountedChanges): Pick<
    SheetAlignment,
    'addedRows' | 'deletedRows' | 'changedCells' | 'changedRowIndices'
> {
    const { hashCollision: _hash_collision, ...changes } = counted;
    return changes;
}

async function positional_degraded_alignment(
    original: DataSource,
    modified: DataSource,
    pairing: Extract<SheetPairing, { status: 'matched' }>,
    original_sheet: SheetMeta,
    modified_sheet: SheetMeta,
    options: AlignSheetOptions,
): Promise<SheetAlignment> {
    const rows = identity_alignment(original_sheet.rowCount, modified_sheet.rowCount);
    return {
        rows,
        degraded: true,
        movedRowIndices: [],
        moveSearchTruncated: false,
        ...changes_without_collision(await count_changes(
            original,
            modified,
            pairing,
            original_sheet,
            modified_sheet,
            rows,
            options,
        )),
    };
}

/**
 * Expand a trimmed edit script back into full-file aligned rows.
 *
 * A Myers script has no concept of a *modified* row: editing a cell in place is
 * a delete of the old row immediately followed by an insert of the new one. So
 * adjacent delete/insert runs are paired up here, which is what turns them back
 * into one changed row rather than a deletion and an addition sitting on top of
 * each other. Only adjacent runs pair — a row deleted here and a similar row
 * inserted far below is a move, and stays a delete plus an add.
 */
async function build_rows(
    script: EditScript,
    prefix: number,
    suffix: number,
    original_rows: number,
    modified_rows: number,
    options: AlignSheetOptions,
): Promise<AlignedRow[]> {
    const rows: AlignedRow[] = [];
    const checkpoint = rows_per_checkpoint(options.rowsPerCheckpoint);
    const is_cancelled = options.isCancelled ?? NEVER_CANCELLED;
    let since_checkpoint = 0;
    const charge_work = (): Promise<void> | undefined => {
        since_checkpoint += 1;
        if (since_checkpoint < checkpoint) return undefined;
        since_checkpoint = 0;
        return yield_to_event_loop().then(() => {
            if (is_cancelled()) throw new AlignmentCancelledError();
        });
    };
    for (let row = 0; row < prefix; row++) {
        rows.push({ original: row, modified: row });
        const yielding = charge_work();
        if (yielding !== undefined) await yielding;
    }
    let original_row = prefix;
    let modified_row = prefix;
    const ops = script.ops;
    for (let index = 0; index < ops.length; index++) {
        const op = ops[index];
        const op_yield = charge_work();
        if (op_yield !== undefined) await op_yield;
        if (op.kind === 'equal') {
            for (let step = 0; step < op.count; step++) {
                rows.push({ original: original_row++, modified: modified_row++ });
                const yielding = charge_work();
                if (yielding !== undefined) await yielding;
            }
            continue;
        }
        // Collect the whole delete/insert cluster at this point, in either
        // order, so `a→b` and its mirror both read as one changed row.
        let deletes = 0;
        let inserts = 0;
        let scan = index;
        while (scan < ops.length && ops[scan].kind !== 'equal') {
            if (ops[scan].kind === 'delete') deletes += ops[scan].count;
            else inserts += ops[scan].count;
            scan++;
            const yielding = charge_work();
            if (yielding !== undefined) await yielding;
        }
        index = scan - 1;
        const paired = Math.min(deletes, inserts);
        for (let step = 0; step < paired; step++) {
            rows.push({ original: original_row++, modified: modified_row++ });
            const yielding = charge_work();
            if (yielding !== undefined) await yielding;
        }
        for (let step = paired; step < deletes; step++) {
            rows.push({ original: original_row++, modified: ABSENT });
            const yielding = charge_work();
            if (yielding !== undefined) await yielding;
        }
        for (let step = paired; step < inserts; step++) {
            rows.push({ original: ABSENT, modified: modified_row++ });
            const yielding = charge_work();
            if (yielding !== undefined) await yielding;
        }
    }
    for (let step = 0; step < suffix; step++) {
        rows.push({
            original: original_rows - suffix + step,
            modified: modified_rows - suffix + step,
        });
        const yielding = charge_work();
        if (yielding !== undefined) await yielding;
    }
    return rows;
}

interface CountedChanges extends Pick<
    SheetAlignment,
    'addedRows' | 'deletedRows' | 'changedCells' | 'changedRowIndices'
> {
    /** A paired row selected as equal by this attempt's hash differed exactly. */
    readonly hashCollision: boolean;
}

/**
 * Count added/deleted/changed over the aligned rows, confirming paired rows by
 * actual cell equality. Move candidates have already passed the same exact-cell
 * policy; this pass reports edits but cannot restore one-sided rows after a move
 * claim, which is why move verification happens before `claim()`.
 *
 * When hashes are supplied it also validates every paired selector equality.
 * A collision makes the entire hash-selected alignment unsafe, so the caller
 * discards the attempt and retries rather than publishing a plausible wrong row.
 */
async function count_changes(
    original: DataSource,
    modified: DataSource,
    pairing: Extract<SheetPairing, { status: 'matched' }>,
    original_sheet: SheetMeta,
    modified_sheet: SheetMeta,
    rows: readonly AlignedRow[],
    options: AlignSheetOptions,
    original_hashes?: Uint32Array,
    modified_hashes?: Uint32Array,
): Promise<CountedChanges> {
    let added = 0;
    let deleted = 0;
    let changed_cells = 0;
    let hash_collision = false;
    const changed_row_indices: number[] = [];
    const column_count = Math.max(original_sheet.columnCount, modified_sheet.columnCount);
    const checkpoint = rows_per_checkpoint(options.rowsPerCheckpoint);
    const is_cancelled = options.isCancelled ?? NEVER_CANCELLED;
    let since_checkpoint = 0;
    let cells_since_checkpoint = 0;
    let grid_row = 0;
    while (grid_row < rows.length) {
        const original_indices: number[] = [];
        const modified_indices: number[] = [];
        const grid_rows: number[] = [];
        while (grid_row < rows.length && original_indices.length < HASH_READ_BATCH) {
            const row = rows[grid_row];
            if (row.modified === ABSENT) deleted++;
            else if (row.original === ABSENT) added++;
            else {
                original_indices.push(row.original);
                modified_indices.push(row.modified);
                grid_rows.push(grid_row);
            }
            grid_row += 1;
            since_checkpoint += 1;
            if (since_checkpoint >= checkpoint) break;
        }

        if (original_indices.length > 0) {
            const [original_result, modified_result] = await alignment_source_pair(
                (cancelled) => read_source_raw_rows_indexed_async(
                    original,
                    pairing.originalIndex,
                    original_indices,
                    cancelled,
                ),
                (cancelled) => read_source_raw_rows_indexed_async(
                    modified,
                    pairing.modifiedIndex,
                    modified_indices,
                    cancelled,
                ),
                is_cancelled,
            );
            const original_batch = original_result.rows;
            const modified_batch = modified_result.rows;
            for (let offset = 0; offset < original_indices.length; offset++) {
                const original_row = original_batch[offset] ?? [];
                const modified_row = modified_batch[offset] ?? [];
                let row_changed = false;
                for (let col = 0; col < column_count; col++) {
                    const equal = cells_exactly_equal(
                        original_row[col],
                        modified_row[col],
                        is_cancelled,
                    );
                    const exactly_equal = typeof equal === 'boolean'
                        ? equal
                        : await alignment_source_read(() => equal);
                    if (!exactly_equal) {
                        changed_cells++;
                        row_changed = true;
                    }
                    cells_since_checkpoint += 1;
                    if (cells_since_checkpoint >= CHANGE_CELLS_PER_CHECKPOINT) {
                        cells_since_checkpoint = 0;
                        await yield_to_event_loop();
                        if (is_cancelled()) throw new AlignmentCancelledError();
                    }
                }
                if (row_changed) {
                    changed_row_indices.push(grid_rows[offset]);
                    if (
                        original_hashes !== undefined
                        && modified_hashes !== undefined
                        && original_hashes[original_indices[offset]]
                            === modified_hashes[modified_indices[offset]]
                    ) hash_collision = true;
                }
            }
        }

        if (since_checkpoint >= checkpoint) {
            since_checkpoint -= checkpoint;
            await yield_to_event_loop();
            if (options.isCancelled?.()) throw new AlignmentCancelledError();
        }
    }
    return {
        addedRows: added,
        deletedRows: deleted,
        changedCells: changed_cells,
        changedRowIndices: changed_row_indices,
        hashCollision: hash_collision,
    };
}

/** One side's unpaired row, with where it sits in the unified grid. */
interface Leftover {
    /** Row index into its own side's row space. */
    readonly row: number;
    /** Index into the aligned `rows` array. */
    readonly gridRow: number;
}

/**
 * A candidate row normalized once: exact comparison text and move-score weight.
 *
 * Scoring is quadratic in the candidate count, so normalizing inside the
 * comparison would re-derive the same row's text once per row it is scored
 * against — O(n*m*columns) string extraction for O(n+m) distinct rows.
 */
interface WeightedCandidateCell {
    readonly column: number;
    readonly text: string;
    readonly weight: number;
}

interface CandidateRow {
    /** Positive-weight cells plus explicit zero-weight identities. Ordinary blank
     *  cells are omitted so sparse rows stay sparse during quadratic scoring. */
    readonly cells: readonly WeightedCandidateCell[];
    /** Total comparison weight, the similarity denominator. Not an integer risk:
     *  a sum over cells could exceed 2^32 on a pathological row, and JS numbers
     *  carry that exactly where a Uint32 would wrap. */
    readonly length: number;
}

function comparison_cell_weight(cell: ComparisonCell): number {
    return cell?.rawByteLength ?? cell?.raw?.length ?? 0;
}

function normalize_candidate(
    cells: readonly (RawCell | null)[] | undefined,
    column_count: number,
    work: MoveWorkState,
    is_cancelled: () => boolean,
): CandidateRow | Promise<CandidateRow> {
    const normalized: WeightedCandidateCell[] = [];
    let length = 0;
    const materialized = visit_materialized_comparison_cells(
        Math.min(column_count, cells?.length ?? 0),
        (column) => {
            if (work.eagerCeiling.used >= work.eagerCeiling.limit) {
                exhaust_move_work(is_cancelled);
            }
            if (work.normalizedCells.used >= work.normalizedCells.limit) {
                exhaust_move_work(is_cancelled);
            }
            work.normalizedCells.used += 1;
            return cells?.[column];
        },
        is_cancelled,
        (text, column) => {
            const cell = cells?.[column];
            const weight = comparison_cell_weight(cell);
            const retain = () => {
                if (weight > 0 || has_cell_comparison_identity(cell)) {
                    normalized.push({ column, text, weight });
                }
                length += weight;
            };
            const charged = charge_move_eager_work(work, text.length + 1, is_cancelled);
            if (charged === undefined) retain();
            else return charged.then(retain);
        },
    );
    const finish = (): CandidateRow => ({ cells: normalized, length });
    return materialized === undefined ? finish() : materialized.then(finish);
}

async function normalize_candidates(
    rows: readonly (readonly (RawCell | null)[])[],
    column_count: number,
    work: MoveWorkState,
    is_cancelled: () => boolean,
): Promise<CandidateRow[]> {
    const normalized: CandidateRow[] = [];
    for (const cells of rows) {
        const candidate = normalize_candidate(cells, column_count, work, is_cancelled);
        const then = (
            typeof candidate === 'object' && candidate !== null
        ) || typeof candidate === 'function'
            ? (candidate as PromiseLike<CandidateRow>).then
            : undefined;
        normalized.push(typeof then === 'function'
            ? await alignment_source_read(() => Promise.resolve(candidate))
            : candidate as CandidateRow);
    }
    return normalized;
}

async function read_and_normalize_candidates(
    source: DataSource,
    sheet_index: number,
    rows: readonly number[],
    column_count: number,
    work: MoveWorkState,
    is_cancelled: () => boolean,
): Promise<CandidateRow[]> {
    if (source.read_raw_columns_indexed_async !== undefined) {
        const result = await read_source_raw_rows_indexed_async(
            source,
            sheet_index,
            rows,
            is_cancelled,
        );
        return normalize_candidates(result.rows, column_count, work, is_cancelled);
    }

    const sheet_width = source.meta().sheets[sheet_index].columnCount;
    // The compatibility adapter materializes one complete row even when the
    // row is wider than its normal cell-sized batch. Refuse that optional work
    // before it can allocate beyond the phase's complete admission ceiling.
    if (sheet_width > work.normalizedCells.limit) exhaust_move_work(is_cancelled);
    const rows_per_batch = Math.max(1, Math.floor(
        MOVE_NORMALIZATION_READ_CELLS_PER_BATCH / Math.max(1, sheet_width),
    ));
    const normalized: CandidateRow[] = [];
    for (let start = 0; start < rows.length; start += rows_per_batch) {
        const result = await read_source_raw_rows_indexed_async(
            source,
            sheet_index,
            rows.slice(start, start + rows_per_batch),
            is_cancelled,
        );
        normalized.push(...await normalize_candidates(
            result.rows,
            column_count,
            work,
            is_cancelled,
        ));
    }
    return normalized;
}

/**
 * How strongly two rows resemble each other, or 0 if not enough to call one a
 * move of the other.
 *
 * Length-weighted after git's `src_copied / max_size`: matched ordinary text
 * uses characters, while a deferred binary uses its source byte length. The
 * matched weight must be at least half the longer row's. The ratio is returned
 * rather than a verdict because it also ranks candidates against one another.
 *
 * Matching is *whole-cell* — a cell contributes its length only when both
 * sides' text is exactly equal. Cell *counts* (what xlCompare uses) were
 * rejected because a 3-column row could then only score 0, 33, 67 or 100%, a
 * cliff sitting right on the threshold. The cost is that a row whose content
 * lives in one large edited cell scores near zero and is not detected as a
 * move. That fails safely: an undetected move stays a delete plus an add,
 * exactly the behavior before this pass existed, never a wrong pairing.
 * Catching it would need intra-cell chunk matching — a second diff algorithm
 * with its own effort cap.
 */
interface SimilarityResult {
    readonly similarity: number;
    readonly eagerWork: number;
}

function similarity_of(left: CandidateRow, right: CandidateRow): SimilarityResult {
    const max_total = Math.max(left.length, right.length);
    let eager_work = 0;
    // Ordinary blank rows have no cells and remain identical. Explicit
    // zero-weight identities (for example, empty binary payloads) must agree;
    // otherwise different values with empty previews would be paired as moves.
    if (max_total === 0) {
        if (left.cells.length !== right.cells.length) {
            return { similarity: 0, eagerWork: 1 };
        }
        for (let index = 0; index < left.cells.length; index++) {
            eager_work += 1;
            const cell = left.cells[index];
            const other = right.cells[index];
            if (cell.column !== other.column) {
                return { similarity: 0, eagerWork: eager_work };
            }
            if (cell.text.length === other.text.length) eager_work += cell.text.length;
            if (cell.text !== other.text) {
                return { similarity: 0, eagerWork: eager_work };
            }
        }
        return { similarity: 1, eagerWork: eager_work };
    }
    let matched = 0;
    let left_index = 0;
    let right_index = 0;
    while (left_index < left.cells.length && right_index < right.cells.length) {
        eager_work += 1;
        const left_cell = left.cells[left_index];
        const right_cell = right.cells[right_index];
        if (left_cell.column < right_cell.column) {
            left_index++;
            continue;
        }
        if (right_cell.column < left_cell.column) {
            right_index++;
            continue;
        }
        if (left_cell.text.length === right_cell.text.length) {
            eager_work += left_cell.text.length;
        }
        if (left_cell.text === right_cell.text) {
            matched += Math.min(left_cell.weight, right_cell.weight);
        }
        left_index++;
        right_index++;
    }
    // Every column is scored, with no early exit once the threshold is
    // cleared: the score also ranks candidates against each other, so
    // stopping at the verdict would flatten every survivor to "at least
    // half" and leave only displacement to choose between a 50% match and a
    // 95% one.
    return {
        similarity: is_at_least_half(matched, max_total) ? matched / max_total : 0,
        eagerWork: eager_work,
    };
}

interface ExactMoveCandidate {
    readonly originalRow: number;
    readonly modifiedRow: number;
}

/** Verify hash-selected candidates in sparse bounded batches before they can
 * consume one-sided rows. A rejected selector reports a collision so the
 * caller can retry with an independent hash instead of searching a bucket
 * quadratically or stranding a later exact row behind the collision. */
async function verify_exact_move_candidates(
    original: DataSource,
    modified: DataSource,
    pairing: Extract<SheetPairing, { status: 'matched' }>,
    candidates: readonly ExactMoveCandidate[],
    claim: (original_row: number, modified_row: number) => void,
    options: AlignSheetOptions,
): Promise<boolean> {
    const column_count = Math.max(
        original.meta().sheets[pairing.originalIndex].columnCount,
        modified.meta().sheets[pairing.modifiedIndex].columnCount,
    );
    const is_cancelled = options.isCancelled ?? NEVER_CANCELLED;
    let cells_since_checkpoint = 0;
    let hash_collision = false;
    for (let start = 0; start < candidates.length; start += HASH_READ_BATCH) {
        if (options.isCancelled?.()) throw new AlignmentCancelledError();
        const batch = candidates.slice(start, start + HASH_READ_BATCH);
        const [original_result, modified_result] = await alignment_source_pair(
            (cancelled) => read_source_raw_rows_indexed_async(
                original,
                pairing.originalIndex,
                batch.map((candidate) => candidate.originalRow),
                cancelled,
            ),
            (cancelled) => read_source_raw_rows_indexed_async(
                modified,
                pairing.modifiedIndex,
                batch.map((candidate) => candidate.modifiedRow),
                cancelled,
            ),
            is_cancelled,
        );
        const original_rows = original_result.rows;
        const modified_rows = modified_result.rows;
        for (let offset = 0; offset < batch.length; offset++) {
            const original_row = original_rows[offset] ?? [];
            const modified_row = modified_rows[offset] ?? [];
            let equal = true;
            for (let column = 0; column < column_count; column++) {
                const result = cells_exactly_equal(
                    original_row[column],
                    modified_row[column],
                    is_cancelled,
                );
                const cells_equal = typeof result === 'boolean'
                    ? result
                    : await alignment_source_read(() => result);
                cells_since_checkpoint += 1;
                if (cells_since_checkpoint >= EXACT_MOVE_CELLS_PER_CHECKPOINT) {
                    cells_since_checkpoint -= EXACT_MOVE_CELLS_PER_CHECKPOINT;
                    await yield_to_event_loop();
                    if (options.isCancelled?.()) throw new AlignmentCancelledError();
                }
                if (!cells_equal) {
                    equal = false;
                    break;
                }
            }
            if (equal) claim(batch[offset].originalRow, batch[offset].modifiedRow);
            else hash_collision = true;
        }
    }
    return hash_collision;
}

/**
 * Re-pair one-sided rows that are the same row in a new position.
 *
 * Myers has no move operation, so a row that changed position comes out of
 * `build_rows` as a deletion plus an unrelated insertion — and because only
 * *adjacent* delete/insert runs pair there, a moved row that was also edited
 * loses its cell-level diff entirely. This pass gets it back.
 *
 * Runs after `build_rows` and *before* `count_changes`, which matters: those
 * counts are derived by scanning for ABSENT, so pairing here makes
 * added/deleted self-adjust with no special-casing, and routes a moved row
 * through the ordinary cell-by-cell comparison that surfaces its edits.
 *
 * Structure follows git's rename detection: exact matches first, then a size
 * prefilter, best-N candidates per destination, a global ranking, and
 * one-to-one assignment.
 */
async function detect_moves(
    original: DataSource,
    modified: DataSource,
    pairing: Extract<SheetPairing, { status: 'matched' }>,
    rows: readonly AlignedRow[],
    original_hashes: Uint32Array,
    modified_hashes: Uint32Array,
    options: AlignSheetOptions,
    /** Claims the candidates that hold up; whether one's hashes agree and its cells do not. */
    verify: (
        candidates: readonly ExactMoveCandidate[],
        claim: (original_row: number, modified_row: number) => void,
    ) => Promise<boolean>,
): Promise<{
    rows: readonly AlignedRow[];
    movedRowIndices: number[];
    moveSearchTruncated: boolean;
    hashCollision: boolean;
}> {
    if (options.isCancelled?.()) throw new AlignmentCancelledError();
    const checkpoint = rows_per_checkpoint(options.rowsPerCheckpoint);
    const is_cancelled = options.isCancelled ?? NEVER_CANCELLED;
    let since_checkpoint = 0;
    const charge_work = (): Promise<void> | undefined => {
        since_checkpoint += 1;
        if (since_checkpoint < checkpoint) return undefined;
        since_checkpoint = 0;
        return yield_to_event_loop().then(() => {
            if (is_cancelled()) throw new AlignmentCancelledError();
        });
    };
    const deleted: Leftover[] = [];
    const added: Leftover[] = [];
    for (let grid_row = 0; grid_row < rows.length; grid_row++) {
        const row = rows[grid_row];
        if (row.modified === ABSENT) deleted.push({ row: row.original, gridRow: grid_row });
        else if (row.original === ABSENT) added.push({ row: row.modified, gridRow: grid_row });
        const yielding = charge_work();
        if (yielding !== undefined) await yielding;
    }
    if (deleted.length === 0 || added.length === 0) {
        // Returned as-is, not copied: the caller treats it as readonly, and on
        // a million-row sheet with nothing one-sided the copy was the largest
        // allocation the pass made, to hand back what it was given.
        return {
            rows,
            movedRowIndices: [],
            moveSearchTruncated: false,
            hashCollision: false,
        };
    }

    // The pass's verdict, held both ways round. Both directions are needed —
    // forward to decide which original rows to drop, backward to find each
    // destination's origin during the rebuild — and a single map plus separate
    // "claimed" sets was the same information in more places to keep in step.
    const original_to_modified = new Map<number, number>();
    const modified_to_original = new Map<number, number>();
    const claim = (original_row: number, modified_row: number) => {
        original_to_modified.set(original_row, modified_row);
        modified_to_original.set(modified_row, original_row);
    };

    // Exact-hash pass. Hashes select deterministic tentative pairs cheaply, but
    // actual cells must agree before the pair consumes its delete/add rows.
    // Verification is sparse and bounded, so a whole-file re-sort remains linear
    // and is still independent of the inexact work cap below.
    const by_hash = new Map<number, { entries: Leftover[]; next: number }>();
    for (const entry of deleted) {
        const bucket = by_hash.get(original_hashes[entry.row]);
        if (bucket) bucket.entries.push(entry);
        else by_hash.set(original_hashes[entry.row], { entries: [entry], next: 0 });
        const yielding = charge_work();
        if (yielding !== undefined) await yielding;
    }
    const exact_candidates: ExactMoveCandidate[] = [];
    for (const entry of added) {
        // Consumed front to back so duplicate hash candidates pair in ascending
        // order on both sides. Rejected collisions remain unmatched; deliberately
        // do not search the bucket quadratically for a different candidate.
        const bucket = by_hash.get(modified_hashes[entry.row]);
        if (bucket !== undefined && bucket.next < bucket.entries.length) {
            exact_candidates.push({
                originalRow: bucket.entries[bucket.next++].row,
                modifiedRow: entry.row,
            });
            if (exact_candidates.length === HASH_READ_BATCH) {
                if (await verify(exact_candidates, claim)) {
                    return {
                        rows,
                        movedRowIndices: [],
                        moveSearchTruncated: false,
                        hashCollision: true,
                    };
                }
                exact_candidates.length = 0;
            }
        }
        const yielding = charge_work();
        if (yielding !== undefined) await yielding;
    }
    if (exact_candidates.length > 0 && await verify(exact_candidates, claim)) {
        return {
            rows,
            movedRowIndices: [],
            moveSearchTruncated: false,
            hashCollision: true,
        };
    }

    const unmatched_deleted: Leftover[] = [];
    for (const entry of deleted) {
        if (!original_to_modified.has(entry.row)) unmatched_deleted.push(entry);
        const yielding = charge_work();
        if (yielding !== undefined) await yielding;
    }
    const unmatched_added: Leftover[] = [];
    for (const entry of added) {
        if (!modified_to_original.has(entry.row)) unmatched_added.push(entry);
        const yielding = charge_work();
        if (yielding !== undefined) await yielding;
    }
    let truncated = false;
    if (unmatched_deleted.length > 0 && unmatched_added.length > 0) {
        const requested_limit = options.maxMoveSearchRows;
        const limit = requested_limit === undefined || !Number.isFinite(requested_limit)
            ? MOVE_SEARCH_LIMIT
            : Math.min(MOVE_SEARCH_LIMIT, Math.max(0, Math.floor(requested_limit)));
        if (unmatched_deleted.length > limit || unmatched_added.length > limit) {
            // Skipped wholesale rather than sampled. Scoring an arbitrary
            // subset would make the result depend on row order in a way no
            // user could predict, and "some moves, we won't say which" is
            // worse than the honest delete-plus-add they already understand.
            truncated = true;
        } else {
            const outcome = await score_moves(
                original, modified, pairing, unmatched_deleted, unmatched_added, claim, options);
            if (outcome === 'truncated') truncated = true;
        }
    }

    if (original_to_modified.size === 0) {
        return {
            rows,
            movedRowIndices: [],
            moveSearchTruncated: truncated,
            hashCollision: false,
        };
    }

    // Rebuild. A moved row is emitted once, at its modified-side slot, with
    // both indexes set; the vacated original-side slot is dropped. Everything
    // downstream keys off `modified !== ABSENT`, so a two-index row needs no
    // further handling to read, project, or diff correctly.
    const rebuilt: AlignedRow[] = [];
    const moved_row_indices: number[] = [];
    for (const row of rows) {
        if (!(row.modified === ABSENT && original_to_modified.has(row.original))) {
            const origin = row.original === ABSENT
                ? modified_to_original.get(row.modified)
                : undefined;
            if (origin !== undefined) {
                moved_row_indices.push(rebuilt.length);
                rebuilt.push({ original: origin, modified: row.modified });
            } else {
                rebuilt.push(row);
            }
        }
        const yielding = charge_work();
        if (yielding !== undefined) await yielding;
    }
    return {
        rows: rebuilt,
        movedRowIndices: moved_row_indices,
        moveSearchTruncated: truncated,
        hashCollision: false,
    };
}

/** A source row proposed as the origin of a destination row. */
interface MoveCandidate {
    readonly originalRow: number;
    readonly modifiedRow: number;
    /** Matched weight over the longer row's, as git ranks renames. */
    readonly similarity: number;
    readonly displacement: number;
}

/** Order candidates best-first: strongest match, then least movement. Every tie
 *  is broken down to the row indexes, so the result never depends on sort
 *  stability and two runs agree exactly. */
function compare_candidates(left: MoveCandidate, right: MoveCandidate): number {
    return right.similarity - left.similarity
        || left.displacement - right.displacement
        || left.originalRow - right.originalRow
        || left.modifiedRow - right.modifiedRow;
}

/**
 * The inexact phase: score surviving leftovers and assign one-to-one.
 *
 * Reports its verdicts through `claim`, so the exact-hash pass's pairings stay
 * authoritative and are never reconsidered here. Cumulative-work exhaustion
 * returns before ranking, so no row-order-dependent partial result is claimed.
 */
type MoveScoreOutcome = 'complete' | 'truncated';

async function score_moves(
    original: DataSource,
    modified: DataSource,
    pairing: Extract<SheetPairing, { status: 'matched' }>,
    unmatched_deleted: readonly Leftover[],
    unmatched_added: readonly Leftover[],
    claim: (original_row: number, modified_row: number) => void,
    options: AlignSheetOptions,
): Promise<MoveScoreOutcome> {
    // Read and normalize once up front. Native sparse sources retain one complete
    // request so request-scoped identities and memos survive; compatibility
    // sources release each bounded raw-row batch after normalization.
    const column_count = Math.max(
        original.meta().sheets[pairing.originalIndex].columnCount,
        modified.meta().sheets[pairing.modifiedIndex].columnCount,
    );
    const is_cancelled = options.isCancelled ?? NEVER_CANCELLED;
    const work_state: MoveWorkState = {
        normalizedCells: { limit: MOVE_NORMALIZATION_CELL_CEILING, used: 0 },
        eagerCeiling: { limit: MOVE_TOTAL_EAGER_WORK_CEILING, used: 0 },
        pairsSinceCheckpoint: 0,
        eagerSinceCheckpoint: 0,
    };
    let sources: CandidateRow[];
    let destinations: CandidateRow[];
    try {
        [sources, destinations] = await alignment_source_pair(
            (cancelled) => read_and_normalize_candidates(
                original,
                pairing.originalIndex,
                unmatched_deleted.map((entry) => entry.row),
                column_count,
                work_state,
                cancelled,
            ),
            (cancelled) => read_and_normalize_candidates(
                modified,
                pairing.modifiedIndex,
                unmatched_added.map((entry) => entry.row),
                column_count,
                work_state,
                cancelled,
            ),
            is_cancelled,
        );
    } catch (error) {
        if (!(error instanceof MoveWorkExhaustedError)) throw error;
        if (is_cancelled()) throw new AlignmentCancelledError();
        return 'truncated';
    }

    const candidates: MoveCandidate[] = [];
    for (let added_index = 0; added_index < unmatched_added.length; added_index++) {
        const destination = unmatched_added[added_index];
        const destination_row = destinations[added_index];
        // Kept ordered and bounded as it is built. Collecting every match and
        // sorting afterwards would allocate and sort up to 1000 entries per
        // destination to keep 4 of them.
        const best: MoveCandidate[] = [];
        for (let deleted_index = 0; deleted_index < unmatched_deleted.length; deleted_index++) {
            // Counted before the prefilter, not after. Counting only the pairs
            // that survive it means a run where every pair is rejected on
            // length never reaches a checkpoint, so the loop cannot be
            // cancelled — and rejection is the cheap-per-pair case, which is
            // exactly where the iteration count runs highest.
            work_state.pairsSinceCheckpoint += 1;
            if (work_state.pairsSinceCheckpoint >= MOVE_SCORES_PER_CHECKPOINT) {
                // The loop can run a million iterations with no read between
                // them, so reads are not sufficient yield points here.
                await yield_to_event_loop();
                work_state.pairsSinceCheckpoint = 0;
                work_state.eagerSinceCheckpoint = 0;
                if (is_cancelled()) throw new AlignmentCancelledError();
            }
            const source = unmatched_deleted[deleted_index];
            const source_row = sources[deleted_index];
            const max_length = Math.max(source_row.length, destination_row.length);
            // git's size prefilter, restated: the length difference alone
            // already puts the pair under the threshold, so scoring it would
            // compare cells to reach a conclusion arithmetic already reached.
            const delta = Math.abs(source_row.length - destination_row.length);
            if (max_length > 0 && !is_at_least_half(max_length - delta, max_length)) continue;
            if (work_state.eagerCeiling.used >= work_state.eagerCeiling.limit) {
                if (is_cancelled()) throw new AlignmentCancelledError();
                return 'truncated';
            }
            const scored = similarity_of(source_row, destination_row);
            const yielding = charge_move_eager_work(
                work_state,
                scored.eagerWork,
                is_cancelled,
            );
            if (yielding !== undefined) await yielding;
            if (scored.similarity === 0) continue;
            // Displacement only separates equally strong matches: of two
            // sources that resemble the destination alike, the one that moved
            // less is the likelier origin.
            const candidate: MoveCandidate = {
                originalRow: source.row,
                modifiedRow: destination.row,
                similarity: scored.similarity,
                displacement: Math.abs(source.gridRow - destination.gridRow),
            };
            // Sorted on every insert, which is free at this size and avoids
            // hand-rolling an ordered container: `best` never exceeds five
            // entries, so this is a handful of comparisons.
            best.push(candidate);
            best.sort(compare_candidates);
            if (best.length > MOVE_CANDIDATES_PER_DESTINATION) best.pop();
        }
        candidates.push(...best);
    }

    // Global ranking, then a greedy one-to-one walk.
    candidates.sort(compare_candidates);
    const claimed_original = new Set<number>();
    const claimed_modified = new Set<number>();
    for (const candidate of candidates) {
        if (claimed_original.has(candidate.originalRow)) continue;
        if (claimed_modified.has(candidate.modifiedRow)) continue;
        claimed_original.add(candidate.originalRow);
        claimed_modified.add(candidate.modifiedRow);
        claim(candidate.originalRow, candidate.modifiedRow);
    }
    return 'complete';
}
