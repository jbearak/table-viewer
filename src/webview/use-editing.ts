import { useState, useCallback, useEffect, useRef, useMemo, useSyncExternalStore } from 'react';
import { read_overlay_editor_value } from './live-editor';
import {
    create_edit_session_store,
    type DirtyEntry,
    type EditSessionStore,
    type GetCellRaw,
    type StoreWrite,
} from './edit-session-store';
import {
    base_runs_match,
    can_adopt_literal_base,
    copied_number_intent,
    copy_dirty_entry,
    dirty_entry_base_formatting_unknown,
    dirty_entry_observed_base,
    dirty_entry_value_changed,
    dirty_entry_with_known_file_kind,
    dirty_entry_with_observed_file_base,
    dirty_keys_with_move_closure,
    dirty_entry_value_dimension_present,
    latest_dirty_move_source_orders,
    make_dirty_entry,
    make_observed_file_base,
    type CsvDirtyEntry,
    type MovedCellFormat,
    type CsvObservedFileBase,
    type KnownFileKind,
    type StoredCellKind,
    type WorksheetTarget,
} from '../types';
import {
    build_cell_history_change,
    type PersistedCellHistoryState,
} from './history-capture-model';
import {
    absent_overlay,
    history_value,
    overlay_state_from_dirty_entry,
    type CellOverlayState,
    type ValueDimensionIntent,
} from './history-cell-state-model';
import type { HistoryChange } from './history-stack-model';
import type { HistoryStore } from './history-store';
import type { AnchorFormulaResult, FormulaAnchors } from '../formula-anchors';
import { unanchored_formula_text } from '../formula-anchor-layout';
import { copy_entry_budget, type PendingFormulaReferenceBasis } from '../pending-changes';
import { hyperlinks_equal, type CellHyperlink } from '../cell-content';
import {
    cell_edit_base,
    cell_edits_equal,
    committed_value_runs,
    literal_equals_intent,
    edit_display_text,
    parse_cell_edit,
    parse_committed_edit,
    type EditableSourceCell,
    type EditSyntax,
    type EqualsIntent,
    type ParsedCellEdit,
} from '../cell-edit-model';
import { needs_copied_number, xlsx_edit_writes_formula, xlsx_number_read_back } from '../xlsx-cell-value';
import type { RowIdentity } from '../pending-changes';
import {
    commit_staged_transaction,
    type StagedMutation,
} from './staged-mutation';

// Re-exported so consumers keep importing the edit vocabulary from the hook they
// already use; the definitions moved to the store because it, not the hook, owns
// the map now.
export type { DirtyEntry, GetCellRaw } from './edit-session-store';
export { clear_saved_dirty_entries } from './edit-session-store';

/**
 * The cell this hook currently has an editor open on, in **source** space — the
 * same space as the store's keys, so `${source_row}:${source_col}` is a durable
 * edit key and needs no conversion.
 *
 * There is deliberately no display coordinate here. Every consumer of this
 * struct either builds a store key from it or reads the cell through
 * {@link GetCellRaw}, and both of those are source-keyed; the only thing that
 * ever wants a display position is the visible cursor, which Glide owns (see
 * grid-shell's `onCellEdited` / `provideEditor` path). A second field for the
 * display row would be an unread copy that still had to be kept in step with a
 * sort, which is precisely the aliasing this PR removes.
 */
export interface EditingCell {
    source_row: number;
    source_col: number;
    value: string;
    equalsIntent?: EqualsIntent;
}

/**
 * CSV edit-mode state machine, decoupled from any concrete grid. Cells are read
 * through {@link GetCellRaw} (the paged cache) rather than a materialized array.
 * `reload_token` is an opaque counter the consumer bumps whenever the underlying
 * data reloads (external file change or our own save-triggered reload); a change
 * closes the open editor while preserving pending edits, and file-change tracking
 * then flags any entry whose base drifted.
 *
 * The dirty map lives in `store`, whose lifetime is the edit session rather than
 * this hook's mount, and `session_id` stamps every write so a hook left over
 * from a previous session cannot land an edit in the current one. A consumer
 * that has nowhere to hoist the store to (the hook's own tests, and GridShell
 * before App wires one down) gets a hook-owned one instead.
 */
/** Markdown-mode wiring, absent for plain (CSV) consumers. */
export interface UseEditingOptions {
    /** How this sheet's cells are edited. Defaults to 'plain'. */
    readonly syntax?: EditSyntax;
    readonly xlsx_digest?: string;
    /**
     * The full loaded cell by source coordinates, for markdown mode only:
     * edit text and file-side bases derive from the cell's effective rich
     * content, which the plain-text reader cannot carry. Same residency
     * contract as {@link GetCellRaw} (`null` = resident-but-blank,
     * `undefined` = not resident).
     */
    readonly get_cell?: (source_row: number, col: number) => EditableSourceCell | null | undefined;
    /**
     * Whether a gesture may start at all.
     *
     * Exists for the replay reservation: while an undo is in flight the document
     * is mid-transaction, and a keystroke landing in that window would be planned
     * against a state the replay is about to move — then either lost to the
     * replay's own writes or, worse, silently overwritten by them.
     *
     * Refusing the gesture is deliberately NOT the same as releasing the
     * session: the user stays exactly where they are, and the keystroke is
     * dropped like one arriving with no session at all. A replay that ended the
     * session to protect itself would lose the user's other unsaved work.
     */
    readonly gestures_admitted?: () => boolean;
    /**
     * Where edits are recorded, absent for a consumer with no workbook around it
     * — the hook's own tests, and GridShell before App wires one down. Those
     * edit exactly as before, unrecorded.
     *
     * One object rather than two optional fields because capture needs both
     * halves and neither is any use alone: the pairing is the type's to enforce,
     * not a runtime check's.
     */
    readonly capture?: HistoryCaptureOptions;
    /** Retarget formula source for the editor without changing disk-relative conflict bases. */
    readonly formula_edit_text?: (
        sourceRow: number,
        sourceColumn: number,
        text: string,
        afterOrder?: number,
    ) => string;
    readonly formula_reference_bases?: (
        value: string,
    ) => readonly PendingFormulaReferenceBasis[];
    /**
     * Anchor a committed `.xlsx` formula against the workbook's current
     * layouts (`anchor_formula`). Anchors replace `formula_reference_bases`;
     * a refusal refuses the whole gesture through `on_formula_refused`.
     */
    readonly anchor_formula?: (value: string) => AnchorFormulaResult;
    /** Told why a gesture was refused because a formula could not be anchored. */
    readonly on_formula_refused?: (reason: string) => void;
    /**
     * A persisted formula as the editor shows it: rendered for the current
     * layouts. Retyping that text is a revert; retyping the stored text,
     * which now names other cells, is an edit.
     */
    readonly rendered_persisted_formula?: (text: string) => string;
    /** One workbook-wide order for a formula edit gesture. */
    readonly next_value_edit_order?: () => number;
}

/** What capturing an edit into the workbook's history needs. */
export interface HistoryCaptureOptions {
    /**
     * Which sheet these edits belong to. Recorded on every history change, so
     * an undo can find its way back to the sheet the edit was made on — the
     * history is workbook-wide and its entries have to say where they landed.
     */
    readonly worksheet: WorksheetTarget;
    /** The workbook's history. */
    readonly history: HistoryStore;
}

