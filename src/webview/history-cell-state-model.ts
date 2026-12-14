/**
 * The historical state of one cell's pending-edit overlay, and the sparse
 * transitions undo/redo replays against it.
 *
 * A worksheet's unsaved work has two INDEPENDENT dimensions (see
 * pending-changes.ts): the cell VALUE and the whole-cell HYPERLINK. In
 * `CsvDirtyEntry` an absent `link` field means "no link change — leave the
 * cell's hyperlink untouched", which is a different fact from a present `null`
 * ("clear the link"). History must preserve that distinction: an undo of a
 * link-only edit may not rewrite the value dimension, and an undo of a
 * value-only edit may not touch the link. Collapsing the two into one
 * "effective content" per side would make every undo a whole-cell replacement,
 * so an unrelated external change to the untouched dimension would be
 * destroyed on the next save.
 *
 * Two further facts are load-bearing and are therefore represented explicitly
 * rather than inferred from content:
 *
 *   - Overlay MEMBERSHIP. "No overlay for this cell" and "an overlay whose
 *     value happens to equal the cell's persisted content" are observably
 *     different: membership drives the dirty tint, rides in the durable
 *     `pendingEdits` payload, and participates in `collect_save_payload`.
 *     Redo of a discard must restore *absence*, not re-derive content — see
 *     {@link CellHistoryTransitionMode}.
 *   - `base_pending`. A legacy durable entry arrives with a placeholder base
 *     of `''` (edit-session-store.ts `normalize`) and blocks saving until
 *     `resolve_pending_bases` captures the true base. History that dropped the
 *     flag would promote the placeholder to a real base.
 *
 * This module is pure: no React, no Glide, no host protocol. Comparison is
 * delegated to the existing semantic helpers (`cell_edits_equal`,
 * `hyperlinks_equal`) rather than reimplemented, so history agrees with the
 * save path about what "changed" means.
 */

import {
    hyperlinks_equal,
    type CellHyperlink,
    type CellTextStyle,
    type RichText,
    type RichTextRun,
} from '../cell-content';
import { cell_edits_equal } from '../cell-edit-model';
import { stored_cells_match, type StoredCell, type StoredCellFormat, type StoredCellRestore } from '../stored-cell';
import type { PendingFormulaReferenceBasis, RowIdentity } from '../pending-changes';
import type { FormulaAnchors } from '../formula-anchors';
import {
    dirty_entry_value_dimension_present,
    cloned_origins_equal,
    type ClonedCellOrigin,
    make_dirty_entry,
    move_provenance_equal,
    worksheet_target_matches,
    type CsvDirtyEntry,
    type StoredCellKind,
    type WorksheetTarget,
} from '../types';

/** A dirty entry as the store holds it: the wire shape plus the unresolved-base flag. */
export type HistoryDirtyEntry = CsvDirtyEntry & { readonly base_pending?: boolean };

// --- Values ---

/**
 * One side of the value dimension. `runs` is present only when that side
 * carries styles or marks literal = text, mirroring `CsvDirtyEntry` so a plain
 * edit round-trips through history in its exact legacy shape.
 */
export interface HistoryValue {
    readonly formula?: true;
    readonly text: string;
    readonly runs?: RichText;
    /**
     * How a save stored this content, when a receipt said so: the `baseKind`
     * a replayed entry carries. On a pending value, how Save will store it
     * (`valueKind`). Not part of {@link history_values_equal}: it qualifies
     * what the file holds, not what the user saw.
     */
    readonly kind?: StoredCellKind;
    /**
     * The stored cell this content puts back when a replay brings it back:
     * what the file stored before a Save wrote over it, from that Save's
     * receipt (`CsvDirtyEntry.storedValue`). Not part of
     * {@link history_values_equal} either.
     */
    readonly restore?: StoredCellRestore;
    /**
     * How the file stores this content, when a Save wrote it and its receipt
     * said so: what a later Save's receipt finds there if nothing else
     * changed it, whatever the reader shows it as (`1.0` reads as `1`). Not
     * part of {@link history_values_equal}.
     */
    readonly stored?: StoredCell;
}

/**
 * Whether two pending values say alike how Save stores them. Only text (`t`)
 * says anything a dirty entry keeps (`valueKind`): any other kind a value
 * carries (the file's number under a rebased anchor, say) is dropped when the
 * value lands in the store, so it never tells two values apart.
 */
export function value_kinds_equal(left: HistoryValue, right: HistoryValue): boolean {
    return (left.kind === 't') === (right.kind === 't');
}

/** `value` qualified by the kind a save stored it as, when known. */
export function history_value_with_kind(value: HistoryValue, kind: StoredCellKind | undefined): HistoryValue {
    return kind === undefined ? value : { ...value, kind };
}

/** `value` with the stored cell it puts back, when it is that restore's text. */
export function history_value_with_restore(value: HistoryValue, restore: StoredCellRestore | undefined): HistoryValue {
    if (restore === undefined || restore.value !== value.text) return value;
    return { ...value, restore };
}

export function history_value(text: string, runs?: RichText, formula?: true): HistoryValue {
    if (formula) return { text, formula };
    return runs === undefined ? { text } : { text, runs };
}

export function history_values_equal(left: HistoryValue, right: HistoryValue): boolean {
    return cell_edits_equal(
        { text: left.text, rich: left.runs },
        { text: right.text, rich: right.runs },
    );
}

// --- Overlay state ---

/**
 * The value dimension of a present overlay.
 *
 * `untouched` is a link-only entry: the entry's `value`/`base` fields hold the
 * cell's *unedited* text, which must be preserved so the entry can be
 * reconstructed, but which does not represent a value change. The field is
 * named `anchor` rather than `value` so no caller mistakes it for one.
 *
 * `present` means the value dimension is part of the overlay. It deliberately
 * does NOT assert that value differs from base: `resolve_pending_bases`
 * (edit-session-store.ts) captures a true base for a legacy entry and can
 * produce `{value: A, base: A}`, an entry that is genuinely in the map — and
 * therefore tinted, persisted, and saved — while comparing equal. Membership
 * and semantic inequality are different facts.
 */
export interface UntouchedValueDimension {
    readonly kind: 'untouched';
    readonly anchor: HistoryValue;
}

export interface PresentValueDimension {
    readonly kind: 'present';
    readonly value: HistoryValue;
    readonly base: HistoryValue;
    readonly basePending: boolean;
    /** Present only for the A -> C on disk, pending A write case. */
    readonly writeValue?: true;
    /** Preserve otherwise ambiguous equal-value membership without writing text. */
    readonly retainValue?: true;
    /** Absent run sides were observed and therefore mean plain formatting. */
    readonly formattingKnown?: true;
    readonly movedFrom?: CsvDirtyEntry['movedFrom'];
    readonly valueEditOrder?: number;
    readonly formulaReferenceBases?: readonly PendingFormulaReferenceBasis[];
    readonly formulaAnchors?: FormulaAnchors;
    readonly clonedFrom?: ClonedCellOrigin;
}

export type OverlayValueDimension = UntouchedValueDimension | PresentValueDimension;

/** The hyperlink dimension. `untouched` = absent `link` field, i.e. "leave the
 *  cell's link alone"; a present dimension with `value: null` clears it. */
export interface UntouchedHyperlinkDimension {
    readonly kind: 'untouched';
}

export interface PresentHyperlinkDimension {
    readonly kind: 'present';
    readonly value: CellHyperlink | null;
    readonly base: CellHyperlink | null;
}

export type OverlayHyperlinkDimension =
    | UntouchedHyperlinkDimension
    | PresentHyperlinkDimension;

