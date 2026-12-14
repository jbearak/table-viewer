/**
 * The workbook's undo/redo history, held where the workbook is.
 *
 * One store per open document, beside the edit-session registry in App, because
 * the history is workbook-wide by decision: a gesture on any sheet joins one
 * chronological list, and undoing an edit made on another sheet switches to it.
 * Per-sheet stores could not express that, and React state could not either —
 * capture needs the current state synchronously, in the middle of assembling a
 * gesture, without a re-render between reading it and recording into it.
 *
 * Deliberately ignorant of edit sessions and saves. History outlives an edit
 * session (undo may acquire one again, and must never be what releases
 * one), a save is not a boundary, and the only thing that empties it is a
 * different document taking this one's place.
 *
 * Staging mirrors {@link EditSessionStore.stage_writes}, and for the same
 * reason: recording an action and applying its edits are one transaction, so
 * neither may publish until both have swapped. A subscriber that saw the history
 * grow before the cells moved — or the reverse — would render a menu enabled for
 * an action whose edits are not there yet.
 */

import {
    commit_history_move,
    skip_saved_row_removals,
    DEFAULT_HISTORY_BOUNDS,
    empty_history_stack,
    record_history_action,
    rebase_saved_cell_history,
    rekey_saved_appended_row_history,
    rekey_committed_tail_removal_history,
    install_structural_save_barrier,
    type CommitOutcome,
    type HistoryAction,
    type HistoryActionSource,
    type HistoryBounds,
    type HistoryEntry,
    type SavedRowRemovalSkip,
    type HistoryStackState,
    type RecordOutcome,
    type SavedHistoryCell,
    type SavedHistoryRowAssignment,
    type SavedTailRemovalCommit,
} from './history-stack-model';
import type { HistoryDirection } from './history-cell-state-model';
import type { WorksheetTarget } from '../types';
import { stage_mutation, type StagedMutation } from './staged-mutation';

/**
 * A recording held back from the store's subscribers — a {@link StagedMutation}
 * that also says what recording WOULD do.
 *
 * `outcome` is available before the commit, so a caller can see whether the
 * action was refused, empty, or recorded while it is still deciding whether to
 * go through with the transaction it belongs to.
 */
export interface StagedHistoryRecord extends StagedMutation {
    readonly outcome: RecordOutcome;
}

/**
 * A replayed entry's move, held back from the store's subscribers.
 *
 * Staged for the same reason a recording is, and more urgently: a replay moves
 * cells across possibly several worksheet stores AND moves the entry between the
 * undo and redo stacks, and those are one transaction. A subscriber that saw the
 * entry change stacks before the cells moved would offer to redo a change that
 * is not applied yet.
 */
export interface StagedHistoryMove extends StagedMutation {
    /**
     * What the move WOULD do — moved, already-committed, or dropped — available
     * before the commit, so a caller can see which case it has while it is still
     * deciding whether to go through with the transaction.
     */
    readonly outcome: CommitOutcome;
}

export type HistoryRekeyOutcome =
    | {
        readonly kind: 'rekeyed';
        readonly changed: boolean;
    }
    | {
        readonly kind: 'unrecordable';
        readonly reason: 'action-too-large';
        readonly hardMaxBytes: number;
    };

