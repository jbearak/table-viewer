/**
 * The wire boundary for replaying one undo/redo action.
 *
 * Undo in this app is not a webview-local operation. The history is
 * workbook-wide, so a replay may need cells on a sheet that is not on screen
 * and pages that were never resident; the host owns the document, the loader
 * and the durable workspace state. So the webview asks the host to PREPARE a
 * replay, plans against what the host hands back, and asks it to COMMIT — and
 * the host must be able to tell that the commit it receives corresponds to the
 * state it prepared. That correspondence is the lease.
 *
 * Two properties shape every type here.
 *
 * **The webview sends the overlay; the host echoes it.** `plan_history_replay`
 * compare-and-swaps against each cell's live `CellOverlayState`, and an overlay
 * cannot be re-derived host-side from a `CsvDirtyEntry`: `{value: A, base: A,
 * link}` is written by three different intents that undo differently (see
 * `ValueDimensionIntent`). Rather than teach the host those rules, the request
 * carries the renderer's exact overlay, the host validates and owns it, checks
 * it against durable state, and echoes it back. The planner then reads the
 * frozen snapshot the lease was issued against, never a store that may have
 * moved since.
 *
 * **Commit addresses nothing new.** A commit names cells by the `ordinal` the
 * prepare request assigned. Coordinates, worksheets and resolved sheet indices
 * come only from the retained prepared request, so a commit cannot reach a cell
 * preparation never verified — which is what makes the lease a capability
 * rather than a token attached to an otherwise trusted message.
 *
 * ## What preparation verifies, and what it deliberately does not do
 *
 * Preparation works against the CURRENTLY ACKNOWLEDGED adoption. It does not
 * build a source, adopt one, or wait for the renderer to acknowledge a snapshot
 * it would only have created for its own benefit — an adoption bumps the source
 * generation and document epoch, so a replay that forced one would invalidate
 * its own lease and then have to work around the invalidation. Nor does it need
 * to: the host reads any row of the current source directly (see
 * `harvest_source_bases`), so renderer page residency never limits which cells
 * it can materialize. The save path is the precedent — it admits against the
 * current adoption and never rebuilds.
 *
 * What that leaves is three independent classes of check, none of which
 * subsumes another:
 *
 *   1. **Agreement.** The host and renderer must be describing one document:
 *      `acknowledged_current()`, and the adoption must still own exactly the
 *      `source` and `core` the preparation captured.
 *   2. **Physical currency.** The acknowledged source must still be an accurate
 *      parse of the bytes on disk — the save path's stat, read, re-stat, digest
 *      and authority-revision sequence. The watcher may not yet have seen an
 *      external write. This proves nothing about any individual edit.
 *   3. **Compare-and-swap.** Every requested overlay must still equal durable
 *      pending-edit state and every highlight its `expected` value, checked
 *      again inside the commit's atomic update. This proves nothing about the
 *      file.
 *
 * The lease binds the adoption, source, core, source generation, receiver epoch,
 * source observation, acknowledged digest, file authority and edit-session
 * identity — but NOT `core.generation` (a transform can advance the view without
 * moving the source rows a replay addresses) and NOT the whole durable-state
 * revision, which is used only for the compare-and-swap itself: a replay that
 * switches to the action's sheet persists `activeSheetIndex`, and a lease
 * pinning the whole revision would be invalidated by its own focus change.
 */

import { is_xlsx_formula_text } from './xlsx-formula';
import { is_plain_record } from './plain-record';
import { own_stored_cell_restore, type StoredCellRestore } from './stored-cell';
import { is_matching_rich_text, type CellHyperlink, type RichText } from './cell-content';
import {
    MAX_HISTORY_ACTION_CELLS,
    MAX_HISTORY_ACTION_ENCODED_BYTES,
} from './history-limits';
import {
    assert_json_encoded_bound,
    is_valid_hyperlink,
    MAX_PENDING_APPENDED_ROWS,
    own_formula_anchors,
    own_pending_structural_changes,
    type PendingStructuralChanges,
} from './pending-changes';
import { sanitize_cell_highlight_color } from './cell-highlights';
import {
    is_strict_wire_dirty_entry,
    copy_dirty_entry,
    sanitized_cloned_origin,
    sanitized_wire_dirty_entry,
    sanitized_wire_worksheet_target,
    is_stored_cell_kind,
    type CellHighlightColor,
    type CsvDirtyEntry,
    type StoredCellKind,
    type WorksheetTarget,
} from './types';


/** How long an issued, unconsumed lease stays usable. */
export const HISTORY_REPLAY_LEASE_TTL_MS = 30_000;

/**
 * How long a settled replay's answer is kept after the fact.
 *
 * Long past the lease's own life on purpose: this is what a lost acknowledgement
 * is recovered from. The webview resends the identical commit, the host finds
 * the terminal record and re-posts it without touching the document again.
 */
export const HISTORY_REPLAY_TERMINAL_RETENTION_MS = 5 * 60_000;

// --- Overlay, on the wire ---

/**
 * `CellOverlayState` as it crosses the boundary.
 *
 * Declared here rather than imported from `src/webview/history-cell-state-model`
 * because the host must not depend on webview modules — but it is the same shape
 * arm for arm, and `history-replay-wire-model.ts` holds the round trip that
 * proves it.
 */
export interface WireHistoryValue {
    readonly formula?: true;
    readonly text: string;
    readonly runs?: RichText;
    readonly kind?: StoredCellKind;
    /** The stored cell a replay of this content puts back (`stored-cell.ts`). */
    readonly restore?: StoredCellRestore;
}