export interface AbsentCellOverlayState {
    readonly kind: 'absent';
}

/**
 * A present overlay: an entry in the dirty map, with at least one dimension in
 * it. The three arms enumerate the combinations a real entry can have, so an
 * entry with neither dimension — which the save path would have nothing to do
 * with — is unrepresentable rather than merely undocumented.
 */
export type PresentCellOverlayState =
    | {
        readonly kind: 'present';
        readonly value: PresentValueDimension;
        readonly hyperlink: UntouchedHyperlinkDimension;
    }
    | {
        readonly kind: 'present';
        readonly value: UntouchedValueDimension;
        readonly hyperlink: PresentHyperlinkDimension;
    }
    | {
        readonly kind: 'present';
        readonly value: PresentValueDimension;
        readonly hyperlink: PresentHyperlinkDimension;
    };

/**
 * A cell's overlay membership. `absent` is not "empty content" — it is the
 * absence of a map entry.
 */
export type CellOverlayState = AbsentCellOverlayState | PresentCellOverlayState;

const ABSENT: AbsentCellOverlayState = Object.freeze({ kind: 'absent' as const });

export function absent_overlay(): AbsentCellOverlayState {
    return ABSENT;
}

export function value_only_overlay(
    value: HistoryValue,
    base: HistoryValue,
    base_pending = false,
    write_value?: true,
    retain_value?: true,
    formatting_known?: true,
    moved_from?: CsvDirtyEntry['movedFrom'],
    value_edit_order?: number,
    formula_reference_bases?: readonly PendingFormulaReferenceBasis[],
    formula_anchors?: FormulaAnchors,
    cloned_from?: ClonedCellOrigin,
): PresentCellOverlayState {
    return {
        kind: 'present',
        value: {
            kind: 'present',
            value,
            base,
            basePending: base_pending,
            ...(write_value === true ? { writeValue: true as const } : {}),
            ...(retain_value === true ? { retainValue: true as const } : {}),
            ...(formatting_known === true ? { formattingKnown: true as const } : {}),
            ...(moved_from === undefined ? {} : { movedFrom: moved_from }),
            ...(value_edit_order === undefined ? {} : { valueEditOrder: value_edit_order }),
            ...(formula_reference_bases === undefined
                ? {}
                : { formulaReferenceBases: formula_reference_bases }),
            ...(formula_anchors === undefined ? {} : { formulaAnchors: formula_anchors }),
            ...(cloned_from === undefined ? {} : { clonedFrom: cloned_from }),
        },
        hyperlink: { kind: 'untouched' },
    };
}

export function hyperlink_only_overlay(
    anchor: HistoryValue,
    value: CellHyperlink | null,
    base: CellHyperlink | null,
): PresentCellOverlayState {
    return {
        kind: 'present',
        value: { kind: 'untouched', anchor },
        hyperlink: { kind: 'present', value, base },
    };
}

export function combined_overlay(
    value: HistoryValue,
    base: HistoryValue,
    hyperlink: CellHyperlink | null,
    base_hyperlink: CellHyperlink | null,
    base_pending = false,
    write_value?: true,
    retain_value?: true,
    formatting_known?: true,
    moved_from?: CsvDirtyEntry['movedFrom'],
    value_edit_order?: number,
    formula_reference_bases?: readonly PendingFormulaReferenceBasis[],
    formula_anchors?: FormulaAnchors,
    cloned_from?: ClonedCellOrigin,
): PresentCellOverlayState {
    return {
        kind: 'present',
        value: {
            kind: 'present',
            value,
            base,
            basePending: base_pending,
            ...(write_value === true ? { writeValue: true as const } : {}),
            ...(retain_value === true ? { retainValue: true as const } : {}),
            ...(formatting_known === true ? { formattingKnown: true as const } : {}),
            ...(moved_from === undefined ? {} : { movedFrom: moved_from }),
            ...(value_edit_order === undefined ? {} : { valueEditOrder: value_edit_order }),
            ...(formula_reference_bases === undefined
                ? {}
                : { formulaReferenceBases: formula_reference_bases }),
            ...(formula_anchors === undefined ? {} : { formulaAnchors: formula_anchors }),
            ...(cloned_from === undefined ? {} : { clonedFrom: cloned_from }),
        },
        hyperlink: { kind: 'present', value: hyperlink, base: base_hyperlink },
    };
}

/**
 * What the value dimension of a link-carrying entry MEANS — a fact the entry's
 * fields cannot express.
 *
 * `{value: 'A', base: 'A', link, baseLink}` is produced by three different
 * intents, all in `use-editing.ts`:
 *   - attaching a link to an unedited cell (`commit_hyperlink`'s link-only
 *     branch): the value fields are just the unedited text — `'link-only'`;
 *   - reverting the text of a cell that has a pending link (`settle_edit`,
 *     "the entry survives as link-only, its value dimension back at the base"):
 *     the value dimension was deliberately REMOVED — `'link-only'`;
 *   - attaching a link to an existing resolved legacy no-op entry, which
 *     `commit_hyperlink` builds by copying that pending entry: the value
 *     dimension is genuinely still in the overlay — `'in-overlay'`.
 *
 * Prior membership does not decide this: the second and third cases both follow
 * a state that had a value dimension. Only the writer knows its own intent, so
 * it says. `'infer'` is for readers with no intent to declare (hydration,
 * enumerating a store) and falls back to whether the value differs from base.
 */
export type ValueDimensionIntent = 'in-overlay' | 'link-only' | 'infer';

/**
 * Read a store entry into its overlay state.
 *
 * Every entry without a link keeps a present value dimension — including one
 * whose value equals its base (a resolved legacy no-op) and one awaiting its
 * true base — because such an entry is in the map, and so tinted, persisted and
 * saved, regardless of comparing equal.
 */
export function overlay_state_from_dirty_entry(
    entry: HistoryDirtyEntry,
    value_intent: ValueDimensionIntent = 'infer',
): PresentCellOverlayState {
    const value = history_value_with_restore(
        history_value_with_kind(history_value(entry.value, entry.valueRuns), entry.valueKind),
        entry.storedValue,
    );
    const base = history_value_with_kind(
        history_value(entry.base, entry.baseRuns, entry.baseFormula),
        entry.baseKind,
    );
    const base_pending = entry.base_pending === true;
    const link_present = entry.link !== undefined;
    // A link-only entry is the ONLY case where the value fields are not a
    // value change: they are the unedited text the link was attached to.
    const value_untouched = link_present
        && !base_pending
        && value_intent !== 'in-overlay'
        && entry.retainValue !== true
        && entry.movedFrom === undefined
        && entry.clonedFrom === undefined
        && entry.valueEditOrder === undefined
        && entry.formulaReferenceBases === undefined
        && entry.formulaAnchors === undefined
        && (
            value_intent === 'link-only'
            || !dirty_entry_value_dimension_present(entry)
        );

    if (value_untouched) {
        return hyperlink_only_overlay(base, entry.link ?? null, entry.baseLink ?? null);
    }
    if (link_present) {
        return combined_overlay(
            value,
            base,
            entry.link ?? null,
            entry.baseLink ?? null,
            base_pending,
            entry.writeValue,
            entry.retainValue,
            entry.formattingKnown,
            entry.movedFrom,
            entry.valueEditOrder,
            entry.formulaReferenceBases,
            entry.formulaAnchors,
            entry.clonedFrom,
        );
    }
    return value_only_overlay(
        value,
        base,
        base_pending,
        entry.writeValue,
        entry.retainValue,
        entry.formattingKnown,
        entry.movedFrom,
        entry.valueEditOrder,
        entry.formulaReferenceBases,
        entry.formulaAnchors,
        entry.clonedFrom,
    );
}