/** One cell's new text, in source space. */
export interface CellValueEdit {
    readonly source_row: number;
    readonly source_col: number;
    readonly value: string;
    /**
     * `value` is literal text, not editor markup (the app's own copy of a
     * plain cell); `'string'` when that cell held a string, which Save then
     * keeps a string (`valueKind`) on a copy or cut.
     */
    readonly literal?: true | 'string';
    readonly copied?: import('./copied-cell-versions').CopiedCellVersion;
    readonly copiedAsValue?: true;
    /** A number can replace a text cell showing the same digits. Only long numbers need this in the draft. */
    readonly copiedNumber?: true;
    /** Editor text shown when this commit began. Distinguishes an unchanged
     * close from deliberately choosing a pre-move formula again. */
    readonly openedValue?: string;
    readonly equalsIntent?: EqualsIntent;
    readonly editOrder?: number;
    /** During a cut, replace the destination's pending link edit with the
     * source's. An empty object drops the edit, null moves an explicit clear. */
    readonly cutLink?: { readonly link?: CellHyperlink | null };
    readonly movedFrom?: {
        readonly source_row: number;
        readonly source_col: number;
        readonly row_identity?: RowIdentity;
        /** Set by the commit from the pre-gesture store: see `PendingCellMoveProvenance.content`. */
        readonly content?: { readonly row: number; readonly col: number } | null;
        /** The origin's presentation, when the cut moves its formatting: see `CsvDirtyEntry.movedFrom.format`. */
        readonly format?: MovedCellFormat;
    };
    /** Explicit persisted side for a canonical cell outside display-row space. */
    readonly persistedCell?: EditableSourceCell | null;
    /**
     * The value itself, when `value` is only its clipboard spelling: a cut
     * moving a stored value takes the source's value as the grid holds it,
     * runs included, rather than re-reading its plain text as Markdown.
     */
    readonly parsed?: ParsedCellEdit;
}

export type EditGestureResult = 'committed' | 'noop' | 'refused';

/**
 * A cell's persisted side, read once and answering for both consumers of it —
 * see {@link use_editing}'s `read_persisted_cell`.
 */
interface PersistedCellRead {
    readonly kind?: StoredCellKind;
    readonly base: ParsedCellEdit;
    /**
     * `base`'s runs only restate the cell's own font: the cell holds no rich
     * text. Plain typed text then keeps that font, as Excel's typing does,
     * rather than reading as the font's markup removed.
     */
    readonly cell_font_base?: true;
    /** `undefined` when the cell's page is not resident. */
    readonly history: PersistedCellHistoryState | undefined;
}

/**
 * The kind the source exposed when the gesture began. Never guess from
 * text (a product code can look numeric) or a synthetic hyperlink label.
 */
function loaded_kind(cell: EditableSourceCell | null | undefined): StoredCellKind | undefined {
    if (cell == null || cell.formula !== undefined || cell.hyperlink !== undefined || cell.raw === '') return undefined;
    switch (cell.rawType) {
        case 'number': return 'n';
        case 'boolean': return 'b';
        case 'error': return 'e';
        case 'string': return 't';
        case 'date': return 'xlsxIsoDate' in cell && cell.xlsxIsoDate ? 'i' : 'n';
    }
    return undefined;
}

/** One cell's new whole-cell hyperlink, or `null` to clear it. */
export interface CellHyperlinkEdit {
    readonly source_row: number;
    readonly source_col: number;
    readonly value: CellHyperlink | null;
    /** Revert relative to the link left by cuts, keeping the on-disk conflict base. */
    readonly movedLink?: import('./cut-links').CutLink;
}

/**
 * A planned write: the entry to store, plus the overlay it MEANS.
 *
 * The overlay travels alongside because the entry alone cannot express it —
 * `{value: 'A', base: 'A', link}` is written by two different intents that undo
 * differently (see `ValueDimensionIntent`). The planner knows which one it just
 * made, so it says, rather than leaving capture to guess with `'infer'`.
 */
interface PlannedOverlayWrite {
    readonly entry: DirtyEntry | undefined;
    readonly overlay: CellOverlayState;
}

/**
 * A planned write from the entry it stores, tagged with the intent that made it.
 *
 * The overlay is derived by the one function that reads an entry as an overlay,
 * rather than re-assembled by hand at each return: what a planner uniquely knows
 * is the *intent* behind the ambiguous `{value: A, base: A, link}` shape, and the
 * intent is exactly what it passes.
 */
function planned(entry: DirtyEntry, intent: ValueDimensionIntent): PlannedOverlayWrite {
    return { entry, overlay: overlay_state_from_dirty_entry(entry, intent) };
}

/**
 * A planned write whose entry takes the stored kind its cell's file side was
 * last known to have (`dirty_entry_with_known_file_kind`). The overlay is
 * re-read from the entry under the same intent, so a kind that became the
 * base is what history records too.
 */
function with_known_file_kind(
    write: PlannedOverlayWrite,
    known: KnownFileKind | CsvObservedFileBase | undefined,
): PlannedOverlayWrite {
    if (write.entry === undefined || write.entry.base_pending === true) return write;
    const entry = dirty_entry_with_known_file_kind(write.entry, known);
    if (entry === write.entry) return write;
    const overlay = write.overlay;
    return planned(
        entry,
        overlay.kind === 'present' && overlay.value.kind === 'untouched' ? 'link-only' : 'in-overlay',
    );
}

/** Attach the current persisted side only when it differs from an entry's
 * original side, adapting the optional link field to the dimensions the entry
 * now carries. Text and hyperlink planners both use this so adding/removing a
 * link cannot leave an invalid observedBase shape.
 *
 * The grid shows text, not how the file stores it. A stored kind a Save
 * reported for that same text (`prior`'s observed side: a number another
 * program re-stored as text, which the user has seen) is still the file's,
 * so it carries over rather than being dropped and raised again. */
function with_current_file_side(
    entry: CsvDirtyEntry,
    current: ParsedCellEdit,
    current_link: CellHyperlink | null,
    prior: CsvDirtyEntry | undefined = entry,
): CsvDirtyEntry {
    return dirty_entry_with_observed_file_base(entry, make_observed_file_base(
        current.text,
        current.rich,
        entry.link !== undefined ? current_link : undefined,
        current.formula,
        observed_side_kind(prior, entry, current.text),
    ));
}

/**
 * The stored kind a newly observed file side showing `text` keeps. The grid
 * shows text, not how the file stores it, so only a kind already known for
 * that same text carries over: one the user acknowledged (`prior`'s observed
 * side), else the base's own when the text is still the base. Without it,
 * Save would raise the kind again (a conflict for nothing), or, once a
 * number another program re-stored as text was acknowledged, let a later
 * change back to a number pass unseen.
 */
function observed_side_kind(
    prior: CsvDirtyEntry | undefined,
    entry: CsvDirtyEntry,
    text: string,
): StoredCellKind | undefined {
    if (prior?.observedBase?.kind !== undefined && prior.observedBase.value === text) {
        return prior.observedBase.kind;
    }
    return text === entry.base ? entry.baseKind : undefined;
}

/**
 * A move whose value was written over: `content` becomes null, which says so
 * (absent means a move recorded before `content` existed).
 */
export function without_move_content<M extends { readonly content?: unknown }>(moved: M): M {
    return moved.content === null ? moved : { ...moved, content: null };
}

/** How a loaded cell presents its value: what a cut of it moves (see `MovedCellFormat`). */
export function moved_cell_format(cell: EditableSourceCell | null): MovedCellFormat {
    return {
        ...(cell?.numberFormat === undefined ? {} : {
            numberFormat: cell.numberFormat.date1904 === true
                ? { code: cell.numberFormat.code, date1904: true as const }
                : { code: cell.numberFormat.code },
        }),
        ...(cell?.bold ? { bold: true as const } : {}),
        ...(cell?.italic ? { italic: true as const } : {}),
        ...(cell?.underline ? { underline: true as const } : {}),
        ...(cell?.strikethrough ? { strikethrough: true as const } : {}),
    };
}

/**
 * The latest order at which a recorded cut took each source cell's formatting
 * away, keyed `row:col`: Excel's Cut leaves its source with the default
 * formatting. Cuts from Pending Rows, and cuts that moved no formatting,
 * take nothing from a source cell.
 */