export interface WireUntouchedValueDimension {
    readonly kind: 'untouched';
    readonly anchor: WireHistoryValue;
}

export interface WirePresentValueDimension {
    readonly kind: 'present';
    readonly value: WireHistoryValue;
    readonly base: WireHistoryValue;
    readonly basePending: boolean;
    readonly writeValue?: true;
    readonly retainValue?: true;
    readonly formattingKnown?: true;
    readonly movedFrom?: CsvDirtyEntry['movedFrom'];
    readonly valueEditOrder?: number;
    readonly formulaReferenceBases?: CsvDirtyEntry['formulaReferenceBases'];
    readonly formulaAnchors?: CsvDirtyEntry['formulaAnchors'];
    readonly clonedFrom?: CsvDirtyEntry['clonedFrom'];
}

export interface WireUntouchedHyperlinkDimension {
    readonly kind: 'untouched';
}

export interface WirePresentHyperlinkDimension {
    readonly kind: 'present';
    readonly value: CellHyperlink | null;
    readonly base: CellHyperlink | null;
}

/**
 * The same three arms as `PresentCellOverlayState`: an entry with neither
 * dimension in the overlay is unrepresentable rather than merely undocumented,
 * because the save path would have nothing to do with it.
 */
export type WirePresentCellOverlayState =
    | {
        readonly kind: 'present';
        readonly value: WirePresentValueDimension;
        readonly hyperlink: WireUntouchedHyperlinkDimension;
    }
    | {
        readonly kind: 'present';
        readonly value: WireUntouchedValueDimension;
        readonly hyperlink: WirePresentHyperlinkDimension;
    }
    | {
        readonly kind: 'present';
        readonly value: WirePresentValueDimension;
        readonly hyperlink: WirePresentHyperlinkDimension;
    };

export type WireCellOverlayState =
    | { readonly kind: 'absent' }
    | WirePresentCellOverlayState;

// --- Correlation ---

export interface HistoryReplayCorrelation {
    /** One preparation attempt. */
    readonly requestId: string;
    /**
     * One local history entry's move. The entry itself never crosses the wire —
     * it holds owned action content the host has no use for — so this is how a
     * response finds the move it belongs to.
     */
    readonly replayId: string;
}

export interface HistoryReplayLeaseIdentity extends HistoryReplayCorrelation {
    readonly leaseId: string;
}

// --- Prepare ---

/**
 * One addressed cell. `ordinal` is dense and unique across the request: an
 * action may touch one cell twice (a paste overlapping its own source gives
 * A→B then B→C), and both deltas share the one ordinal, because the cell has
 * one persisted side and one starting overlay however many times it moves.
 */
export interface HistoryReplayCellInput {
    readonly ordinal: number;
    readonly worksheet: WorksheetTarget;
    readonly sourceRow: number;
    readonly sourceColumn: number;
    readonly overlay: WireCellOverlayState;
}

/**
 * One highlight transition, already adjusted for direction by the webview, so
 * the host can compare-and-swap it without deserializing a `HistoryAction`.
 */
export interface HistoryReplayHighlightInput {
    readonly ordinal: number;
    readonly worksheet: WorksheetTarget;
    readonly sourceRow: number;
    readonly sourceColumn: number;
    readonly expected: CellHighlightColor | null;
    readonly desired: CellHighlightColor | null;
}

/** One worksheet's complete structural Pending Changes transition. */
export interface HistoryReplayStructuralInput {
    readonly ordinal: number;
    readonly worksheet: WorksheetTarget;
    readonly expected: PendingStructuralChanges;
    readonly desired: PendingStructuralChanges;
}

/**
 * The region the replay lands in, on the action's first worksheet.
 *
 * Carried through the whole protocol although nothing in stage 5 reads it:
 * undo moves the cursor to what it changed and briefly flashes it, and the
 * response is the only place that knows where that is once sheets have been
 * resolved against the acknowledged workbook. Ends are inclusive.
 */
export interface HistoryReplayFocus {
    readonly worksheet: WorksheetTarget;
    readonly sourceRowStart: number;
    readonly sourceRowEnd: number;
    readonly sourceColumnStart: number;
    readonly sourceColumnEnd: number;
}

/**
 * Where the replayed region sits in the view the user is actually looking at.
 *
 * A companion to {@link HistoryReplayFocus}, never a replacement: source
 * coordinates are the durable identity of what changed, but a sort or filter
 * moves a source row to a different display row or removes it from the view
 * altogether, and only the host holds the installed mapping — the renderer's
 * row loader maps display to source and has no inverse.
 *
 * Rows only. Column visibility is renderer-owned (`ColumnProjection`), so the
 * source-column interval on the focus is what the renderer projects itself.
 *
 * `mappingGeneration` is the sheet's mapping generation at the moment the host
 * resolved these rows. A renderer whose own generation for that sheet has moved
 * on holds a projection of a view that no longer exists, and must decline to
 * move the cursor rather than select the wrong row. Ends are inclusive.
 */
export interface HistoryReplayDisplayFocus {
    readonly displayRowStart: number;
    readonly displayRowEnd: number;
    readonly mappingGeneration: number;
}