/** Rebuild the store entry a present overlay state describes. */
export function dirty_entry_from_overlay_state(
    state: PresentCellOverlayState,
): HistoryDirtyEntry {
    const value = state.value.kind === 'untouched' ? state.value.anchor : state.value.value;
    const base = state.value.kind === 'untouched' ? state.value.anchor : state.value.base;
    const entry = make_dirty_entry(
        value.text,
        base.text,
        value.runs,
        base.runs,
        state.hyperlink.kind === 'present' ? state.hyperlink.value : undefined,
        state.hyperlink.kind === 'present' ? state.hyperlink.base : undefined,
        state.value.kind === 'present' ? {
            baseFormula: base.formula,
            baseKind: base.kind,
            valueKind: value.kind === 't' ? 't' : undefined,
            storedValue: value.restore,
            writeValue: state.value.writeValue,
            retainValue: state.value.retainValue,
            formattingKnown: state.value.formattingKnown,
            movedFrom: state.value.movedFrom,
            valueEditOrder: state.value.valueEditOrder,
            formulaReferenceBases: state.value.formulaReferenceBases,
            formulaAnchors: state.value.formulaAnchors,
            clonedFrom: state.value.clonedFrom,
        // A link-only entry's text is still a stored value: how the file
        // stored it rides along, or a replay compares it as changed.
        } : { baseFormula: base.formula, baseKind: base.kind },
    );
    const base_pending = state.value.kind === 'present' && state.value.basePending;
    return base_pending ? { ...entry, base_pending: true } : entry;
}

export function overlay_states_equal(left: CellOverlayState, right: CellOverlayState): boolean {
    if (left.kind !== right.kind) return false;
    if (left.kind === 'absent' || right.kind === 'absent') return true;
    return value_dimensions_equal(left.value, right.value)
        && hyperlink_dimensions_equal(left.hyperlink, right.hyperlink);
}

function value_dimensions_equal(
    left: OverlayValueDimension,
    right: OverlayValueDimension,
): boolean {
    if (left.kind === 'untouched') {
        return right.kind === 'untouched'
            && history_values_equal(left.anchor, right.anchor);
    }
    if (right.kind === 'untouched') return false;
    return left.basePending === right.basePending
        && left.writeValue === right.writeValue
        && left.retainValue === right.retainValue
        && left.formattingKnown === right.formattingKnown
        && move_provenance_equal(left.movedFrom, right.movedFrom)
        && left.valueEditOrder === right.valueEditOrder
        && JSON.stringify(left.formulaReferenceBases ?? [])
            === JSON.stringify(right.formulaReferenceBases ?? [])
        && JSON.stringify(left.formulaAnchors ?? null)
            === JSON.stringify(right.formulaAnchors ?? null)
        && cloned_origins_equal(left.clonedFrom, right.clonedFrom)
        && history_values_equal(left.value, right.value)
        && value_kinds_equal(left.value, right.value)
        && history_values_equal(left.base, right.base);
}

function hyperlink_dimensions_equal(
    left: OverlayHyperlinkDimension,
    right: OverlayHyperlinkDimension,
): boolean {
    if (left.kind !== right.kind) return false;
    if (left.kind === 'untouched' || right.kind === 'untouched') return true;
    return hyperlinks_equal(left.value, right.value)
        && hyperlinks_equal(left.base, right.base);
}

// --- Transitions ---

/**
 * How a replayed dimension is applied.
 *
 * `semantic` carries content: "the value here was X, make it Y". The host
 * compares X against the cell's current persisted content and refuses when it
 * disagrees (a compare-and-swap, not a rebase), so an undo cannot bless an
 * unrelated external change as its new conflict base.
 *
 * `membership` carries no content for its destination: "there was an overlay
 * here, and after this action there was none". This is what makes redo of a
 * discard a genuine no-op on cell content. Replaying a discard by sending its
 * historical persisted content would instead manufacture a fresh dirty edit
 * against whatever is on disk now — after an intervening save that content is
 * stale, and the redo would write it back over the saved value.
 *
 * That is about a file that moved for a reason history did not see. A save this
 * window made is handled before any replay: `rebase_saved_cell_delta` rewrites
 * the recorded states over what the save wrote, so by then the destination is
 * an explicit state showing the earlier content, not an absence.
 */
export type CellHistoryTransitionMode = 'semantic' | 'membership';

/** One side of a transition: the content, and whether it was in the overlay. */
export interface HistoryDimensionSide<T> {
    readonly content: T;
    readonly overlay: 'absent' | 'present';
}

export interface ValueTransition {
    readonly mode: CellHistoryTransitionMode;
    readonly expected: HistoryDimensionSide<HistoryValue>;
    readonly desired: HistoryDimensionSide<HistoryValue>;
}

export interface HyperlinkTransition {
    readonly mode: CellHistoryTransitionMode;
    readonly expected: HistoryDimensionSide<CellHyperlink | null>;
    readonly desired: HistoryDimensionSide<CellHyperlink | null>;
}

/**
 * One cell's participation in a history action.
 *
 * `worksheet` is the FULL {@link WorksheetTarget} captured when the action was
 * recorded, never a bare index. A workbook reordered externally would
 * otherwise reattach the action to whatever sheet now occupies that slot, and
 * because the replay compare-and-swap only checks cell *content*, an undo
 * whose expected value happened to match would be authorized against the wrong
 * worksheet. `types.ts` makes the same point about durable `pendingEdits`
 * ("the name is load-bearing") and resolves through `worksheet_target_lookup`,
 * which prefers `worksheetId`, then `sheetName`, and falls back to the index
 * only when neither is known.
 *
 * At least one dimension is touched, enforced by {@link TouchedDimensions}: a
 * delta touching neither is not a delta.
 */
export interface CellHistoryDeltaBase {
    readonly worksheet: WorksheetTarget;
    readonly sourceRow: number;
    readonly sourceColumn: number;
    readonly beforeOverlay: CellOverlayState;
    readonly afterOverlay: CellOverlayState;
}

export type TouchedDimensions =
    | { readonly value: ValueTransition; readonly hyperlink?: never }
    | { readonly value?: never; readonly hyperlink: HyperlinkTransition }
    | { readonly value: ValueTransition; readonly hyperlink: HyperlinkTransition };

export type CellHistoryDelta = CellHistoryDeltaBase & TouchedDimensions;

export type HistoryDirection = 'undo' | 'redo';

/** The side of a transition a direction restores: undo goes to `expected`. */
export function transition_side<T>(
    transition: { readonly expected: HistoryDimensionSide<T>; readonly desired: HistoryDimensionSide<T> },
    direction: HistoryDirection,
): HistoryDimensionSide<T> {
    return direction === 'undo' ? transition.expected : transition.desired;
}

/** The overlay state a direction restores. */
export function overlay_for_direction(
    delta: CellHistoryDelta,
    direction: HistoryDirection,
): CellOverlayState {
    return direction === 'undo' ? delta.beforeOverlay : delta.afterOverlay;
}

export function delta_touches_value(delta: CellHistoryDelta): boolean {
    return delta.value !== undefined;
}

export function delta_touches_hyperlink(delta: CellHistoryDelta): boolean {
    return delta.hyperlink !== undefined;
}

/**
 * Build the delta for one cell from the overlay states either side of a user
 * action, plus the cell's persisted content (needed as the content side of a
 * dimension that was not in the overlay).
 *
 * Returns `undefined` when nothing semantically changed, so a no-op gesture
 * records no action. A dimension is included only when it actually moved: a
 * value-only edit yields no hyperlink transition, so replay leaves the link
 * alone.
 */