export function cut_formatting_removals(entries: ReadonlyMap<string, DirtyEntry>): Map<string, number> {
    const removed = new Map<string, number>();
    const add = (row: number, col: number, order: number): void => {
        const key = `${row}:${col}`;
        removed.set(key, Math.max(removed.get(key) ?? -1, order));
    };
    for (const entry of entries.values()) {
        const moved = entry.movedFrom;
        if (moved === undefined) continue;
        if (moved.format !== undefined && moved.rowIdentity?.kind !== 'pending') add(moved.row, moved.col, moved.order);
        for (const step of moved.previous ?? []) {
            if (step.format === true && step.sourceRowIdentity?.kind !== 'pending') {
                add(step.sourceRow, step.sourceCol, step.order);
            }
        }
    }
    return removed;
}

/**
 * What a cut from a source-row cell moves, read from the stores before the
 * gesture lands (so a block cut moves every cell at once): the saved cell
 * whose stored value it is (`content`) and that value as the grid holds it.
 * The source itself while its value is the file's; whatever an earlier cut
 * put there while still untouched; nothing once anything else wrote it.
 * A stored string that reads like a formula stays text: explicit plain runs
 * say so to every later step. In `.xlsx`, the source's formatting moves too
 * (`format`): whichever came last of the formatting an earlier cut brought
 * there and the default an earlier cut of it left, else the loaded cell's own.
 * `removals` is {@link cut_formatting_removals} of `entries`, which a caller
 * moving many cells reads once.
 */
export function cut_move_origin(
    entries: ReadonlyMap<string, DirtyEntry>,
    moved: { readonly source_row: number; readonly source_col: number; readonly row_identity?: RowIdentity },
    get_cell: ((row: number, col: number) => EditableSourceCell | null | undefined) | undefined,
    syntax: EditSyntax,
    removals: ReadonlyMap<string, number> = cut_formatting_removals(entries),
): {
    content: { row: number; col: number } | null;
    parsed?: ParsedCellEdit;
    format?: MovedCellFormat;
    copied?: CellValueEdit['copied'];
    copiedNumber?: true;
} | undefined {
    if (moved.row_identity !== undefined && moved.row_identity.kind !== 'source') return undefined;
    const source = entries.get(`${moved.source_row}:${moved.source_col}`);
    const loaded = syntax === 'markdown' ? get_cell?.(moved.source_row, moved.source_col) : undefined;
    const brought = source?.movedFrom?.format === undefined ? -1 : source.movedFrom.order;
    const removed = removals.get(`${moved.source_row}:${moved.source_col}`) ?? -1;
    const format = brought > removed
        ? source!.movedFrom!.format
        : removed >= 0
            ? {}
            : loaded === undefined ? undefined : moved_cell_format(loaded);
    const with_format = <T extends object>(origin: T): T & { format?: MovedCellFormat } =>
        format === undefined ? origin : { ...origin, format };
    if (source !== undefined && dirty_entry_value_dimension_present(source)) {
        // A pending value moves as the grid holds it, runs included; it is a
        // stored value only while an earlier cut's record says so.
        const content = source.movedFrom?.content ?? null;
        const image = source.storedValue?.cell;
        if (image && 'version' in image && !image.fixed && image.kind !== 'f') {
            const parsed = { text: source.value, ...(source.valueRuns === undefined ? {} : { rich: source.valueRuns }) };
            return {
                parsed, content: null, format: image.format ?? {},
                copied: { parsed, image, ...(image.kind === 't' ? { literal: 'string' as const } : {}) },
            };
        }
        // A blank pending value moves nothing but its formatting.
        if (content === null && source.value === '' && source.valueRuns === undefined) {
            return format === undefined ? undefined : { content: null, format };
        }
        // A formula moves as the text the clipboard holds, as any cut does.
        if (xlsx_edit_writes_formula(source.value, source.valueRuns?.runs)) {
            return content === null
                ? format === undefined ? undefined : { content: null, format }
                : with_format({ content });
        }
        return with_format({
            content,
            ...(copied_number_intent(source) ? { copiedNumber: true as const } : {}),
            parsed: { text: source.value, ...(source.valueRuns === undefined ? {} : { rich: source.valueRuns }) },
        });
    }
    const content = { row: moved.source_row, col: moved.source_col };
    const cell = loaded;
    // Only text moves as the grid holds it. A number, date or boolean keeps
    // the clipboard's reading, and the destination's font, as before.
    // The row loader gives every value as text, with its stored kind beside it.
    const kind = cell?.rawType;
    if (cell == null || cell.formula !== undefined
        || (kind !== undefined ? kind !== 'string' : typeof cell.raw !== 'string')) return with_format({ content });
    return with_format({ content, parsed: cell_edit_base(cell) });
}

/**
 * What a text commit should leave in the store — decided, not applied.
 *
 * Pure so a batch can plan every cell of a paste before any of them mutates:
 * a gesture is one transaction, and a half-applied paste is not a state the
 * user ever asked for. The revert rule lives here rather than in the store
 * because only this layer can read the cell's persisted content.
 */