export interface HistoryStore {
    /** Copy-on-write, so it is a valid `useSyncExternalStore` getSnapshot. */
    snapshot(): HistoryStackState;
    subscribe(listener: () => void): () => void;
    /**
     * Record an action, without publishing it.
     *
     * The action should be a plain `{label, changes}` rather than one built by
     * `history_action`: recording takes ownership and abandons the rebuild as
     * soon as the hard bound is passed, so handing it a pre-owned action makes a
     * gesture too large to keep get fully copied before being refused.
     */
    /**
     * Stage a recording. Accepts a streamed source so an unbounded gesture — a
     * workbook-wide discard — is only materialized as far as the bounds allow.
     */
    stage_record(
        action: HistoryAction | HistoryActionSource,
        bounds?: HistoryBounds,
    ): StagedHistoryRecord;
    /**
     * Record that a replayed entry has landed, without publishing it.
     *
     * `entry` is the one `peek_history` handed out. ONE REPLAY AT A TIME remains
     * the caller's obligation — see `commit_history_move`: the stack tolerates a
     * commit that is late, duplicated or out of order and says which it was, but
     * two replays of the same entry in flight together are indistinguishable
     * from one whose commit is merely slow.
     */
    stage_move(
        direction: HistoryDirection,
        entry: HistoryEntry,
        bounds?: HistoryBounds,
    ): StagedHistoryMove;
    /**
     * Advance temporary appended-row identities after the host's save receipt.
     * A rekey can enlarge an entry, so the caller supplies the active history
     * bounds and receives an explicit refusal if the rebuilt entry cannot fit.
     */
    rekey_saved_rows(
        rows: readonly SavedHistoryRowAssignment[],
        bounds?: HistoryBounds,
    ): HistoryRekeyOutcome;
    /**
     * Re-express recorded cell states over the content a successful save wrote,
     * so undo and redo keep working across it. The rewrite can enlarge an entry,
     * which is bounded and reported the same way as a row rekey.
     */
    rebase_saved_cells(
        cells: readonly SavedHistoryCell[],
        bounds?: HistoryBounds,
    ): HistoryRekeyOutcome;
    /**
     * Turn tail removals written by Save into host-admitted row restorations,
     * reporting when the rebuilt history cannot be retained within the bounds.
     */
    rekey_saved_removals(
        rows: readonly SavedTailRemovalCommit[],
        bounds?: HistoryBounds,
    ): HistoryRekeyOutcome;
    /**
     * Take saved-row removals that can't be made out of an entry
     * `peek_history` handed out (see `skip_saved_row_removals`).
     */
    skip_saved_row_removals(
        direction: HistoryDirection,
        entry: HistoryEntry,
        append_history_ids: ReadonlySet<string>,
    ): SavedRowRemovalSkip;
    /**
     * Empty the history. For a different document replacing this one, where any
     * surviving action would be another file's edits waiting to be replayed
     * through a worksheet identity that happens to match.
     */
    clear(): void;
    /**
     * Install the workbook-wide `structural-save` barrier after a save that
     * inserted, deleted, or moved rows or columns. History before it is gone.
     */
    install_structural_save_barrier(): void;
    /**
     * Install the same workbook-wide barrier, as `formula-rewrite-save`, after
     * an .xlsx save that moved cells. The writer rewrote formulas across the
     * workbook, so any recorded formula, in a cell or a row, may be text the
     * save changed.
     */
    install_formula_rewrite_save_barrier(): void;
    /**
     * Install the same workbook-wide barrier, as `stored-cells-omitted`,
     * after a save whose receipt of the cells it wrote was too large to send.
     */
    install_stored_cells_omitted_barrier(): void;
}

export interface HistoryStoreOptions {
    /**
     * A worksheet's body start now: the Header Row's 1-based number, or 0.
     * Recorded on each entry, so replay can tell where the body started when
     * the gesture was made. Omitted by a caller with no Header Row to move.
     */
    readonly body_start?: (worksheet: WorksheetTarget) => number;
}