export function build_cell_history_delta(args: {
    readonly worksheet: WorksheetTarget;
    readonly sourceRow: number;
    readonly sourceColumn: number;
    readonly before: CellOverlayState;
    readonly after: CellOverlayState;
    readonly persistedValue: HistoryValue;
    readonly persistedHyperlink: CellHyperlink | null;
}): CellHistoryDelta | undefined {
    const { before, after, persistedValue, persistedHyperlink } = args;

    const before_value = effective_value_side(before, persistedValue);
    const after_value = effective_value_side(after, persistedValue);
    const before_link = effective_hyperlink_side(before, persistedHyperlink);
    const after_link = effective_hyperlink_side(after, persistedHyperlink);

    const value_moved = !history_values_equal(before_value.content, after_value.content)
        || before_value.overlay !== after_value.overlay
        || value_metadata_moved(before, after);
    const link_moved = !hyperlinks_equal(before_link.content, after_link.content)
        || before_link.overlay !== after_link.overlay
        || hyperlink_metadata_moved(before, after);

    if (!value_moved && !link_moved) return undefined;

    const base: CellHistoryDeltaBase = {
        worksheet: args.worksheet,
        sourceRow: args.sourceRow,
        sourceColumn: args.sourceColumn,
        beforeOverlay: before,
        afterOverlay: after,
    };
    const value_transition: ValueTransition = {
        mode: dimension_mode(before_value.overlay, after_value.overlay),
        expected: before_value,
        desired: after_value,
    };
    const link_transition: HyperlinkTransition = {
        mode: dimension_mode(before_link.overlay, after_link.overlay),
        expected: before_link,
        desired: after_link,
    };
    const delta: CellHistoryDelta = value_moved && link_moved
        ? { ...base, value: value_transition, hyperlink: link_transition }
        : value_moved
            ? { ...base, value: value_transition }
            : { ...base, hyperlink: link_transition };
    // The caller's RichText, CellHyperlink and WorksheetTarget stay reachable and
    // mutable while the gesture is assembled, and a later mutation would silently
    // rewrite what undo replays — `readonly` is a compile-time claim only. So the
    // result is an isolated frozen SNAPSHOT.
    //
    // Not history's ownership, which belongs to recording the action: this shares
    // the caller's strings by value rather than materializing them, because
    // materializing here would copy every string a second time. See
    // `snapshot_owner`.
    return snapshot_cell_history_delta(delta);
}

/**
 * A dimension's replay mode, decided per DIMENSION rather than per cell.
 *
 * `membership` whenever this dimension entered or left the overlay, even if the
 * cell kept an entry throughout: reverting a pending hyperlink while a value
 * edit remains leaves the cell present but takes the link dimension out, and
 * its destination must be restored as absence. Deciding from the cell's
 * membership instead would mark that transition `semantic`, and a redo after an
 * intervening save would replay the historical link as a fresh edit over the
 * saved one — exactly the stale write membership mode exists to prevent.
 */
function dimension_mode(
    before: 'absent' | 'present',
    after: 'absent' | 'present',
): CellHistoryTransitionMode {
    return before === after ? 'semantic' : 'membership';
}

/**
 * Whether the value dimension's conflict metadata moved while its effective
 * content stayed put.
 *
 * Recommitting the same text against a base that changed underneath (disk moved
 * from A to C, so `{value: B, base: A}` becomes `{value: B, base: C}`) leaves
 * the effective value at B and its membership `present`, yet it is observable:
 * the base decides whether the cell reads as conflicted and whether
 * `validate_dirty_bases` will admit the save. The same goes for `basePending`,
 * which blocks saving outright. Neither may be dropped from history, or undo
 * could not restore the prior conflict state.
 *
 * Only a `present` value dimension carries this metadata. When membership
 * itself differs the dimension has already been reported as moved, so a
 * one-sided comparison would be redundant, and reading a link-only entry's
 * anchor here would make attaching a link read as a value change.
 */
function value_metadata_moved(before: CellOverlayState, after: CellOverlayState): boolean {
    const left = present_value_dimension(before);
    const right = present_value_dimension(after);
    if (left === undefined || right === undefined) return false;
    return left.basePending !== right.basePending
        || left.writeValue !== right.writeValue
        || left.retainValue !== right.retainValue
        || left.formattingKnown !== right.formattingKnown
        || !value_kinds_equal(left.value, right.value)
        || !move_provenance_equal(left.movedFrom, right.movedFrom)
        || left.valueEditOrder !== right.valueEditOrder
        || JSON.stringify(left.formulaReferenceBases ?? [])
            !== JSON.stringify(right.formulaReferenceBases ?? [])
        || JSON.stringify(left.formulaAnchors ?? null)
            !== JSON.stringify(right.formulaAnchors ?? null)
        || !cloned_origins_equal(left.clonedFrom, right.clonedFrom)
        || !history_values_equal(left.base, right.base);
}

function present_value_dimension(state: CellOverlayState): PresentValueDimension | undefined {
    return state.kind === 'present' && state.value.kind === 'present' ? state.value : undefined;
}

function present_hyperlink_dimension(
    state: CellOverlayState,
): PresentHyperlinkDimension | undefined {
    return state.kind === 'present' && state.hyperlink.kind === 'present'
        ? state.hyperlink
        : undefined;
}

/**
 * Whether the hyperlink dimension's own metadata moved while its link did not.
 *
 * Two things count. `baseLink` decides whether the link change reads as
 * conflicted, so a base-only move is a real change. And a link-only entry's
 * `anchor` is reconstructed into the entry's `value`/`base` pair, so an
 * external change that moves the anchor (disk A -> C, then recommitting C)
 * changes the base the save is validated against even though nothing about the
 * link moved. The anchor belongs to the hyperlink dimension's own bookkeeping
 * here: the value dimension is untouched on both sides, and attributing it
 * there would emit a value transition that undo would use to rewrite text.
 */
function hyperlink_metadata_moved(before: CellOverlayState, after: CellOverlayState): boolean {
    const left = present_hyperlink_dimension(before);
    const right = present_hyperlink_dimension(after);
    if (left === undefined || right === undefined) return false;
    if (!hyperlinks_equal(left.base, right.base)) return true;
    const left_anchor = untouched_value_anchor(before);
    const right_anchor = untouched_value_anchor(after);
    if (left_anchor === undefined || right_anchor === undefined) return false;
    return !history_values_equal(left_anchor, right_anchor);
}

function untouched_value_anchor(state: CellOverlayState): HistoryValue | undefined {
    return state.kind === 'present' && state.value.kind === 'untouched'
        ? state.value.anchor
        : undefined;
}

/**
 * The value a cell effectively shows in a given overlay state.
 *
 * `overlay` describes THIS DIMENSION's membership, not the cell's: a link-only
 * entry leaves the value dimension out of the overlay just as surely as having
 * no entry at all does, and the cell shows its persisted content either way.
 * Reporting `present` here because *some* dimension was in the overlay would
 * make attaching a link read as a value change, and undo of a link-only edit
 * would then rewrite the cell's text.
 */
function effective_value_side(
    state: CellOverlayState,
    persisted: HistoryValue,
): HistoryDimensionSide<HistoryValue> {
    if (state.kind === 'absent' || state.value.kind === 'untouched') {
        return { content: persisted, overlay: 'absent' };
    }
    return { content: state.value.value, overlay: 'present' };
}