function plan_value_write(
    before_entry: DirtyEntry | undefined,
    parsed: ParsedCellEdit,
    persisted: ParsedCellEdit,
    persisted_link: CellHyperlink | null,
    persisted_formatting_known: boolean,
    edit: CellValueEdit,
    formula_reference_bases?: readonly PendingFormulaReferenceBasis[],
    formula_anchors?: FormulaAnchors,
    persisted_view: ParsedCellEdit = persisted,
    /** `persisted`'s runs only restate the cell's font (see `PersistedCellRead`). */
    cell_font_base = false,
): PlannedOverlayWrite {
    // Plain text typed over a cell styled only by its font keeps that font:
    // it carries no runs, and its own text typed plain is a revert.
    const keeps_cell_font = cell_font_base && parsed.rich === undefined && !xlsx_edit_writes_formula(parsed.text, undefined);
    // A pending link change is its own dimension: a text revert must not
    // discard it, and a text commit must carry it forward.
    const link_dimension = edit.cutLink !== undefined
        ? edit.cutLink.link === undefined ? undefined : { link: edit.cutLink.link, baseLink: persisted_link }
        : before_entry?.link !== undefined
        ? { link: before_entry.link, baseLink: before_entry.baseLink ?? null }
        : undefined;
    let moved_from = edit.movedFrom === undefined
        ? before_entry?.movedFrom
        : edit.editOrder === undefined
            ? before_entry?.movedFrom === undefined ? undefined : without_move_content(before_entry.movedFrom)
            : {
            row: edit.movedFrom.source_row,
            col: edit.movedFrom.source_col,
            order: edit.editOrder,
            ...(edit.movedFrom.row_identity === undefined ? {} : {
                rowIdentity: edit.movedFrom.row_identity,
            }),
            ...(edit.movedFrom.content === undefined ? {} : { content: edit.movedFrom.content }),
            ...(edit.movedFrom.format === undefined ? {} : { format: edit.movedFrom.format }),
            ...(before_entry?.movedFrom === undefined ? {} : {
                previous: [
                    ...(before_entry.movedFrom.previous ?? []),
                    {
                        sourceRow: before_entry.movedFrom.row,
                        sourceCol: before_entry.movedFrom.col,
                        destinationRow: edit.source_row,
                        destinationCol: edit.source_col,
                        order: before_entry.movedFrom.order,
                        ...(before_entry.movedFrom.rowIdentity === undefined ? {} : {
                            sourceRowIdentity: before_entry.movedFrom.rowIdentity,
                        }),
                        destinationRowIdentity: {
                            kind: 'source' as const,
                            sourceRow: edit.source_row,
                        },
                        // Whether that cut moved its source's formatting: a
                        // draft cut from before it could does not.
                        ...(before_entry.movedFrom.format === undefined ? {} : { format: true as const }),
                    },
                ],
            }),
        };
    const same_as_pending_value = before_entry !== undefined && cell_edits_equal(parsed, {
        text: before_entry.value,
        rich: before_entry.valueRuns,
    });
    // Any other write after a cut means the cell no longer holds the cut's
    // stored value, even one whose text matches: the grid's text can't show
    // everything the stored value holds (a phonetic reading, superscript).
    // An editor closed unchanged never gets here.
    if (edit.movedFrom === undefined && moved_from !== undefined) moved_from = without_move_content(moved_from);
    // A new ordinary edit replaces formula-order metadata. Keep the old order
    // only when the commit leaves the pending value itself unchanged; otherwise
    // a formula followed by a plain-text revert can survive as a phantom edit
    // solely because its old order is still present.
    const value_edit_order = edit.editOrder
        ?? (
            same_as_pending_value || before_entry?.movedFrom !== undefined
                ? before_entry?.valueEditOrder
                : undefined
        );

    // A number and its digits stored as text can replace each other. Other
    // plain strings need no extra type field in a cross-sheet draft.
    const copied_digits = edit.literal === 'string' && !edit.movedFrom && !edit.copied?.image
        && (xlsx_number_read_back(parsed.text) !== undefined || needs_copied_number(parsed.text));
    // Retyping a bold cell's own markup is a revert. A formula compares
    // as the editor showed it, rendered for the current layouts.
    if (!edit.copied && !edit.copiedAsValue && !edit.copiedNumber && !copied_digits
        && (cell_edits_equal(parsed, persisted_view) || (keeps_cell_font && parsed.text === persisted_view.text))) {
        if (link_dimension === undefined && moved_from === undefined && value_edit_order === undefined) {
            return { entry: undefined, overlay: absent_overlay() };
        }
        // Text reverted, link still pending: the entry survives as link-only,
        // its value dimension back at the base — and `link-only` is exactly
        // what the overlay has to say, since the entry it writes is the
        // ambiguous `{value: A, base: A, link}` shape.
        // A cut keeps its own value's kind: a stored `=1+1` string arriving on
        // a cell showing the same text is still text.
        const kept = edit.movedFrom !== undefined && moved_from?.content !== undefined ? parsed : persisted;
        return planned(with_current_file_side(
            make_dirty_entry(
                kept.text, persisted.text, kept.rich, persisted.rich,
                link_dimension?.link, link_dimension?.baseLink,
                {
                    baseFormula: persisted.formula,
                    // Back at the base the entry already had: how the file
                    // stored it is still known.
                    baseKind: before_entry?.base === persisted.text ? before_entry.baseKind : undefined,
                    // A cut string onto a cell showing the same text is still
                    // the string it was.
                    valueKind: edit.literal === 'string' && edit.movedFrom !== undefined
                        && moved_from?.content !== undefined && kept.text !== '' ? 't' : undefined,
                    formattingKnown: persisted_formatting_known
                        && (moved_from !== undefined || value_edit_order !== undefined)
                        ? true
                        : undefined,
                    movedFrom: moved_from,
                    valueEditOrder: value_edit_order,
                },
            ),
            persisted,
            persisted_link,
            before_entry,
        ),
            link_dimension === undefined || moved_from !== undefined || value_edit_order !== undefined
                ? 'in-overlay' : 'link-only',
        );
    }

    // An older sparse entry has no formatting provenance. If the resident
    // cell still has its historical base text, enrich that base before applying
    // the new value. Unchanged resident styling then stays the original side,
    // while markup removed by this commit is still a pending formatting edit.
    const historical_base_formatting_known = before_entry !== undefined
        && (before_entry.baseFormula === true
            || before_entry.baseRuns !== undefined
            || before_entry.formattingKnown === true);
    const can_enrich_legacy_base = before_entry !== undefined
        && (!historical_base_formatting_known || can_adopt_literal_base(before_entry, persisted.rich))
        && persisted.text === before_entry.base
        && persisted_formatting_known;
    const original = before_entry === undefined
        ? persisted
        : {
            text: before_entry.base,
            formula: before_entry.baseFormula ?? (before_entry.baseRuns === undefined
                && before_entry.base === persisted.text ? persisted.formula : undefined),
            rich: can_enrich_legacy_base ? persisted.rich : before_entry.baseRuns,
        };
    const formatting_known = (before_entry !== undefined
        && (historical_base_formatting_known || can_enrich_legacy_base))
        || (before_entry === undefined && persisted_formatting_known)
        ? true
        : undefined;
    // A full version takes precedence. Keep the number on the edit in
    // case only its value fits in the draft.
    const copiedNumber = edit.copied?.image ? undefined : edit.copiedNumber;
    // Explicit plain runs when the user stripped a styled base's markup — see
    // committed_value_runs.
    return planned(with_current_file_side(
        make_dirty_entry(
            parsed.text,
            original.text,
            keeps_cell_font || copiedNumber ? undefined : committed_value_runs(parsed, persisted),
            original.rich,
            link_dimension?.link, link_dimension?.baseLink,
            {
                writeValue: cell_edits_equal(parsed, original) ? true : undefined,
                // A literal numeric-looking string stays text even if Save
                // has to fall back to the projected value.
                valueKind: (copied_digits || edit.copied?.literal === 'string'
                    || (edit.literal === 'string' && (edit.movedFrom !== undefined || edit.copiedAsValue))) && parsed.text !== '' ? 't' : undefined,
                copiedNumber,
                storedValue: edit.copied?.image === undefined ? undefined : { value: parsed.text, cell: edit.copied.image },
                baseFormula: original.formula,
                // The base is the entry's own, so is how the file stored it:
                // without it Save compares text alone, and another program's
                // change of the number 42 to the text "42" is written over.
                baseKind: before_entry?.baseKind,
                formattingKnown: formatting_known,
                movedFrom: moved_from,
                valueEditOrder: value_edit_order,
                formulaReferenceBases: formula_reference_bases,
                formulaAnchors: formula_anchors,
            },
        ),
        persisted,
        persisted_link,
        before_entry,
    ),
        'in-overlay',
    );
}

/**
 * What a hyperlink commit should leave in the store.
 *
 * `persisted_link` is the cell's link on disk. The base recorded is the already
 * pending `baseLink` when there is one, never the pending value, so re-editing
 * one cell's link keeps a single honest file-side base.
 *
 * Whether the value dimension survives is read off `before_overlay`, never off
 * whether the entry's value differs from its base. Membership and semantic
 * inequality are different facts: `resolve_pending_bases` can leave a legacy
 * entry at `{value: A, base: A}` that is genuinely in the map — tinted,
 * persisted and saved — and a value/base comparison would call that cell
 * untouched, record a value dimension leaving the overlay that never entered
 * it, and drop the entry on a later link revert.
 */
function plan_hyperlink_write(
    before_entry: DirtyEntry | undefined,
    before_overlay: CellOverlayState,
    next: CellHyperlink | null,
    base: ParsedCellEdit,
    persisted_link: CellHyperlink | null,
    moved_link: CellHyperlink | null | 'unknown' = persisted_link,
): PlannedOverlayWrite {
    const base_link = before_entry?.link !== undefined
        ? before_entry.baseLink ?? null
        : persisted_link;
    // The value dimension's intent carries over from the entry being extended:
    // a cell whose value was never in the overlay keeps a link-only value
    // dimension as its link changes, so undo does not restore text it never
    // wrote.
    const value_intent: ValueDimensionIntent = before_overlay.kind === 'present'
        && before_overlay.value.kind === 'present'
        ? 'in-overlay'
        : 'link-only';
    const preserve_value_membership = (entry: DirtyEntry): DirtyEntry => (
        value_intent === 'in-overlay' && !dirty_entry_value_changed(entry)
            ? copy_dirty_entry(entry, { retainValue: true })
            : entry
    );

    if (moved_link !== 'unknown' && hyperlinks_equal(next, moved_link)) {
        // The requested link now matches what Save would leave. Drop the dimension, keeping
        // any value edit. Comparing with the ORIGINAL base would be wrong after
        // an external A -> C change: choosing A is then a real pending write
        // against current C, even though it equals the historical review base.
        if (value_intent !== 'in-overlay') {
            return { entry: undefined, overlay: absent_overlay() };
        }
        return planned(
            with_current_file_side(
                preserve_value_membership(copy_dirty_entry(
                    before_entry!,
                    { link: undefined, baseLink: undefined },
                )),
                base,
                persisted_link,
            ),
            'in-overlay',
        );
    }

    if (before_entry !== undefined) {
        return planned(
            with_current_file_side(
                preserve_value_membership(copy_dirty_entry(
                    before_entry,
                    { link: next, baseLink: base_link },
                )),
                base,
                persisted_link,
            ),
            value_intent,
        );
    }

    // Link-only entry: value dimension pinned at the base text.
    return planned(
        make_dirty_entry(
            base.text,
            base.text,
            base.rich,
            base.rich,
            next,
            base_link,
            { baseFormula: base.formula },
        ),
        'link-only',
    );
}