/**
 * What a renderer asks the host to verify and lease.
 *
 * Deliberately direction-free. Undo and redo differ only in which side of each
 * delta is `expected` and which is `desired`, and the renderer has already
 * resolved that before building this request — every field below describes a
 * transition, not a traversal. Sending the direction too would give the host a
 * second, redundant account of the same intent that nothing reads and that could
 * disagree with the deltas it accompanies.
 */
export interface PrepareHistoryReplayRequest extends HistoryReplayCorrelation {
    /**
     * May be EMPTY: a highlight-only gesture writes no pending-edit state. Such a
     * replay also needs no edit session, which is why the host decides that
     * requirement from this list's length rather than from a renderer-supplied
     * claim. What is never valid is a request with neither cells nor highlights.
     */
    readonly cells: readonly HistoryReplayCellInput[];
    readonly highlights: readonly HistoryReplayHighlightInput[];
    readonly structures?: readonly HistoryReplayStructuralInput[];
    /** Unsettled saved-row restoration grants this exact replay may consume. */
    readonly rowAdmissionRequestIds?: readonly string[];
    readonly focus: HistoryReplayFocus;
}

export interface HistoryReplayPreparedCell {
    readonly ordinal: number;
    readonly worksheet: WorksheetTarget;
    readonly resolvedSheetIndex: number;
    readonly sourceRow: number;
    readonly sourceColumn: number;
    /** The request's overlay, validated and owned by the host. */
    readonly overlay: WireCellOverlayState;
    /**
     * The cell's content in the acknowledged source, whose bytes the host
     * verified still match the file before issuing the lease.
     */
    readonly persisted: WireHistoryValue;
    readonly persistedHyperlink: CellHyperlink | null;
}

export interface HistoryReplayPrepared extends HistoryReplayLeaseIdentity {
    /**
     * The focus the host resolved, echoed so the renderer plans against the
     * region the LEASE covers rather than the one it asked for.
     *
     * No lease expiry is published. The TTL is the lease registry's own business
     * and a renderer cannot act on it usefully: a lease that expires mid-round-trip
     * refuses the commit, which is the same answer a countdown would have produced
     * one round trip earlier.
     */
    readonly focusSheetIndex: number;
    readonly focus: HistoryReplayFocus;
    readonly cells: readonly HistoryReplayPreparedCell[];
    /** Owned structural transitions the host resolved, verified, and leased. */
    readonly structures?: readonly (HistoryReplayStructuralInput & {
        readonly resolvedSheetIndex: number;
    })[];
}

/**
 * Why a preparation was refused.
 *
 * No `expired` arm: nothing can expire before a lease exists. Expiry is a
 * commit-time outcome, where a lease issued a round trip ago may be gone.
 */
export type HistoryReplayPrepareRefusalReason =
    | 'malformed'
    | 'busy'
    | 'unavailable'
    | 'document-changed'
    | 'edit-session-unavailable'
    | 'conflict';

export interface HistoryReplayPrepareRefused extends HistoryReplayCorrelation {
    readonly reason: HistoryReplayPrepareRefusalReason;
    readonly worksheet?: WorksheetTarget;
    readonly sourceRow?: number;
    readonly sourceColumn?: number;
}

// --- Commit ---

/**
 * What one cell's pending-edit slot becomes.
 *
 * `null` removes it. A bare `string` is the legacy slot form, and the only shape
 * durable state has for "this edit's base has not been observed yet" — an entry
 * has no field for it. Restoring such an edit as an entry would promote the
 * placeholder base to an observed one and let a later save compare against
 * content the user never saw, so the string form is carried deliberately rather
 * than normalized away.
 */
export interface HistoryReplayCellWrite {
    readonly ordinal: number;
    readonly entry: string | CsvDirtyEntry | null;
}

export interface HistoryReplayHighlightWrite {
    readonly ordinal: number;
}

export interface HistoryReplayStructuralWrite {
    readonly ordinal: number;
}

export interface CommitHistoryReplayRequest extends HistoryReplayLeaseIdentity {
    /**
     * The proposal's identity. A duplicate delivery of the same proposal is the
     * same mutation and answers from the ledger; a different proposal under the
     * same lease is a bug or an attack, and is refused rather than applied.
     */
    readonly mutationId: string;
    readonly cells: readonly HistoryReplayCellWrite[];
    readonly highlights: readonly HistoryReplayHighlightWrite[];
    readonly structures?: readonly HistoryReplayStructuralWrite[];
}

export interface HistoryReplayAcceptedCellWrite {
    readonly ordinal: number;
    readonly resolvedSheetIndex: number;
    readonly key: string;
    /** As written durably, legacy string form included. See `HistoryReplayCellWrite`. */
    readonly entry: string | CsvDirtyEntry | null;
}

export type HistoryReplayAcceptedStructuralWrite =
    | {
        readonly ordinal: number;
        readonly resolvedSheetIndex: number;
        readonly expected: PendingStructuralChanges;
        readonly desired: PendingStructuralChanges;
        readonly hostDerived?: never;
    }
    | {
        readonly ordinal: number;
        readonly resolvedSheetIndex: number;
        /**
         * A canonical conflict-only consequence on a worksheet the request did
         * not name. Carry only the CAS patch: echoing that sheet's complete row
         * state can amplify a bounded request into an unbounded terminal.
         */
        readonly hostDerived: true;
        readonly expectedConflicts: PendingStructuralChanges['conflicts'];
        readonly desiredConflicts: PendingStructuralChanges['conflicts'];
    };