function effective_hyperlink_side(
    state: CellOverlayState,
    persisted: CellHyperlink | null,
): HistoryDimensionSide<CellHyperlink | null> {
    if (state.kind === 'absent' || state.hyperlink.kind === 'untouched') {
        return { content: persisted, overlay: 'absent' };
    }
    return { content: state.hyperlink.value, overlay: 'present' };
}

// --- Rebasing over a save ---

/**
 * What a save wrote into one cell, one field per dimension it actually wrote.
 *
 * A dimension the save left alone is absent here, and history leaves it alone
 * too: a link-only entry writes no text, so the cell's recorded value states
 * still describe the file exactly as they did.
 */
export interface SavedCellContent {
    /** The content now in the file, when the save wrote the value dimension. */
    readonly value?: HistoryValue;
    /**
     * The link now in the file and the one it replaced, when the save wrote the
     * link dimension. `base` answers for a recorded state that never touched
     * the link: what it showed was the link the file held before this save.
     */
    readonly hyperlink?: {
        readonly value: CellHyperlink | null;
        readonly base: CellHyperlink | null;
    };
    /**
     * The pending entry the save wrote, when it wrote the value, as recorded
     * states hold it: its value as the grid held it, and the clone it carried.
     * A state with this value, kind and clone is the saved state, whatever
     * the file stores for it (a clone of a changed file saves as its text).
     */
    readonly entry?: { readonly value: HistoryValue; readonly clone?: ClonedCellOrigin };
    /**
     * For an `.xlsx` save that changed no layout: the files it read and wrote,
     * and the cells it may have changed (`SavedCellsReceipt`).
     */
    readonly receipt?: SavedCellReceipt;
    /**
     * From the Save's receipt: the stored cell the file held before the Save,
     * which showed as `text`, and the one the Save left there
     * (`stored-cell.ts`).
     */
    readonly stored?: {
        readonly text: string;
        readonly before: StoredCell;
        readonly after: StoredCell;
        /**
         * How `before`'s style presents a value, where the Save changed the
         * cell's style: what a restore of it shows until it is saved.
         */
        readonly format?: StoredCellFormat;
    };
    /**
     * The Save wrote the value with no receipt for this worksheet (it was
     * left out, `stored-cell-receipt.ts`), so what it left there is unknown.
     */
    readonly receiptOmitted?: true;
}

/** An `.xlsx` save's files and the cells it may have changed, for one of the cells it wrote. */
export interface SavedCellReceipt {
    /** The file the save read, and the one it wrote. */
    readonly from: string;
    readonly to: string;
    /** The cells of this worksheet whose stored `<c>` the save may have changed. */
    readonly written: ReadonlySet<string>;
    /** No other cell on any sheet changed its value, formula or style. */
    readonly exact: boolean;
}

/**
 * The clone a state recorded before a save carries, over the file the save
 * wrote: the same clone in that file where the save provably left the cells
 * it names alone, or `null` where it may have written one, so the state can
 * no longer be shown exactly. One already of an earlier file stays as it
 * was: it showed, and saves, as its clipboard text. Undefined for a state
 * with no clone, or with the one the save wrote, which the cell now has.
 */
function clone_over_saved(
    recorded: PresentValueDimension | undefined,
    saved: SavedCellContent,
): ClonedCellOrigin | null | undefined {
    const cloned = recorded?.clonedFrom;
    if (cloned === undefined || cloned_origins_equal(cloned, saved.entry?.clone)) return undefined;
    const receipt = saved.receipt;
    if (receipt === undefined) return null;
    if (cloned.revision !== receipt.from) return cloned;
    if (!receipt.exact) return null;
    const cells = [
        ...(cloned.plain === true ? [] : [`${cloned.row}:${cloned.col}`]),
        ...(cloned.content == null ? [] : [`${cloned.content.row}:${cloned.content.col}`]),
    ];
    return cells.some((cell) => receipt.written.has(cell)) ? null : { ...cloned, revision: receipt.to };
}

/**
 * `value`, as a recorded side showed it, with the stored cell a replay of it
 * puts back once `saved` is written.
 *
 * A side whose value was out of the overlay showed the file as it was before
 * this Save: with the receipt, it restores the stored cell the Save found
 * there, while the file still holds the one the Save left. A side that
 * already restores a stored cell from an earlier Save follows this one when
 * this Save wrote over exactly the cell that restore expects, so a chain of
 * Saves on one cell still puts back the first cell, and drops it when this
 * Save's receipt was left out. Anything else is left as it is: a restore
 * expecting another cell is a conflict when it is saved.
 */
function value_restored_over_saved(
    state: CellOverlayState,
    value: HistoryValue,
    saved: SavedCellContent,
): HistoryValue {
    const stored = saved.stored;
    if (stored === undefined) {
        // A Save that wrote the value without saying what it left (its
        // receipt was left out) wrote over the cell every restore here
        // expects: such a side is replayed by its text, as without receipts,
        // never by a stored cell from before that Save. With a receipt, a
        // cell the Save created or cleared leaves a restore as it is: one
        // expecting another cell is a conflict when it is saved.
        if (saved.receiptOmitted !== true || value.restore === undefined) return value;
        const { restore: _dropped, ...text } = value;
        return text;
    }
    if (!value_in_overlay(state)) {
        // Only a value the Save wrote over has an earlier stored cell to restore.
        if (saved.value === undefined || value.restore !== undefined) return value;
        // Content an earlier Save wrote is known by the cell it left, which
        // the reader may show as other text; otherwise by the text the Save
        // validated against.
        const showed_before = value.stored !== undefined
            ? stored_cells_match(value.stored, stored.before)
            : value.text === stored.text;
        if (!showed_before) return value;
        // Recognized by its cell, it showed as the text the Save validated
        // against (the `1e3` typed reads back as `1000`): the text a side
        // recorded over that file shows too, so the two compare equal when
        // one Undo replays over the other's pending restore.
        const shown = value.text === stored.text || value.runs !== undefined || value.formula === true
            ? value
            : { ...value, text: stored.text };
        return history_value_with_restore(shown, {
            value: shown.text,
            cell: stored.before,
            over: stored.after,
            ...(stored.format === undefined ? {} : { format: stored.format }),
        });
    }
    const restore = value.restore;
    if (restore?.over === undefined || !stored_cells_match(restore.over, stored.before)) return value;
    return { ...value, restore: { ...restore, over: stored.after } };
}

/**
 * A delta on a cell a save did not write, over the file it wrote: a clone a
 * recorded state carries, of the file the save read, still clones in the one
 * it wrote when the save left the cells it names as they were (`transition`,
 * the cells it changed on the delta's worksheet). Otherwise unchanged: such a
 * clone saves as its text, as a copy from before the save pastes.
 */
export function restamp_unsaved_cell_delta(
    delta: CellHistoryDelta,
    transition: { readonly before: string; readonly after: string; readonly written: ReadonlySet<string> },
): CellHistoryDelta {
    const restamp = (state: CellOverlayState): CellOverlayState => {
        const cloned = present_value(state)?.clonedFrom;
        if (cloned === undefined || cloned.revision !== transition.before) return state;
        const cells = [
            ...(cloned.plain === true ? [] : [`${cloned.row}:${cloned.col}`]),
            ...(cloned.content == null ? [] : [`${cloned.content.row}:${cloned.content.col}`]),
        ];
        if (cells.some((cell) => transition.written.has(cell))) return state;
        const present = state as PresentCellOverlayState;
        return {
            ...present,
            value: { ...(present.value as PresentValueDimension), clonedFrom: { ...cloned, revision: transition.after } },
        };
    };
    const before = restamp(delta.beforeOverlay);
    const after = restamp(delta.afterOverlay);
    return before === delta.beforeOverlay && after === delta.afterOverlay
        ? delta
        : { ...delta, beforeOverlay: before, afterOverlay: after };
}