export function use_editing(
    get_cell_raw: GetCellRaw,
    reload_token: number,
    session_id: string | undefined,
    store?: EditSessionStore,
    options?: UseEditingOptions,
) {
    const syntax: EditSyntax = options?.syntax ?? 'plain';
    const xlsx_digest = options?.xlsx_digest;
    const get_cell = options?.get_cell;
    const gestures_admitted = options?.gestures_admitted;
    const own_store_ref = useRef<EditSessionStore | null>(null);
    // Only when no store was handed down, matching GridShell's fallback: building
    // one anyway would allocate a map per mount that nothing ever reads.
    if (store === undefined && own_store_ref.current === null) {
        // No identity: a hook-owned store lives and dies with this hook, so there
        // is no other writer for a session stamp to fence off, and stamping the
        // first render's session would strand this hook's own later writes if the
        // id moved. A hoisted store is where the stamp earns its keep.
        own_store_ref.current = create_edit_session_store();
    }
    const active_store = store ?? own_store_ref.current!;

    // useSyncExternalStore rather than the useReducer bump pattern that
    // use-row-loader.ts uses: that loader is owned by the hook, so nothing can
    // change the source of truth between render and subscribe. Here App can
    // install into the store while GridShell is mid-remount — the session grant
    // does exactly that (set_initial_edits + set_load_epoch in one handler).
    // useSyncExternalStore re-reads after subscribing; a hand-rolled useEffect
    // subscribe + bump would silently drop that install.
    const dirty_cells = useSyncExternalStore(active_store.subscribe, active_store.snapshot);

    // Stays local state on purpose: it names a cell whose editor is open right
    // now, and an editor cannot outlive the mount that opened it. Source-keyed
    // (see EditingCell), so a generation remount clears it for lifetime reasons
    // rather than because the coordinate went stale.
    const [editing_cell, set_editing_cell] = useState<EditingCell | null>(null);

    const is_dirty = dirty_cells.size > 0;

    // The cell's edit base in edit space: its effective rich content when
    // the loaded cell is available in markdown mode, else the plain raw text.
    // The fallback matters even in markdown mode — `get_cell_raw` layers the
    // in-flight save's values over residency, which `get_cell` cannot see, so
    // the raw reader stays the authority on the *text* and the loaded cell
    // only contributes styling.
    /**
     * One read of a cell's persisted side, answering both questions about it.
     *
     * `base` is what an edit is compared against and what an editor opens on; it
     * falls back to `''` for a cell whose page is not resident, because a wrong
     * base there only means the user retypes. `history` is the same content as
     * the side of an undo transition, and is `undefined` for exactly that cell:
     * as a history base the fallback would fabricate the missing side, and undo
     * would write an empty cell over content it never saw.
     *
     * Both come off one pair of loader reads. Asking twice per cell is a
     * thousand extra reads on a thousand-cell paste, and the rich-consistency
     * rule below — the loaded cell contributes styling only while its plain
     * projection still agrees with the raw reader, which sees an in-flight
     * save's values — is a policy that must not be spelled out in two places.
     */
    const read_persisted_cell = useCallback(
        (source_row: number, source_col: number): PersistedCellRead => {
            const raw = get_cell_raw(source_row, source_col);
            const text = raw ?? '';
            if (syntax !== 'markdown') {
                // CSV and TSV cannot carry an editable whole-cell hyperlink, so
                // `null` here is a known persisted state rather than a guess.
                return {
                    base: { text },
                    history: raw === undefined
                        ? undefined
                        : { value: history_value(text), hyperlink: null },
                };
            }
            const cell = get_cell?.(source_row, source_col);
            const base = cell != null && (cell.formula ?? cell.raw ?? '') === text
                ? cell_edit_base(cell)
                : { text };
            // `get_cell === undefined` is a consumer that supplies no rich
            // reader at all, not a page that has not arrived: the raw read is
            // then the whole persisted side, and residency is its answer alone.
            const resident = raw !== undefined && (get_cell === undefined || cell !== undefined);
            return {
                base,
                kind: cell != null && (cell.formula ?? cell.raw ?? '') === text ? loaded_kind(cell) : undefined,
                ...(cell != null && base.rich !== undefined && cell.richText === undefined && cell.formula === undefined
                    ? { cell_font_base: true as const }
                    : {}),
                history: resident
                    ? {
                        value: history_value(base.text, base.rich, base.formula),
                        hyperlink: cell?.hyperlink ?? null,
                    }
                    : undefined,
            };
        },
        [get_cell_raw, get_cell, syntax],
    );

    const edit_base_at = useCallback(
        (source_row: number, source_col: number): ParsedCellEdit =>
            read_persisted_cell(source_row, source_col).base,
        [read_persisted_cell],
    );
    const pending_base_at = useCallback((
        source_row: number,
        source_col: number,
    ): CsvObservedFileBase | undefined => {
        const persisted = read_persisted_cell(source_row, source_col);
        if (persisted.history === undefined) return undefined;
        return make_observed_file_base(
            persisted.history.value.text,
            persisted.history.value.runs,
            undefined,
            persisted.history.value.formula,
        );
    }, [read_persisted_cell]);

    // Every coordinate below is a source coordinate. The store's keys, the
    // GetCellRaw reader and EditingCell all live in source space, so nothing on
    // this path converts — and a caller holding a display row must convert
    // before it arrives (grid-shell does that in `commit_source_row`).
    const start_editing = useCallback(
        (source_row: number, source_col: number) => {
            const key = `${source_row}:${source_col}`;
            const dirty_entry = dirty_cells.get(key);
            const base = dirty_entry === undefined ? edit_base_at(source_row, source_col)
                : { text: dirty_entry.value, rich: dirty_entry.valueRuns };
            const value = edit_display_text(base, syntax);
            const intent = syntax === 'markdown'
                ? literal_equals_intent(undefined, { value: base.text, valueRuns: base.rich })
                : undefined;
            set_editing_cell({
                source_row,
                source_col,
                ...(intent === undefined ? {} : { equalsIntent: intent }),
                value: options?.formula_edit_text?.(
                    source_row, source_col, value,
                    dirty_entry === undefined ? undefined : dirty_entry.valueEditOrder ?? 0,
                ) ?? value,
            });
        },
        [edit_base_at, dirty_cells, options?.formula_edit_text, syntax],
    );

    const capture = options?.capture;

    /**
     * Apply one gesture: plan every cell, then swap the edits and the history
     * recording together.
     *
     * The transaction is the point. Looping over `commit`/`remove` would publish
     * each cell of a paste separately — a re-render, a pendingEdits post and a
     * host-side workspace-state write per cell — and would leave a half-applied
     * gesture visible if anything after the first cell refused. Planning is
     * pure and total: it reads state and produces every write or none.
     *
     * `plan` returns the store entry AND the overlay it means, per cell. The
     * overlay is what capture records; nothing here re-derives one from the
     * entry, because the entry cannot express the difference.
     */
    const run_edit_gesture = useCallback(
        <T extends Pick<CellValueEdit,
            'source_row' | 'source_col' | 'literal' | 'copied' | 'copiedAsValue' | 'copiedNumber'>>(
            edits: readonly T[],
            label: string,
            additional_history_changes: readonly HistoryChange[],
            plan: (
                edit: T,
                before_entry: DirtyEntry | undefined,
                before_overlay: CellOverlayState,
                persisted: PersistedCellRead,
            ) => PlannedOverlayWrite | undefined,
            additional_mutations: readonly StagedMutation[] = [],
            copied_as_values?: (count: number) => void,
        ): EditGestureResult => {
            if (edits.length === 0) return 'noop';
            if (gestures_admitted !== undefined && !gestures_admitted()) return 'refused';
            const writes: StoreWrite[] = [];
            const changes: HistoryChange[] = [];
            // The store as this gesture found it, plus what the gesture has
            // written so far: a paste whose target overlaps a cell it already
            // wrote has to plan against its own earlier write, not against the
            // state the batch began in. Both the entry and the overlay it means,
            // because a planner needs the intent as much as the fields.
            const working = new Map<string, PlannedOverlayWrite>();
            let reserve_copy: ReturnType<typeof copy_entry_budget> | undefined;
            let fallback_count = 0;

            for (const edit of edits) {
                const { source_row, source_col } = edit;
                if (!Number.isInteger(source_row) || source_row < 0) continue;
                if (!Number.isInteger(source_col) || source_col < 0) continue;
                const key = `${source_row}:${source_col}`;
                const materialized = 'persistedCell' in edit
                    ? (edit as unknown as CellValueEdit).persistedCell
                    : undefined;
                let persisted: PersistedCellRead;
                if ('persistedCell' in edit) {
                    const base = materialized === null || materialized === undefined
                        ? { text: '' }
                        : cell_edit_base(materialized, syntax);
                    persisted = {
                        base,
                        kind: syntax === 'markdown' ? loaded_kind(materialized) : undefined,
                        history: {
                            value: history_value(base.text, base.rich, base.formula),
                            hyperlink: materialized?.hyperlink ?? null,
                        },
                    };
                } else {
                    persisted = read_persisted_cell(source_row, source_col);
                }
                // Capture cannot represent a cell with no persisted side, so
                // while capturing that cell does not move either — an applied
                // edit history could not describe would let undo cross an
                // unrecorded change.
                //
                // Deliberately gated on capture rather than unconditional: a
                // non-resident cell is exactly the evicted-overlay case, where
                // committing under the key the editor opened with is the
                // behaviour the projection tests pin. Refusing it outright would
                // drop the user's own open edit.
                if (capture !== undefined && persisted.history === undefined) continue;
                const earlier = working.get(key);
                const before_entry = earlier !== undefined
                    ? earlier.entry
                    : active_store.get(key);
                // The exact overlay an earlier write in this gesture left, when
                // there was one; otherwise what the store holds, read with
                // `'infer'` because its writer's intent is long gone.
                const before_overlay = earlier?.overlay
                    ?? (before_entry === undefined
                        ? absent_overlay()
                        : overlay_state_from_dirty_entry(before_entry));

                let planned = plan(edit, before_entry, before_overlay, persisted);
                if (planned === undefined) continue;
                // A cell with no entry may still have a known stored kind,
                // left by the entry a revert or replay removed, or by the
                // store's entry an earlier write in this gesture removed.
                if (before_entry === undefined && planned.entry !== undefined) {
                    const removed = active_store.get(key);
                    planned = with_known_file_kind(
                        planned,
                        removed === undefined
                            ? active_store.known_file_side(key) ?? (
                                xlsx_digest === undefined && persisted.kind !== undefined && dirty_entry_value_dimension_present(planned.entry)
                                    ? { value: persisted.base.text, kind: persisted.kind }
                                    : undefined
                            )
                            : removed.base_pending === true ? undefined : dirty_entry_observed_base(removed),
                    );
                }

                // Pin the file side here, when the cell first becomes dirty.
                // A later refresh can publish the same intent under a different
                // source generation. Recommitting it must keep the original.
                const digest = before_entry?.baseDigest ?? xlsx_digest;
                if (digest !== undefined && planned.entry && !planned.entry.base_pending
                    && planned.entry.storedValue?.over === undefined) {
                    const entry = { ...planned.entry, baseDigest: digest };
                    planned = {
                        entry,
                        overlay: overlay_state_from_dirty_entry(
                            entry,
                            planned.overlay.kind === 'present' && planned.overlay.value.kind === 'untouched'
                                ? 'link-only' : 'in-overlay',
                        ),
                    };
                }
                let value_only = edit.copiedAsValue || (edit.copied && !edit.copied.image && !edit.copied.typed);
                if (edit.copied?.image && planned.entry?.storedValue) {
                    reserve_copy ??= copy_entry_budget(active_store.snapshot());
                    value_only = !reserve_copy(key, before_entry, planned.entry);
                }
                if (value_only) {
                    fallback_count++;
                    // Whether capture or paste ran out of space, a number's
                    // font must not turn it into rich text. Keep literal strings.
                    const value = planned.entry;
                    const copiedNumber = edit.copiedNumber && value && !value.valueKind && needs_copied_number(value.value)
                        ? true as const : undefined;
                    const numeric = copiedNumber || (value?.valueRuns && value.valueKind !== 't'
                        && xlsx_number_read_back(value.value) !== undefined);
                    if (value && (value.storedValue || numeric)) {
                        const { storedValue: _image, valueRuns, ...rest } = value;
                        const entry = {
                            ...rest,
                            ...(!numeric && valueRuns ? { valueRuns } : {}),
                            ...(copiedNumber ? { copiedNumber } : {}),
                            ...(edit.literal === 'string' && value.value !== '' ? { valueKind: 't' as const } : {}),
                            writeValue: true as const,
                        };
                        planned = { entry, overlay: overlay_state_from_dirty_entry(entry, 'in-overlay') };
                    }
                }
                writes.push({ key, entry: planned.entry });
                working.set(key, planned);

                if (capture === undefined || persisted.history === undefined) continue;
                const change = build_cell_history_change({
                    worksheet: capture.worksheet,
                    sourceRow: source_row,
                    sourceColumn: source_col,
                    before: before_overlay,
                    after: planned.overlay,
                    persisted: persisted.history,
                });
                if (change !== undefined) changes.push(change);
            }

            // Every target was invalid or unavailable. Report a no-op so callers
            // keep any draft open without treating the gesture as a busy refusal.
            if (writes.length === 0) return 'noop';

            const staged_writes = active_store.stage_writes(session_id, writes);
            // The session moved on: this hook's writes belong to a session that
            // is no longer current, so nothing lands and nothing is recorded.
            if (staged_writes === undefined) return 'refused';
            // A plain action, deliberately not owned: recording owns as it walks
            // and abandons the walk the moment the hard bound is passed, so an
            // oversized paste it will refuse anyway must reach it unowned.
            const staged_record = capture?.history.stage_record({
                label,
                changes: [...changes, ...additional_history_changes],
            });

            // Validate both before moving either: committing the edits and then
            // finding the history unrecordable would leave the two out of step.
            const mutations = [
                staged_writes,
                ...additional_mutations,
                ...(staged_record === undefined ? [] : [staged_record]),
            ];
            if (mutations.some((mutation) => !mutation.valid())) return 'refused';
            // A history refusal commits too: its state is the barrier, and by
            // decision an oversized gesture stays applied with history cleared
            // behind it rather than being rejected.
            commit_staged_transaction(mutations);
            if (fallback_count) copied_as_values?.(fallback_count);
            return 'committed';
        },
        [active_store, capture, gestures_admitted, read_persisted_cell, session_id, syntax, xlsx_digest],
    );

    /**
     * The append bases a committed formula stores: of its whole text without
     * anchors, of its unanchored references with them, none when every
     * reference is anchored.
     */
    const formula_reference_bases = options?.formula_reference_bases;
    const formula_reference_bases_for = useCallback((
        parsed: ParsedCellEdit,
        anchors: FormulaAnchors | undefined,
    ): readonly PendingFormulaReferenceBasis[] | undefined => {
        if (!xlsx_edit_writes_formula(parsed.text, parsed.rich?.runs)) return undefined;
        const bases_text = anchors === undefined ? parsed.text : unanchored_formula_text(parsed.text, anchors);
        return bases_text === undefined ? undefined : formula_reference_bases?.(bases_text);
    }, [formula_reference_bases]);
    /** The persisted side as the editor shows it: a formula rendered for the current layouts. */
    const rendered_persisted_formula = options?.rendered_persisted_formula;
    const persisted_formula_view = useCallback((
        base: ParsedCellEdit,
        /** The persisted cell holds a formula: text starting with `=` may be a string. */
        is_formula: boolean,
    ): ParsedCellEdit => {
        if (rendered_persisted_formula === undefined
            || syntax !== 'markdown'
            || !is_formula) return base;
        const text = rendered_persisted_formula(base.text);
        return text === base.text ? base : { text };
    }, [rendered_persisted_formula, syntax]);

    /**
     * Commit new text into cells: one gesture, one history action.
     *
     * Parses each editor's text in the sheet's syntax and reverts a cell whose
     * text means the same thing as its persisted content, otherwise stores the
     * plain projection plus runs when styled.
     */
    const commit_edits_result = useCallback(
        (
            edits: readonly CellValueEdit[],
            label = 'Edit cell',
            additional_history_changes: readonly HistoryChange[] = [],
            additional_mutations: readonly StagedMutation[] = [],
            copied_as_values?: (count: number) => void,
        ): EditGestureResult => {
            const pending_entries = active_store.snapshot();
            let gesture_order = edits.find((edit) => edit.editOrder !== undefined)?.editOrder;
            const next_edit_order = options?.next_value_edit_order;
            const committed = (edit: CellValueEdit) => edit.parsed
                ?? parse_committed_edit(edit.value, syntax, edit.literal, edit.equalsIntent);
            // Both 'literal' and 'retyped' started on literal text. Only the
            // committed side can become a formula after starting over.
            const opened_edit = (edit: CellValueEdit) => edit.openedValue === undefined ? undefined
                : parse_cell_edit(edit.openedValue, syntax, edit.equalsIntent ? 'literal' : undefined);
            // Anchor every formula the gesture writes before any of it lands: a
            // formula that cannot be anchored refuses the whole gesture.
            const anchors_by_edit = new Map<CellValueEdit, FormulaAnchors>();
            const anchor = syntax === 'markdown' ? options?.anchor_formula : undefined;
            if (anchor !== undefined) {
                for (const edit of edits) {
                    const parsed = committed(edit);
                    if (!xlsx_edit_writes_formula(parsed.text, parsed.rich?.runs)) continue;
                    const opened = opened_edit(edit);
                    if (opened && cell_edits_equal(parsed, opened)) continue;
                    const anchored = anchor(parsed.text);
                    if (anchored.kind === 'refused') {
                        options?.on_formula_refused?.(anchored.reason);
                        return 'refused';
                    }
                    if (anchored.anchors !== undefined) anchors_by_edit.set(edit, anchored.anchors);
                }
            }
            const pending_move_source_orders = syntax === 'markdown'
                && next_edit_order !== undefined
                ? latest_dirty_move_source_orders(pending_entries)
                : new Map<string, number>();

            return run_edit_gesture(
                edits,
                label,
                additional_history_changes,
                (edit, before_entry, _before_overlay, persisted) => {
                    const parsed = committed(edit);
                    const formula_anchors = anchors_by_edit.get(edit);
                    const persisted_cell = 'persistedCell' in edit
                        ? edit.persistedCell
                        : get_cell?.(edit.source_row, edit.source_col);
                    const persisted_view = persisted_formula_view(
                        persisted.base,
                        persisted_cell?.formula !== undefined,
                    );
                    const explicitly_opened = opened_edit(edit);
                    // Overlay finishes are reported even when their text never
                    // changed. This remains a no-op when pending moves made the
                    // effective formula shown by the editor differ from disk.
                    if (
                        explicitly_opened !== undefined
                        && cell_edits_equal(parsed, explicitly_opened)
                    ) return undefined;
                    let ordered_edit = edit;
                    if (edit.editOrder === undefined && next_edit_order !== undefined) {
                        const current = before_entry === undefined
                            ? persisted.base
                            : { text: before_entry.value, rich: before_entry.valueRuns };
                        const opened = explicitly_opened ?? current;
                        const source_key = [edit.source_row, edit.source_col].join(':');
                        const pending_move_source_order = pending_move_source_orders.get(source_key);
                        const value_changed = !cell_edits_equal(parsed, opened);
                        const opened_was_retargeted = edit.openedValue !== undefined
                            && !cell_edits_equal(opened, current);
                        const value_survives = !cell_edits_equal(parsed, persisted_view)
                            || pending_move_source_order !== undefined
                            || opened_was_retargeted;
                        // Glide finishes an overlay even when its text never changed.
                        // Such a close is a no-op, not a new formula decision. A
                        // genuinely changed formula still receives the gesture's
                        // shared order so pending moves apply on the correct side of
                        // that edit. A reused move source also needs a later order:
                        // its final nonblank value was written after the cut cleared
                        // it, not evidence that the cut was malformed.
                        if (
                            syntax === 'markdown'
                            && value_changed
                            && value_survives
                            && (
                                xlsx_edit_writes_formula(parsed.text, parsed.rich?.runs)
                                || pending_move_source_order !== undefined
                            )
                        ) {
                            gesture_order ??= next_edit_order();
                            ordered_edit = { ...edit, editOrder: gesture_order };
                        }
                    }
                    return plan_value_write(
                        before_entry,
                        parsed,
                        persisted.base,
                        persisted.history !== undefined
                            ? persisted.history.hyperlink
                            : get_cell?.(
                                ordered_edit.source_row,
                                ordered_edit.source_col,
                            )?.hyperlink ?? null,
                        persisted.history !== undefined,
                        ordered_edit,
                        formula_reference_bases_for(parsed, formula_anchors),
                        formula_anchors,
                        persisted_view,
                        persisted.cell_font_base === true,
                    );
                },
                additional_mutations,
                copied_as_values,
            );
        },
        [
            active_store,
            get_cell,
            options?.anchor_formula,
            formula_reference_bases_for,
            options?.on_formula_refused,
            persisted_formula_view,
            options?.next_value_edit_order,
            run_edit_gesture,
            syntax,
        ],
    );
    const commit_edits = useCallback((
        edits: readonly CellValueEdit[],
        label = 'Edit cell',
        additional_history_changes: readonly HistoryChange[] = [],
        additional_mutations: readonly StagedMutation[] = [],
    ): boolean => commit_edits_result(
        edits,
        label,
        additional_history_changes,
        additional_mutations,
    ) === 'committed', [commit_edits_result]);

    const can_capture_edits = useCallback((edits: readonly CellValueEdit[]): boolean => (
        capture === undefined || edits.every((edit) => (
            Number.isInteger(edit.source_row)
            && edit.source_row >= 0
            && Number.isInteger(edit.source_col)
            && edit.source_col >= 0
            && ('persistedCell' in edit
                || read_persisted_cell(edit.source_row, edit.source_col).history !== undefined)
        ))
    ), [capture, read_persisted_cell]);

    /**
     * Commit whole-cell hyperlink changes (dialog output): a link to set, or
     * null to clear. Reverting to a cell's current link removes the link
     * dimension — and the whole entry when no value change remains.
     */
    const commit_hyperlinks = useCallback(
        (edits: readonly CellHyperlinkEdit[], label = 'Edit hyperlink'): boolean =>
            run_edit_gesture(edits, label, [], (
                edit,
                before_entry,
                before_overlay,
                persisted,
            ) =>
                plan_hyperlink_write(
                    before_entry,
                    before_overlay,
                    edit.value,
                    persisted.base,
                    // `??` would be wrong here: a resident cell with no link
                    // reads `null`, which is an answer, not a missing one.
                    persisted.history !== undefined
                        ? persisted.history.hyperlink
                        : get_cell?.(edit.source_row, edit.source_col)?.hyperlink ?? null,
                    edit.movedLink,
                )) === 'committed',
        [run_edit_gesture, get_cell],
    );

    const commit_hyperlink = useCallback(
        (source_row: number, source_col: number, next: CellHyperlink | null) =>
            commit_hyperlinks([{ source_row, source_col, value: next }]),
        [commit_hyperlinks],
    );

    const confirm_edit = useCallback(
        (new_value: string) => {
            if (!editing_cell) return;
            const { source_row, source_col } = editing_cell;
            set_editing_cell(null);
            commit_edits([{
                source_row,
                source_col,
                value: new_value,
                openedValue: editing_cell.value,
                equalsIntent: editing_cell.equalsIntent,
            }]);
        },
        [editing_cell, commit_edits],
    );

    // Location-based commit for Glide, whose overlay editor reports edits via
    // onCellEdited(location, newCell). Unlike confirm_edit it doesn't rely on
    // editing_cell, but it still clears the open editor if it happens to match.
    // The caller resolves Glide's display row to a source row first, so both
    // arguments are already source coordinates here.
    const commit_edit = useCallback(
        (
            source_row: number,
            source_col: number,
            new_value: string,
            opened_value?: string,
            additional_history_changes: readonly HistoryChange[] = [],
            additional_mutations: readonly StagedMutation[] = [],
            equalsIntent?: EqualsIntent,
        ): boolean => {
            const committed = commit_edits([{
                source_row,
                source_col,
                value: new_value,
                equalsIntent,
                ...(opened_value === undefined ? {} : { openedValue: opened_value }),
            }], 'Edit cell', additional_history_changes, additional_mutations);
            if (committed) {
                set_editing_cell((prev) =>
                    prev && prev.source_row === source_row && prev.source_col === source_col
                        ? null
                        : prev,
                );
            }
            return committed;
        },
        [commit_edits],
    );

    const cancel_edit = useCallback(() => {
        set_editing_cell(null);
    }, []);

    const clear_dirty = useCallback(() => {
        active_store.clear(session_id);
    }, [active_store, session_id]);

    const replace_dirty = useCallback((entries: Readonly<Record<string, CsvDirtyEntry>>) => {
        active_store.replace(session_id, entries);
    }, [active_store, session_id]);

    const clear_dirty_keys = useCallback((keys: Set<string>) => {
        const expanded = dirty_keys_with_move_closure(active_store.snapshot(), keys);
        set_editing_cell((current) => (
            current !== null
            && expanded.has([current.source_row, current.source_col].join(':'))
                ? null
                : current
        ));
        active_store.remove_keys(session_id, expanded);
    }, [active_store, session_id]);

    const clear_dirty_saved_edits = useCallback((edits: Record<string, string>) => {
        active_store.clear_saved(session_id, edits);
    }, [active_store, session_id]);

    // The dirty value of a cell named in source space — the "display" in the name
    // is the *rendered text* it should show, not a display coordinate.
    const get_display_value = useCallback(
        (source_row: number, source_col: number): string | null => {
            const entry = dirty_cells.get(`${source_row}:${source_col}`);
            return entry?.value ?? null;
        },
        [dirty_cells],
    );

    const discard_edit = useCallback(
        (key: string) => {
            clear_dirty_keys(new Set([key]));
        },
        [clear_dirty_keys],
    );

    const discard_conflicted = useCallback(() => {
        const conflicted = new Set<string>();
        for (const [key, entry] of dirty_cells) {
            if (entry.observedBase !== undefined) conflicted.add(key);
        }
        clear_dirty_keys(conflicted);
    }, [clear_dirty_keys, dirty_cells]);

    // Resolve deferred bases for old-format restores: once a pending entry's page
    // becomes resident, capture its true on-disk value as the base. Runs whenever
    // the persisted-cell reader changes (the consumer rebinds it as pages load) and
    // whenever the map itself changes.
    //
    // `dirty_cells` is a real dependency, not defensive padding. An old-format
    // string map can now be installed into a *mounted* hook (a same-generation
    // refresh while editing), where get_cell_raw does not rebind because no page
    // loaded. Without this dep the pending entries would never be resolved for
    // already-resident rows: observation skips base_pending, so file-change
    // tracking would be silently off, and collect_save_payload
    // would keep refusing the save with no user-reachable way to clear it.
    useEffect(() => {
        // Hot-path guard: nothing pending means nothing to resolve, so skip the
        // Map rebuild + rescan entirely. get_cell_raw rebinds on every page load
        // and every commit produces a new map, so without this the effect would
        // re-run on every scroll and every keystroke.
        if (!active_store.has_pending_base()) return;
        active_store.resolve_pending_bases(session_id, pending_base_at);
    }, [active_store, pending_base_at, session_id, dirty_cells]);

    // Observe resident file changes and keep the original edit base intact.
    // The store owns the latest observed side so the notice survives grid
    // remounts and persistence; this effect only supplies loader-backed reads.
    useEffect(() => {
        const observations = new Map<string, CsvObservedFileBase>();
        for (const [key, entry] of dirty_cells) {
            if (entry.base_pending) continue;
            const [source_row, source_col] = key.split(':').map(Number);
            const persisted = read_persisted_cell(source_row, source_col);
            if (persisted.history === undefined) continue;
            const expected = dirty_entry_observed_base(entry);
            const text_changed = persisted.base.text !== expected.value;
            // The original formatting may be unknowable for an old sparse
            // draft, but once observedBase exists its runs are an exact CAS
            // baseline. Suppress only the first comparison to the unknown
            // historical side, never later observed-side changes.
            const formatting_changed = (
                entry.observedBase !== undefined
                || !dirty_entry_base_formatting_unknown(entry)
            )
                && !text_changed && !base_runs_match(expected.runs, persisted.base.rich, expected.value, expected.formula);
            const text_or_format_changed = text_changed || formatting_changed;
            const current_link = entry.link !== undefined
                ? persisted.history.hyperlink
                : undefined;
            const link_changed = entry.link !== undefined
                && !hyperlinks_equal(expected.link ?? null, current_link ?? null);
            if (!text_or_format_changed && !link_changed) continue;
            observations.set(key, make_observed_file_base(
                persisted.base.text,
                persisted.base.rich,
                current_link,
                persisted.base.formula,
                observed_side_kind(entry, entry, persisted.base.text),
            ));
        }
        active_store.observe_file_bases(session_id, observations);
    }, [active_store, dirty_cells, read_persisted_cell, session_id]);

    const conflicted_keys = useMemo(() => {
        const keys = new Set<string>();
        for (const [key, entry] of dirty_cells) {
            if (entry.observedBase !== undefined) keys.add(key);
        }
        return keys;
    }, [dirty_cells]);

    // Close any open editor when the data reloads (token bump) — whether from our
    // own save or an external change. Dirty edits are preserved either way so the
    // user never silently loses unsaved work; observation then records any entry
    // whose file-side cell changed.
    const prev_token_ref = useRef(reload_token);
    useEffect(() => {
        if (prev_token_ref.current !== reload_token) {
            set_editing_cell(null);
        }
        prev_token_ref.current = reload_token;
    }, [reload_token]);

    // Read the live value from the active cell's editor. Glide portals our custom
    // overlay editor into `.gdg-clip-region`; fall back to the committed value if
    // the overlay isn't mounted (e.g. between renders).
    const get_active_editor_value = useCallback((): string | null => {
        if (!editing_cell) return null;
        const live = read_overlay_editor_value(document);
        return live !== null ? live : editing_cell.value;
    }, [editing_cell]);

    return {
        editing_cell,
        dirty_cells,
        is_dirty,
        start_editing,
        confirm_edit,
        commit_edit,
        commit_edits,
        commit_edits_result,
        can_capture_edits,
        commit_hyperlink,
        commit_hyperlinks,
        cancel_edit,
        clear_dirty,
        replace_dirty,
        clear_dirty_keys,
        clear_dirty_saved_edits,
        get_display_value,
        get_active_editor_value,
        conflicted_keys,
        discard_edit,
        discard_conflicted,
    };
}