export interface HistoryReplayCommitted extends HistoryReplayLeaseIdentity {
    readonly mutationId: string;
    readonly sourceGeneration: number;
    /**
     * Every cell the host actually wrote, each named by the ordinal preparation
     * assigned. This IS the renderer's instruction set — it applies exactly these
     * and nothing it planned locally — so the accepted set is the response.
     *
     * Deliberately no `sheetIndices` summary and no resulting state revision: the
     * sheets are derivable from `cells` and the focus, and the revision would
     * force the no-op commit path to re-read durable state to fill a field no
     * receiver has a use for.
     */
    readonly cells: readonly HistoryReplayAcceptedCellWrite[];
    readonly structures?: readonly HistoryReplayAcceptedStructuralWrite[];
    readonly focusSheetIndex: number;
    readonly focus: HistoryReplayFocus;
    /**
     * `null` when NO row the replay touched on the focus sheet has a position in
     * the installed view — every one of them is filtered out. The replay still
     * succeeded; there is simply nowhere visible to put the cursor.
     */
    readonly displayFocus: HistoryReplayDisplayFocus | null;
    /**
     * The view this replay was prepared against moved after its write landed.
     * The write is in the file, so the answer is still a commit: the renderer
     * lands it as any other, against sheets it checks are still the ones the
     * commit was sent for, and a delivery of the host's current state follows.
     */
    readonly viewMoved?: true;
    /**
     * With `viewMoved`: the durable state revision the write produced. The
     * renderer turns away one delivery below it that arrives after this
     * answer (one made before the write, posted late), however often that
     * delivery is retried. A different delivery below it means the host's
     * material never reached the write, and the renderer takes it as usual.
     */
    readonly stateRevision?: number;
}

/**
 * Why a commit was refused.
 *
 * `expired` covers every "no lease by that name" outcome at once — expired
 * unspent, abandoned, or invalidated by an adoption — because all three are
 * terminal for the renderer in exactly the same way: it must prepare afresh.
 * There is deliberately no `already-consumed`: a consumed lease re-presented
 * with the same proposal REPLAYS its retained answer, and one presented with a
 * different proposal is a `proposal-mismatch`.
 */
export type HistoryReplayCommitRefusalReason =
    | 'malformed'
    | 'expired'
    | 'proposal-mismatch'
    | 'conflict'
    /**
     * The view the replay was prepared against had moved, and the commit
     * wrote nothing. A fresh preparation is the way forward.
     */
    | 'document-changed'
    | 'unavailable';

export interface HistoryReplayCommitRefused extends HistoryReplayLeaseIdentity {
    readonly mutationId: string;
    readonly reason: HistoryReplayCommitRefusalReason;
    readonly worksheet?: WorksheetTarget;
    readonly sourceRow?: number;
    readonly sourceColumn?: number;
}

export interface AbandonHistoryReplayRequest extends HistoryReplayLeaseIdentity {
}

// --- Validation ---
//
// Everything below parses `unknown` and returns owned, frozen values. The
// static types above describe what a WELL-BEHAVED peer sends; they are not
// evidence about what arrived, so nothing here casts its input.