/**
 * Re-express one cell's delta over the content a save just wrote.
 *
 * A recorded overlay state says what a cell showed as a difference from the
 * file. A save changes the file and removes the overlay, so every state
 * recorded before it describes a file that no longer exists: the state the save
 * wrote reads `{value: B, base: A}` while the cell now holds no overlay at all,
 * and the replay's compare-and-swap would refuse to undo it forever.
 *
 * So each state keeps what it SHOWED and is rewritten as the overlay that shows
 * it over the saved file. Content equal to the saved content leaves the overlay;
 * anything else becomes an ordinary edit against the saved content. Undo past
 * the save then restores the earlier content as an unsaved change, which is
 * what the user asked for, and the swap stays exact.
 *
 * This is the same rewrite a saved Pending Row's cells get, for the same reason.
 *
 * Returns the delta unchanged when it cannot be rewritten faithfully: a state
 * carrying a cut's provenance, a formula's pending-row or layout references, or
 * a base that was never observed describes more than content, and a replay of
 * it across a save stays refused rather than guessed at. Returns `undefined`
 * when the rewritten sides no longer differ, so the change records nothing.
 */
export function rebase_saved_cell_delta(
    delta: CellHistoryDelta,
    saved: SavedCellContent,
): CellHistoryDelta | undefined {
    if (saved.value === undefined && saved.hyperlink === undefined) return delta;
    const before = delta.beforeOverlay;
    const after = delta.afterOverlay;
    if (!overlay_is_plain_content(before) || !overlay_is_plain_content(after)) return delta;

    // A state with a clone the save may have taken the cells of cannot be
    // shown again exactly: its replay stays refused rather than guessed at.
    if (clone_over_saved(present_value(before), saved) === null
        || clone_over_saved(present_value(after), saved) === null) return delta;
    // Nor can the cell a saved clone replaced, when the Save's receipt does
    // not say how it was stored: its text alone would keep the clone's style.
    if (saved.value !== undefined && saved.entry?.clone !== undefined && saved.stored === undefined) return delta;

    const before_value = value_restored_over_saved(before, recorded_value_content(delta, 'undo'), saved);
    const after_value = value_restored_over_saved(after, recorded_value_content(delta, 'redo'), saved);
    const before_link = recorded_link_content(delta, 'undo', saved);
    const after_link = recorded_link_content(delta, 'redo', saved);
    return build_cell_history_delta({
        worksheet: delta.worksheet,
        sourceRow: delta.sourceRow,
        sourceColumn: delta.sourceColumn,
        before: overlay_over_saved(before, before_value, before_link, saved),
        after: overlay_over_saved(after, after_value, after_link, saved),
        // What a side with a dimension out of the overlay shows. A written
        // dimension shows the saved content; an unwritten one shows what it
        // always did, which both sides agree on whenever both are out.
        persistedValue: saved.value
            ?? (value_in_overlay(before) ? after_value : before_value),
        persistedHyperlink: saved.hyperlink !== undefined
            ? saved.hyperlink.value
            : link_in_overlay(before) ? after_link : before_link,
    });
}

function value_in_overlay(state: CellOverlayState): boolean {
    return state.kind === 'present' && state.value.kind === 'present';
}

function link_in_overlay(state: CellOverlayState): boolean {
    return state.kind === 'present' && state.hyperlink.kind === 'present';
}

/** Whether a state is fully described by the content it shows. */
function overlay_is_plain_content(state: CellOverlayState): boolean {
    if (state.kind === 'absent' || state.value.kind === 'untouched') return true;
    const value = state.value;
    // An ordinary formula edit records an empty list of bases: it names no
    // pending row, and is content like any other.
    return !value.basePending
        && value.movedFrom === undefined
        && (value.formulaReferenceBases ?? []).length === 0
        && value.formulaAnchors === undefined;
}

/** The value a recorded side showed, whether or not it was in the overlay. */
function recorded_value_content(
    delta: CellHistoryDelta,
    direction: HistoryDirection,
): HistoryValue {
    const state = overlay_for_direction(delta, direction);
    if (state.kind === 'present') {
        return state.value.kind === 'present' ? state.value.value : state.value.anchor;
    }
    if (delta.value !== undefined) return transition_side(delta.value, direction).content;
    // A link-only delta never moved the value, so the other side shows the
    // same text. That side has an overlay, or there would be no delta.
    const other = overlay_for_direction(delta, direction === 'undo' ? 'redo' : 'undo');
    if (other.kind === 'absent') return history_value('');
    return other.value.kind === 'present' ? other.value.value : other.value.anchor;
}

/** The link a recorded side showed, whether or not it was in the overlay. */
function recorded_link_content(
    delta: CellHistoryDelta,
    direction: HistoryDirection,
    saved: SavedCellContent,
): CellHyperlink | null {
    const state = overlay_for_direction(delta, direction);
    if (state.kind === 'present' && state.hyperlink.kind === 'present') {
        return state.hyperlink.value;
    }
    if (delta.hyperlink !== undefined) return transition_side(delta.hyperlink, direction).content;
    // The delta never touched the link, so this side showed the file's own.
    return saved.hyperlink?.base ?? null;
}

function present_value(state: CellOverlayState): PresentValueDimension | undefined {
    return state.kind === 'present' && state.value.kind === 'present' ? state.value : undefined;
}

/**
 * Whether `value` is the very cell the save left, though the reader shows it
 * as other text (a stored `1e3` reads as `1000`): it restores that stored
 * cell, or an earlier Save wrote it there. Such a side shows the saved file,
 * so a later Undo or Redo of it finds the file as it expects.
 */
function shows_saved_cell(value: HistoryValue, saved: SavedCellContent): boolean {
    const after = saved.stored?.after;
    const cell = value.restore?.cell ?? value.stored;
    return after !== undefined && cell !== undefined && stored_cells_match(cell, after);
}

/**
 * Whether `value` puts back another stored cell than the one the save left,
 * though both read as the same text (the number 1e3 and the text 1000): a
 * Redo of it still has a cell to write.
 */
function restores_other_cell(value: HistoryValue, saved: SavedCellContent): boolean {
    const after = saved.stored?.after;
    return after !== undefined && value.restore !== undefined && !stored_cells_match(value.restore.cell, after);
}