export function create_history_store(
    initial?: HistoryStackState,
    options: HistoryStoreOptions = {},
): HistoryStore {
    let state = initial ?? empty_history_stack();
    const listeners = new Set<() => void>();

    const notify = (): void => {
        // Copy first: a listener may unsubscribe during the walk. Each is told
        // whatever an earlier one throws (the Undo menu among them stays
        // current); what they threw is reported afterwards, each on its own.
        for (const listener of [...listeners]) {
            try {
                listener();
            } catch (error) {
                queueMicrotask(() => { throw error; });
            }
        }
    };

    return {
        snapshot: () => state,
        subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        stage_record: (action, bounds) => {
            // The state recorded against, so a history that moved for any reason
            // invalidates the staging rather than silently rebasing this action
            // onto a stack it never saw — which would drop whatever landed in
            // between, or resurrect a redo stack that recording should clear.
            const staged_from = state;
            const outcome = record_history_action(staged_from, action, bounds, options.body_start);
            const staged = stage_mutation(
                () => state === staged_from,
                () => {
                    // An empty action leaves the state object identical, so this
                    // is also what makes a no-op gesture publish nothing.
                    if (outcome.state === state) return false;
                    state = outcome.state;
                    return true;
                },
                notify,
            );
            return { outcome, ...staged };
        },
        stage_move: (direction, entry, bounds) => {
            const staged_from = state;
            const outcome = commit_history_move(staged_from, direction, entry, bounds);
            const staged = stage_mutation(
                () => state === staged_from,
                () => {
                    // `already-committed` returns the state unchanged, so this is
                    // also what makes a duplicate commit publish nothing.
                    if (outcome.state === state) return false;
                    state = outcome.state;
                    return true;
                },
                notify,
            );
            return { outcome, ...staged };
        },

        rekey_saved_rows: (rows, bounds = DEFAULT_HISTORY_BOUNDS) => {
            const previous = state;
            const next = rekey_saved_appended_row_history(previous, rows, bounds);
            if (next === previous) return { kind: 'rekeyed', changed: false };
            state = next;
            notify();
            return next.epoch !== previous.epoch
                ? {
                    kind: 'unrecordable',
                    reason: 'action-too-large',
                    hardMaxBytes: bounds.hardMaxBytes,
                }
                : { kind: 'rekeyed', changed: true };
        },

        rebase_saved_cells: (cells, bounds = DEFAULT_HISTORY_BOUNDS) => {
            const previous = state;
            const next = rebase_saved_cell_history(previous, cells, bounds);
            if (next === previous) return { kind: 'rekeyed', changed: false };
            state = next;
            notify();
            return next.epoch !== previous.epoch
                ? {
                    kind: 'unrecordable',
                    reason: 'action-too-large',
                    hardMaxBytes: bounds.hardMaxBytes,
                }
                : { kind: 'rekeyed', changed: true };
        },

        rekey_saved_removals: (rows, bounds = DEFAULT_HISTORY_BOUNDS) => {
            const previous = state;
            const next = rekey_committed_tail_removal_history(previous, rows, bounds);
            if (next === previous) return { kind: 'rekeyed', changed: false };
            state = next;
            notify();
            return next.epoch !== previous.epoch
                ? {
                    kind: 'unrecordable',
                    reason: 'action-too-large',
                    hardMaxBytes: bounds.hardMaxBytes,
                }
                : { kind: 'rekeyed', changed: true };
        },

        install_structural_save_barrier: () => {
            state = install_structural_save_barrier(state);
            notify();
        },

        install_formula_rewrite_save_barrier: () => {
            state = install_structural_save_barrier(state, 'formula-rewrite-save');
            notify();
        },

        install_stored_cells_omitted_barrier: () => {
            state = install_structural_save_barrier(state, 'stored-cells-omitted');
            notify();
        },

        skip_saved_row_removals: (direction, entry, append_history_ids) => {
            const next = skip_saved_row_removals(state, direction, entry, append_history_ids);
            if (next.state !== state) {
                state = next.state;
                notify();
            }
            return next.outcome;
        },

        clear: () => {
            if (state.undoStack.length === 0
                && state.redoStack.length === 0
                && state.barrier === undefined) {
                return;
            }
            // A fresh stack rather than `clear_history`, which preserves the
            // epoch so an in-flight replay can tell it was cut off. Nothing can
            // be in flight against a document that no longer exists.
            state = empty_history_stack();
            notify();
        },
    };
}