function is_source_index(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sanitized_wire_history_value(value: unknown): WireHistoryValue | undefined {
    if (!is_plain_record(value) || typeof value.text !== 'string') return undefined;
    if (value.kind !== undefined && !is_stored_cell_kind(value.kind)) return undefined;
    const restore = value.restore === undefined ? undefined : own_stored_cell_restore(value.restore);
    // A restore of other text, or one that isn't valid, is refused whole:
    // dropped, the replay would write text where the file stored a value.
    if (value.restore !== undefined && (restore === undefined || restore.value !== value.text)) return undefined;
    const kind = {
        ...(value.kind === undefined ? {} : { kind: value.kind }),
        ...(restore === undefined ? {} : { restore }),
    };
    if (value.formula !== undefined) {
        if (value.formula !== true || value.runs !== undefined || !is_xlsx_formula_text(value.text)) return undefined;
        return Object.freeze({ text: value.text, formula: true as const, ...kind });
    }
    if (value.runs === undefined) return Object.freeze({ text: value.text, ...kind });
    // Runs must describe the text they accompany, the same smuggling boundary
    // `sanitized_dirty_entry` enforces — but rejected rather than dropped: a
    // history value with its styling silently removed is a different value, and
    // replaying it would rewrite formatting the user never touched.
    if (!is_matching_rich_text(value.runs, value.text)) return undefined;
    return Object.freeze({ text: value.text, runs: value.runs, ...kind });
}

function sanitized_wire_nullable_hyperlink(
    value: unknown,
): { readonly link: CellHyperlink | null } | undefined {
    if (value === null) return Object.freeze({ link: null });
    if (!is_valid_hyperlink(value)) return undefined;
    return Object.freeze({ link: value });
}

function sanitized_wire_value_dimension(
    value: unknown,
): WirePresentValueDimension | WireUntouchedValueDimension | undefined {
    if (!is_plain_record(value)) return undefined;
    if (value.kind === 'untouched') {
        const anchor = sanitized_wire_history_value(value.anchor);
        return anchor === undefined
            ? undefined
            : Object.freeze({ kind: 'untouched' as const, anchor });
    }
    if (value.kind !== 'present') return undefined;
    if (typeof value.basePending !== 'boolean') return undefined;
    if (value.writeValue !== undefined && value.writeValue !== true) return undefined;
    if (value.retainValue !== undefined && value.retainValue !== true) return undefined;
    if (value.formattingKnown !== undefined && value.formattingKnown !== true) return undefined;
    const present = sanitized_wire_history_value(value.value);
    const base = sanitized_wire_history_value(value.base);
    if (present === undefined || base === undefined) return undefined;
    const moved_from = value.movedFrom === undefined ? undefined
        : sanitized_wire_dirty_entry({
            value: '', base: '', movedFrom: value.movedFrom,
        })?.movedFrom ?? null;
    if (moved_from === null) return undefined;
    const value_edit_order = value.valueEditOrder === undefined
        ? undefined
        : is_source_index(value.valueEditOrder)
            ? value.valueEditOrder
            : null;
    if (value_edit_order === null) return undefined;
    const formula_reference_bases = value.formulaReferenceBases === undefined
        ? undefined
        : sanitized_wire_dirty_entry({
            value: '',
            base: '',
            formulaReferenceBases: value.formulaReferenceBases,
        })?.formulaReferenceBases ?? null;
    if (formula_reference_bases === null) return undefined;
    const formula_anchors = value.formulaAnchors === undefined
        ? undefined
        : own_formula_anchors(value.formulaAnchors, present.text) ?? null;
    if (formula_anchors === null) return undefined;
    const cloned_from = value.clonedFrom === undefined ? undefined : sanitized_cloned_origin(value.clonedFrom) ?? null;
    if (cloned_from === null) return undefined;
    return Object.freeze({
        kind: 'present' as const,
        value: present,
        base,
        basePending: value.basePending,
        ...(value.writeValue === true ? { writeValue: true as const } : {}),
        ...(value.retainValue === true ? { retainValue: true as const } : {}),
        ...(value.formattingKnown === true ? { formattingKnown: true as const } : {}),
        ...(moved_from === undefined ? {} : { movedFrom: moved_from }),
        ...(value_edit_order === undefined ? {} : { valueEditOrder: value_edit_order }),
        ...(formula_reference_bases === undefined ? {} : { formulaReferenceBases:
            formula_reference_bases }),
        ...(formula_anchors === undefined ? {} : { formulaAnchors: formula_anchors }),
        ...(cloned_from === undefined ? {} : { clonedFrom: cloned_from }),
    });
}

function sanitized_wire_hyperlink_dimension(
    value: unknown,
): WirePresentHyperlinkDimension | WireUntouchedHyperlinkDimension | undefined {
    if (!is_plain_record(value)) return undefined;
    if (value.kind === 'untouched') return Object.freeze({ kind: 'untouched' as const });
    if (value.kind !== 'present') return undefined;
    const link = sanitized_wire_nullable_hyperlink(value.value);
    const base = sanitized_wire_nullable_hyperlink(value.base);
    if (link === undefined || base === undefined) return undefined;
    return Object.freeze({
        kind: 'present' as const,
        value: link.link,
        base: base.link,
    });
}

export function sanitized_wire_cell_overlay_state(
    value: unknown,
): WireCellOverlayState | undefined {
    if (!is_plain_record(value)) return undefined;
    if (value.kind === 'absent') return Object.freeze({ kind: 'absent' as const });
    if (value.kind !== 'present') return undefined;
    const dimension = sanitized_wire_value_dimension(value.value);
    const hyperlink = sanitized_wire_hyperlink_dimension(value.hyperlink);
    if (dimension === undefined || hyperlink === undefined) return undefined;
    // The unrepresentable fourth arm: a present overlay with neither dimension
    // in it is an entry the save path would have nothing to do with, so it is
    // rejected here rather than carried as a shape nothing downstream expects.
    if (dimension.kind === 'untouched' && hyperlink.kind === 'untouched') {
        return undefined;
    }
    if (dimension.kind === 'present' && hyperlink.kind === 'untouched') {
        return Object.freeze({ kind: 'present' as const, value: dimension, hyperlink });
    }
    if (dimension.kind === 'untouched' && hyperlink.kind === 'present') {
        return Object.freeze({ kind: 'present' as const, value: dimension, hyperlink });
    }
    if (dimension.kind === 'present' && hyperlink.kind === 'present') {
        return Object.freeze({ kind: 'present' as const, value: dimension, hyperlink });
    }
    return undefined;
}

/**
 * A wire highlight colour, or `null` for cleared.
 *
 * The palette check delegates to `sanitize_cell_highlight_color`, the same
 * validator the highlight commands and persisted state use: a second list of
 * accepted colours would let a palette change reach highlights but not replay.
 * Only the `null` arm is replay's own — a delta's target may be "no highlight",
 * which the shared sanitizer has no reason to accept.
 */
function sanitized_wire_highlight_color(value: unknown): CellHighlightColor | null | undefined {
    if (value === null) return null;
    return sanitize_cell_highlight_color(value);
}

export function sanitized_wire_history_replay_focus(
    value: unknown,
): HistoryReplayFocus | undefined {
    if (!is_plain_record(value)) return undefined;
    const worksheet = sanitized_wire_worksheet_target(value.worksheet);
    if (!worksheet) return undefined;
    const { sourceRowStart, sourceRowEnd, sourceColumnStart, sourceColumnEnd } = value;
    if (
        !is_source_index(sourceRowStart)
        || !is_source_index(sourceRowEnd)
        || !is_source_index(sourceColumnStart)
        || !is_source_index(sourceColumnEnd)
        || sourceRowEnd < sourceRowStart
        || sourceColumnEnd < sourceColumnStart
    ) return undefined;
    return Object.freeze({
        worksheet,
        sourceRowStart,
        sourceRowEnd,
        sourceColumnStart,
        sourceColumnEnd,
    });
}

/**
 * Host-to-renderer wire input, so sanitized like every other arm even though the
 * host produced it: the renderer must not build a Glide selection out of a
 * number it never checked. `null` is a valid answer and distinct from a
 * malformed one, which is why the absent case is reported as `undefined`.
 */
export function sanitized_wire_history_replay_display_focus(
    value: unknown,
): HistoryReplayDisplayFocus | null | undefined {
    if (value === null) return null;
    if (!is_plain_record(value)) return undefined;
    const { displayRowStart, displayRowEnd, mappingGeneration } = value;
    if (
        !is_source_index(displayRowStart)
        || !is_source_index(displayRowEnd)
        || displayRowEnd < displayRowStart
        || !is_source_index(mappingGeneration)
    ) return undefined;
    return Object.freeze({ displayRowStart, displayRowEnd, mappingGeneration });
}

function sanitized_correlation(value: unknown): HistoryReplayCorrelation | undefined {
    if (
        !is_plain_record(value)
        || typeof value.requestId !== 'string'
        || typeof value.replayId !== 'string'
        || value.requestId.length === 0
        || value.replayId.length === 0
    ) return undefined;
    return Object.freeze({ requestId: value.requestId, replayId: value.replayId });
}

function sanitized_lease_identity(value: unknown): HistoryReplayLeaseIdentity | undefined {
    const correlation = sanitized_correlation(value);
    if (
        correlation === undefined
        || !is_plain_record(value)
        || typeof value.leaseId !== 'string'
        || value.leaseId.length === 0
    ) return undefined;
    return Object.freeze({ ...correlation, leaseId: value.leaseId });
}

/**
 * Walk a wire array of ordinal-bearing records, enforcing that the ordinals are
 * exactly `0..length-1` with no gaps and no repeats.
 *
 * Denseness is what lets a commit address cells by ordinal alone: a sparse or
 * duplicated set would leave the correspondence between the two messages
 * ambiguous, and the ambiguity would be resolved on the host, against the
 * document.
 */
function sanitized_ordinal_list<T extends { readonly ordinal: number }>(
    value: unknown,
    sanitize: (entry: Record<string, unknown>) => T | undefined,
): readonly T[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const seen = new Set<number>();
    const out: T[] = [];
    for (const raw of value) {
        if (!is_plain_record(raw)) return undefined;
        const { ordinal } = raw;
        if (!is_source_index(ordinal) || ordinal >= value.length || seen.has(ordinal)) {
            return undefined;
        }
        const entry = sanitize(raw);
        if (entry === undefined) return undefined;
        seen.add(ordinal);
        out.push(entry);
    }
    return Object.freeze(out);
}

export function sanitized_prepare_history_replay_request(
    value: unknown,
): PrepareHistoryReplayRequest | undefined {
    if (!is_plain_record(value)) return undefined;
    const raw_cells = value.cells;
    const raw_highlights = value.highlights;
    const raw_structures = value.structures ?? [];
    if (!Array.isArray(raw_cells)
        || !Array.isArray(raw_highlights)
        || !Array.isArray(raw_structures)) return undefined;
    let touched_cells = raw_cells.length + raw_highlights.length;
    if (touched_cells > MAX_HISTORY_ACTION_CELLS) return undefined;
    if (raw_structures.length > MAX_HISTORY_ACTION_CELLS) return undefined;
    for (const raw of raw_structures) {
        if (!is_plain_record(raw)
            || !is_plain_record(raw.expected)
            || !is_plain_record(raw.desired)) return undefined;
        const structural_count = (side: Record<string, unknown>): number => Math.max(
            1,
            Array.isArray(side.appendedRows) ? side.appendedRows.length : 0,
            Array.isArray(side.tailRemovals) ? side.tailRemovals.length : 0,
        );
        touched_cells += Math.max(
            structural_count(raw.expected),
            structural_count(raw.desired),
        );
        if (touched_cells > MAX_HISTORY_ACTION_CELLS) return undefined;
    }
    try {
        // This is deliberately before any owner below. Expected and desired
        // structural arms may each approach the durable-leaf limit, and an
        // untrusted renderer can send arbitrarily many of them unless the whole
        // request is bounded before those arms are cloned and retained.
        assert_json_encoded_bound(value, MAX_HISTORY_ACTION_ENCODED_BYTES);
    } catch {
        return undefined;
    }
    const correlation = sanitized_correlation(value);
    if (correlation === undefined) return undefined;
    const focus = sanitized_wire_history_replay_focus(value.focus);
    if (focus === undefined) return undefined;

    const cells = sanitized_ordinal_list<HistoryReplayCellInput>(value.cells, (raw) => {
        const worksheet = sanitized_wire_worksheet_target(raw.worksheet);
        const overlay = sanitized_wire_cell_overlay_state(raw.overlay);
        if (
            !worksheet
            || overlay === undefined
            || !is_source_index(raw.sourceRow)
            || !is_source_index(raw.sourceColumn)
            || !is_source_index(raw.ordinal)
        ) return undefined;
        return Object.freeze({
            ordinal: raw.ordinal,
            worksheet,
            sourceRow: raw.sourceRow,
            sourceColumn: raw.sourceColumn,
            overlay,
        });
    });
    if (cells === undefined) return undefined;

    const highlights = sanitized_ordinal_list<HistoryReplayHighlightInput>(
        value.highlights,
        (raw) => {
            const worksheet = sanitized_wire_worksheet_target(raw.worksheet);
            const expected = sanitized_wire_highlight_color(raw.expected);
            const desired = sanitized_wire_highlight_color(raw.desired);
            if (
                !worksheet
                || expected === undefined
                || desired === undefined
                || !is_source_index(raw.sourceRow)
                || !is_source_index(raw.sourceColumn)
                || !is_source_index(raw.ordinal)
            ) return undefined;
            return Object.freeze({
                ordinal: raw.ordinal,
                worksheet,
                sourceRow: raw.sourceRow,
                sourceColumn: raw.sourceColumn,
                expected,
                desired,
            });
        },
    );
    if (highlights === undefined) return undefined;

    const structures = sanitized_ordinal_list<HistoryReplayStructuralInput>(
        value.structures ?? [],
        (raw) => {
            const worksheet = sanitized_wire_worksheet_target(raw.worksheet);
            if (!worksheet || !is_source_index(raw.ordinal)
                || !is_plain_record(raw.expected) || !is_plain_record(raw.desired)) {
                return undefined;
            }
            try {
                return Object.freeze({
                    ordinal: raw.ordinal,
                    worksheet,
                    expected: own_pending_structural_changes(raw.expected),
                    desired: own_pending_structural_changes(raw.desired),
                });
            } catch {
                return undefined;
            }
        },
    );
    // Any one arm may be empty, but the complete replay must name a mutation.
    if (structures === undefined) return undefined;
    const raw_admission_ids = value.rowAdmissionRequestIds ?? [];
    if (
        !Array.isArray(raw_admission_ids)
        || raw_admission_ids.length > MAX_PENDING_APPENDED_ROWS
        || raw_admission_ids.some((id) => typeof id !== 'string'
            || id.length === 0 || id.length > 256)
        || new Set(raw_admission_ids).size !== raw_admission_ids.length
    ) return undefined;
    const rowAdmissionRequestIds = Object.freeze([...raw_admission_ids] as string[]);
    if (cells.length === 0 && highlights.length === 0 && structures.length === 0) {
        return undefined;
    }

    return Object.freeze({
        ...correlation,
        cells,
        highlights,
        structures,
        ...(rowAdmissionRequestIds.length === 0 ? {} : { rowAdmissionRequestIds }),
        focus,
    });
}

/**
 * Whether this request's replay needs an edit session held.
 *
 * The host's ONE derivation of that rule, over a request the host itself
 * sanitized: admission gates on it and the lease binds to it, and if those two
 * read it differently a lease could be issued under session assumptions the gate
 * never applied. Deliberately a function of the sanitized request rather than
 * anything the renderer asserts — a claim of "highlights only" would otherwise be
 * a way to write pending edits with no session behind them.
 *
 * Cells, never the absence of highlights: one chronological history means a
 * single action can carry both kinds, and a mixed request writes pending edits
 * and so still requires a session.
 */
export function replay_request_requires_edit_session(
    request: PrepareHistoryReplayRequest,
): boolean {
    return request.cells.length > 0 || (request.structures?.length ?? 0) > 0;
}

export function sanitized_commit_history_replay_request(
    value: unknown,
): CommitHistoryReplayRequest | undefined {
    if (!is_plain_record(value)) return undefined;
    const raw_cells = value.cells;
    const raw_highlights = value.highlights;
    const raw_structures = value.structures ?? [];
    if (!Array.isArray(raw_cells)
        || !Array.isArray(raw_highlights)
        || !Array.isArray(raw_structures)) return undefined;
    if (raw_cells.length + raw_highlights.length + raw_structures.length
        > MAX_HISTORY_ACTION_CELLS) return undefined;
    try {
        assert_json_encoded_bound(value, MAX_HISTORY_ACTION_ENCODED_BYTES);
    } catch {
        return undefined;
    }
    const identity = sanitized_lease_identity(value);
    if (
        identity === undefined
        || typeof value.mutationId !== 'string'
        || value.mutationId.length === 0
    ) return undefined;

    const cells = sanitized_ordinal_list<HistoryReplayCellWrite>(value.cells, (raw) => {
        if (!is_source_index(raw.ordinal)) return undefined;
        if (raw.entry === null) {
            return Object.freeze({ ordinal: raw.ordinal, entry: null });
        }
        // A legacy slot's own form. Accepted as-is: it is one string, there is
        // nothing in it to validate beyond its type, and it is the only way an
        // unobserved base survives the round trip.
        if (typeof raw.entry === 'string') {
            return Object.freeze({ ordinal: raw.ordinal, entry: raw.entry });
        }
        // The STRICT guard, not the save path's `sanitized_wire_dirty_entry`,
        // which drops a malformed run side and keeps the entry. That is the
        // right policy for a save — the plain projection is still the text the
        // user committed — but not for a replay: an undo that restores the
        // user's styled text with the styling quietly stripped is a wrong undo,
        // and refusing the whole replay leaves history where it was.
        if (!is_strict_wire_dirty_entry(raw.entry)) return undefined;
        // The guard proves the shape, but it does not make the caller's object
        // ours. Copy every dimension, including move and edit-order metadata.
        return Object.freeze({
            ordinal: raw.ordinal,
            entry: copy_dirty_entry(raw.entry),
        });
    });
    if (cells === undefined) return undefined;

    // Highlight writes name an ordinal and nothing else: what to write is
    // already in the prepared request's `desired`, which the host verified when
    // it issued the lease. Letting the commit restate it would be letting it
    // choose a colour preparation never checked.
    const highlights = sanitized_ordinal_list<HistoryReplayHighlightWrite>(
        value.highlights,
        (raw) => (is_source_index(raw.ordinal)
            ? Object.freeze({ ordinal: raw.ordinal })
            : undefined),
    );
    if (highlights === undefined) return undefined;

    const structures = sanitized_ordinal_list<HistoryReplayStructuralWrite>(
        value.structures ?? [],
        (raw) => (is_source_index(raw.ordinal)
            ? Object.freeze({ ordinal: raw.ordinal })
            : undefined),
    );
    if (structures === undefined) return undefined;

    return Object.freeze({
        ...identity,
        mutationId: value.mutationId,
        cells,
        highlights,
        structures,
    });
}

export function sanitized_abandon_history_replay_request(
    value: unknown,
): AbandonHistoryReplayRequest | undefined {
    return sanitized_lease_identity(value);
}

/**
 * A stable fingerprint of a commit's proposal, for telling a duplicate delivery
 * from a different proposal wearing the same lease.
 *
 * Built from the sanitized request, so it fingerprints what the host accepted
 * rather than the bytes that arrived, and ordered by ordinal so two encodings of
 * one proposal agree.
 */
export function history_replay_proposal_digest(
    request: CommitHistoryReplayRequest,
): string {
    const cells = [...request.cells]
        .sort((left, right) => left.ordinal - right.ordinal)
        .map((write) => [
            write.ordinal,
            // Tagged, so a legacy string and an entry whose value happens to
            // equal it cannot digest alike: they differ in whether the base is
            // observed, which is exactly what a proposal must not blur.
            write.entry === null ? null : typeof write.entry === 'string' ? ['legacy', write.entry] : [
                write.entry.value,
                write.entry.base,
                write.entry.valueRuns ?? null,
                write.entry.baseRuns ?? null,
                write.entry.baseFormula ?? null,
                // Presence-tagged, not `?? null`: for the link dimensions ABSENT
                // and `null` are different instructions — "leave the cell's link
                // alone" versus "clear it" (see `CsvDirtyEntry`) — so collapsing
                // them made two genuinely different proposals digest alike, and a
                // link-only difference read as a duplicate commit. The run sides
                // above carry no such distinction: absent and null both mean no
                // runs.
                'link' in write.entry ? ['set', write.entry.link] : ['absent'],
                'baseLink' in write.entry ? ['set', write.entry.baseLink] : ['absent'],
                write.entry.observedBase === undefined ? ['absent'] : [
                    'observed',
                    write.entry.observedBase.value,
                    write.entry.observedBase.runs ?? null,
                    write.entry.observedBase.formula ?? null,
                    'link' in write.entry.observedBase
                        ? ['set', write.entry.observedBase.link]
                        : ['absent'],
                ],
                write.entry.writeValue === true ? ['write-value'] : ['infer-value'],
                write.entry.retainValue === true ? ['retain-value'] : ['infer-membership'],
                write.entry.formattingKnown === true
                    ? ['known-formatting']
                    : ['unknown-formatting'],
                write.entry.movedFrom === undefined ? null : [
                    write.entry.movedFrom.row,
                    write.entry.movedFrom.col,
                    write.entry.movedFrom.order,
                    write.entry.movedFrom.rowIdentity ?? null,
                    (write.entry.movedFrom.previous ?? []).map((move) => [
                        move.sourceRow,
                        move.sourceCol,
                        move.destinationRow,
                        move.destinationCol,
                        move.order,
                        move.sourceRowIdentity ?? null,
                        move.destinationRowIdentity ?? null,
                        // Appended only when present, as `content` below.
                        ...(move.format === true ? ['format'] : []),
                    ]),
                    // Appended only when present, so entries without it
                    // keep the digest they had before it existed.
                    ...(write.entry.movedFrom.content === undefined ? [] : [
                        write.entry.movedFrom.content === null ? null : [
                            write.entry.movedFrom.content.row,
                            write.entry.movedFrom.content.col,
                        ],
                    ]),
                    ...(write.entry.movedFrom.format === undefined ? [] : [
                        ['format', write.entry.movedFrom.format],
                    ]),
                ],
                write.entry.valueEditOrder ?? null,
                write.entry.formulaReferenceBases ?? null,
                write.entry.formulaAnchors ?? null,
                // Appended only when present, so entries without stored
                // kinds keep the digest they had before kinds existed.
                ...(write.entry.baseKind === undefined && write.entry.observedBase?.kind === undefined
                    ? []
                    : [['kinds', write.entry.baseKind ?? null, write.entry.observedBase?.kind ?? null]]),
                ...(write.entry.fileKindUnknown === true ? [['kind-unknown']] : []),
                ...(write.entry.valueKind === undefined ? [] : [['value-kind', write.entry.valueKind]]),
                ...(write.entry.clonedFrom === undefined ? [] : [['cloned-from', write.entry.clonedFrom]]),
                ...(write.entry.storedValue === undefined ? [] : [['stored', write.entry.storedValue]]),
            ],
        ]);
    const highlights = [...request.highlights]
        .sort((left, right) => left.ordinal - right.ordinal)
        .map((write) => write.ordinal);
    const structures = [...(request.structures ?? [])]
        .sort((left, right) => left.ordinal - right.ordinal)
        .map((write) => write.ordinal);
    return JSON.stringify([request.mutationId, cells, highlights, structures]);
}