/** The overlay that shows `value` and `link` over what the save wrote. */
function overlay_over_saved(
    state: CellOverlayState,
    value: HistoryValue,
    link: CellHyperlink | null,
    saved: SavedCellContent,
): CellOverlayState {
    const recorded = present_value(state);
    // A clone of its own, other than the one the save wrote, in the file the
    // save wrote where it can be (`clone_over_saved`).
    const clone = clone_over_saved(recorded, saved) ?? undefined;
    // The saved state: with the entry the save wrote, the one that holds it
    // (a clone's value reads back as other text than its entry held);
    // otherwise the one that shows the saved content.
    const is_saved_entry = recorded !== undefined && saved.entry !== undefined
        && history_values_equal(value, saved.entry.value)
        && (recorded.value.kind === 't') === (saved.entry.value.kind === 't')
        && cloned_origins_equal(recorded.clonedFrom, saved.entry.clone);
    // A dimension the save did not write keeps its recorded membership.
    const value_present = saved.value === undefined
        ? recorded !== undefined
        : is_saved_entry
            ? restores_other_cell(value, saved)
            // A state with a clone that is not the one saved, or another
            // state where a clone was saved, is another cell however alike
            // the text reads.
            : recorded !== undefined && (recorded.clonedFrom !== undefined || saved.entry?.clone !== undefined)
                ? true
                : history_values_equal(value, saved.value)
                    ? restores_other_cell(value, saved)
                    : !shows_saved_cell(value, saved);
    const link_present = saved.hyperlink === undefined
        ? link_in_overlay(state)
        : !hyperlinks_equal(link, saved.hyperlink.value);
    const link_base = saved.hyperlink !== undefined
        ? saved.hyperlink.value
        : state.kind === 'present' && state.hyperlink.kind === 'present'
            ? state.hyperlink.base
            : null;

    if (!value_present) {
        return link_present
            ? hyperlink_only_overlay(saved.value ?? value, link, link_base)
            : absent_overlay();
    }
    // Rewritten over the saved content, the value is an ordinary edit: the
    // flags that disambiguate a value equal to its base no longer apply, and
    // formatting was observed on both sides. An unwritten dimension keeps
    // every field it recorded. Either way a formula keeps its recorded list
    // of bases, which is empty here: empty says it was authored naming no
    // pending row, where a missing list means nobody recorded.
    const base = saved.value ?? recorded!.base;
    const write_value = saved.value === undefined ? recorded?.writeValue : undefined;
    const retain_value = saved.value === undefined ? recorded?.retainValue : undefined;
    const formatting_known = saved.value === undefined ? recorded?.formattingKnown : true;
    return link_present
        ? combined_overlay(
            value, base, link, link_base, false,
            write_value, retain_value, formatting_known,
            undefined, recorded?.valueEditOrder, recorded?.formulaReferenceBases, undefined, clone,
        )
        : value_only_overlay(
            value, base, false,
            write_value, retain_value, formatting_known,
            undefined, recorded?.valueEditOrder, recorded?.formulaReferenceBases, undefined, clone,
        );
}

/**
 * A delta rebuilt to its declared shape, field by field, through an owner.
 *
 * `CellHistoryDelta` is a structural type, so a value that satisfies it can also
 * carry a getter where a data property was expected, inherit a field from a
 * prototype, or hold extra properties nobody declared. Any of those makes the
 * graph a holder measured and the graph it retained two different things — an
 * unmeasured 300MiB string riding along on a delta, or a `worksheet` that answers
 * differently after the bounds were computed.
 *
 * So it is rebuilt rather than inspected. Each field is read exactly once and
 * copied into a frozen object of the declared shape; nothing undeclared survives.
 * What the copy does with the CONTENT is the owner's business — a snapshot shares
 * the caller's strings, an action materializes and charges them — which is why
 * this is one function and not two that could drift apart.
 */
function copy_cell_history_delta(
    delta: CellHistoryDelta,
    owner: HistoryActionOwner,
): CellHistoryDelta {
    // A memo per delta, so an object the input SHARED between a transition and an
    // overlay is shared by the output too. That aliasing is load-bearing: it is
    // how one string exists once in memory, and how the byte estimate charges it
    // once instead of refusing gestures that fit the bounds.
    const values = new Map<HistoryValue, HistoryValue>();
    const value_of = (value: HistoryValue): HistoryValue => {
        const seen = values.get(value);
        if (seen !== undefined) return seen;
        const copied = copy_value(value, owner);
        values.set(value, copied);
        return copied;
    };
    const links = new Map<CellHyperlink, CellHyperlink>();
    const link_of = (link: CellHyperlink | null): CellHyperlink | null => {
        if (link === null) return null;
        const seen = links.get(link);
        if (seen !== undefined) return seen;
        const copied = copy_hyperlink(link, owner);
        links.set(link, copied);
        return copied;
    };

    const base: CellHistoryDeltaBase = {
        worksheet: owner.own_worksheet_target(delta.worksheet),
        sourceRow: delta.sourceRow,
        sourceColumn: delta.sourceColumn,
        beforeOverlay: copy_overlay(delta.beforeOverlay, value_of, link_of),
        afterOverlay: copy_overlay(delta.afterOverlay, value_of, link_of),
    };
    const value = delta.value;
    const hyperlink = delta.hyperlink;
    const out: CellHistoryDelta = value !== undefined && hyperlink !== undefined
        ? {
            ...base,
            value: copy_transition(value, value_of),
            hyperlink: copy_transition(hyperlink, link_of),
        }
        : value !== undefined
            ? { ...base, value: copy_transition(value, value_of) }
            : { ...base, hyperlink: copy_transition(hyperlink!, link_of) };
    return freeze_deep_declared(out);
}

/**
 * A freshly built delta, isolated from later mutation of what built it.
 *
 * Not history's ownership: the strings are the caller's, shared by value. See
 * `snapshot_owner`.
 */
function snapshot_cell_history_delta(delta: CellHistoryDelta): CellHistoryDelta {
    return copy_cell_history_delta(delta, snapshot_owner());
}

/**
 * The delta history will retain, rebuilt through the owner of the action holding
 * it.
 *
 * Always rebuilt, even from a builder's snapshot: a snapshot's strings are the
 * caller's, so retaining one would retain whatever those strings hold alive,
 * uncharged. This is the only way a cell delta enters history.
 */
export function own_cell_history_delta(
    delta: CellHistoryDelta,
    owner: HistoryActionOwner,
): CellHistoryDelta {
    return copy_cell_history_delta(delta, owner);
}

/**
 * Who owns what one ACTION retains.
 *
 * History has exactly one ownership boundary — recording an action — and this is
 * the interface across it. Three jobs no single delta can do for itself, because
 * all three are properties of the gesture rather than of one cell:
 *
 *   - `own_string` returns the string to retain, materialized and SHARED across
 *     every delta of the action asking for an equal one. Materialized because V8
 *     answers `slice` with a view retaining its whole parent, so an unmaterialized
 *     string costs its parent's allocation while being charged its own length.
 *     Shared because a million-cell paste names one worksheet, and materializing
 *     that name per delta would allocate a million copies of it.
 *   - `own_worksheet_target` returns one frozen target per exact target tuple in
 *     the action, so the estimator — which charges the retained target object —
 *     charges a gesture's worksheet identity once.
 *   - `charge_run` accounts for a run's shape as it is built. A cell carrying
 *     millions of one-character runs is mostly shape, so metering only their text
 *     let the whole run graph be allocated before anything checked.
 *
 * Any of them may throw to abandon the walk. The estimator still has the last word
 * on what an action costs; this is a tripwire.
 */
export interface HistoryActionOwner {
    own_string(text: string): string;
    own_worksheet_target(target: WorksheetTarget): WorksheetTarget;
    charge_run(): void;
}

/**
 * The owner a delta gets while a gesture is still being assembled.
 *
 * A delta is built one cell at a time, long before there is an action to own it,
 * and it must still be isolated from later mutation of the caller's overlays,
 * hyperlinks and targets — `readonly` is a compile-time claim only. So the builder
 * SNAPSHOTS: it rebuilds the declared shape and freezes it, sharing the caller's
 * string VALUES rather than materializing them.
 *
 * Sharing a value is safe because strings are immutable; what it does not do is
 * materialize, so a snapshot may still hold a parent string alive. That retention ends
 * with the caller's gesture-building graph, because history never retains a
 * snapshot: recording rebuilds every delta through the action's owner, where the
 * strings are materialized and charged. Materializing here as well would copy every
 * string twice.
 */
function snapshot_owner(): HistoryActionOwner {
    return {
        own_string: (text) => text,
        own_worksheet_target: (target) => {
            const { sheetIndex, sheetName, worksheetId } = target;
            return Object.freeze({
                sheetIndex,
                ...(sheetName === undefined ? {} : { sheetName }),
                ...(worksheetId === undefined ? {} : { worksheetId }),
            });
        },
        charge_run: () => {},
    };
}



function copy_value(value: HistoryValue, owner: HistoryActionOwner): HistoryValue {
    const runs = value.runs;
    return {
        text: owner.own_string(value.text),
        ...(value.formula ? { formula: value.formula } : {}),
        ...(value.kind === undefined ? {} : { kind: value.kind }),
        // Never mutated once built (its stored cells are the receipt's frozen ones), so shared.
        ...(value.restore === undefined ? {} : { restore: value.restore }),
        ...(value.stored === undefined ? {} : { stored: value.stored }),
        ...(runs === undefined
            ? {}
            : { runs: { runs: copy_runs(runs.runs, owner) } }),
    };
}

/**
 * Copies runs into a plain array.
 *
 * A `readonly RichTextRun[]` can be an Array subclass, and `map` honours its
 * `Symbol.species` — so mapping would hand back another subclass, carrying
 * whatever undeclared state it holds into what history retains and the estimator
 * never charges. A `for` loop into a literal cannot be redirected that way.
 */
function copy_runs(
    runs: readonly RichTextRun[],
    owner: HistoryActionOwner,
): readonly RichTextRun[] {
    const out: RichTextRun[] = [];
    for (const run of runs) {
        // Charged before it is built: a cell of one-character runs is mostly shape,
        // so a budget told only about text would allocate the whole run graph.
        owner.charge_run();
        out.push(copy_run(run, owner));
    }
    return out;
}

function copy_run(run: RichTextRun, owner: HistoryActionOwner): RichTextRun {
    const style = run.style;
    return {
        text: owner.own_string(run.text),
        ...(style === undefined ? {} : { style: copy_style(style) }),
    };
}

function copy_style(style: CellTextStyle): CellTextStyle {
    const { bold, italic, underline, strikethrough } = style;
    return {
        ...(bold === undefined ? {} : { bold }),
        ...(italic === undefined ? {} : { italic }),
        ...(underline === undefined ? {} : { underline }),
        ...(strikethrough === undefined ? {} : { strikethrough }),
    };
}

function copy_hyperlink(link: CellHyperlink, owner: HistoryActionOwner): CellHyperlink {
    const tooltip = link.tooltip;
    const rest = tooltip === undefined ? {} : { tooltip: owner.own_string(tooltip) };
    return link.kind === 'external'
        ? { kind: 'external', target: owner.own_string(link.target), ...rest }
        : { kind: 'internal', location: owner.own_string(link.location), ...rest };
}

interface CopiedTransition<T> {
    readonly mode: CellHistoryTransitionMode;
    readonly expected: HistoryDimensionSide<T>;
    readonly desired: HistoryDimensionSide<T>;
}

function copy_transition<T>(
    transition: CopiedTransition<T>,
    content: (value: T) => T,
): CopiedTransition<T> {
    // Each side is read once. An accessor read twice could answer with two
    // different objects, and the copy would then pair one side's
    // content with the other's overlay membership — a state the caller never
    // supplied, which replay would go on to compare against or restore.
    const expected = transition.expected;
    const desired = transition.desired;
    return {
        mode: transition.mode,
        expected: { content: content(expected.content), overlay: expected.overlay },
        desired: { content: content(desired.content), overlay: desired.overlay },
    };
}

const copy_row_identity = (identity: RowIdentity | undefined): RowIdentity | undefined =>
    identity === undefined
        ? undefined
        : identity.kind === 'source'
            ? { kind: 'source', sourceRow: identity.sourceRow }
            : { kind: 'pending', pendingRowId: identity.pendingRowId };

function copy_overlay(
    overlay: CellOverlayState,
    value_of: (value: HistoryValue) => HistoryValue,
    link_of: (link: CellHyperlink | null) => CellHyperlink | null,
): CellOverlayState {
    if (overlay.kind === 'absent') return ABSENT;
    const value = overlay.value;
    const hyperlink = overlay.hyperlink;
    const copied_value_dimension: OverlayValueDimension = value.kind === 'present'
        ? {
            kind: 'present',
            value: value_of(value.value),
            base: value_of(value.base),
            basePending: value.basePending,
            ...(value.writeValue === true ? { writeValue: true as const } : {}),
            ...(value.retainValue === true ? { retainValue: true as const } : {}),
            ...(value.formattingKnown === true ? { formattingKnown: true as const } : {}),
            ...(value.movedFrom === undefined ? {} : {
                movedFrom: {
                    row: value.movedFrom.row,
                    col: value.movedFrom.col,
                    order: value.movedFrom.order,
                    ...(value.movedFrom.rowIdentity === undefined ? {} : {
                        rowIdentity: copy_row_identity(value.movedFrom.rowIdentity),
                    }),
                    ...(value.movedFrom.previous === undefined ? {} : {
                        previous: value.movedFrom.previous.map((move) => ({
                            ...move,
                            ...(move.sourceRowIdentity === undefined ? {} : {
                                sourceRowIdentity: copy_row_identity(move.sourceRowIdentity),
                            }),
                            ...(move.destinationRowIdentity === undefined ? {} : {
                                destinationRowIdentity: copy_row_identity(
                                    move.destinationRowIdentity,
                                ),
                            }),
                        })),
                    }),
                    ...(value.movedFrom.content === undefined ? {} : {
                        content: value.movedFrom.content === null ? null : { ...value.movedFrom.content },
                    }),
                    ...(value.movedFrom.format === undefined ? {} : {
                        format: structuredClone(value.movedFrom.format),
                    }),
                },
            }),
            ...(value.valueEditOrder === undefined ? {} : { valueEditOrder: value.valueEditOrder }),
            ...(value.formulaReferenceBases === undefined ? {} : {
                formulaReferenceBases: value.formulaReferenceBases.map((basis) => ({ ...basis })),
            }),
            ...(value.formulaAnchors === undefined ? {} : {
                formulaAnchors: structuredClone(value.formulaAnchors),
            }),
            ...(value.clonedFrom === undefined ? {} : { clonedFrom: structuredClone(value.clonedFrom) }),
        }
        : { kind: 'untouched', anchor: value_of(value.anchor) };
    const copied_link_dimension: OverlayHyperlinkDimension = hyperlink.kind === 'present'
        ? {
            kind: 'present',
            value: link_of(hyperlink.value),
            base: link_of(hyperlink.base),
        }
        : { kind: 'untouched' };
    // The three-arm union enumerates the combinations a real entry can have, and
    // the cast is what lets this build one generically. It is safe because a
    // dimension's kind is carried over unchanged: a present/untouched pair here
    // was a present/untouched pair there.
    return {
        kind: 'present',
        value: copied_value_dimension,
        hyperlink: copied_link_dimension,
    } as PresentCellOverlayState;
}

/** Freezes a graph this module built, so no foreign accessor can be reached. */
function freeze_deep_declared<T>(value: T): T {
    if (value === null || typeof value !== 'object') return value;
    for (const key of Object.keys(value)) {
        freeze_deep_declared((value as Record<string, unknown>)[key]);
    }
    return Object.freeze(value);
}

/** Whether two deltas address the same cell of the same worksheet. */
export function delta_addresses_same_cell(
    left: CellHistoryDelta,
    right: CellHistoryDelta,
): boolean {
    return left.sourceRow === right.sourceRow
        && left.sourceColumn === right.sourceColumn
        && worksheet_target_matches(left.worksheet, right.worksheet);
}
