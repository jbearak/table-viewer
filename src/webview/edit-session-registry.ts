/**
 * The edit-session stores of a workbook, one per worksheet.
 *
 * Editing is being widened from one worksheet to the whole workbook (#154). The
 * dirty map itself is already the right shape for that — its keys are
 * `sourceRow:sourceCol` within *one* sheet, and the durable leaf
 * (`PerFileState.pendingEdits`) is already a per-sheet array — so what a
 * workbook-wide session needs is not a different map but several of them, each
 * still in its own sheet's key space.
 *
 * That is this registry, and it is deliberately all it is. Keeping the split by
 * sheet *outside* {@link EditSessionStore} is what lets the store, the
 * `use_editing` hook and every `row:col` key stay exactly as they are: nothing
 * downstream has to learn which worksheet it is in, because a store never spans
 * more than one. Folding the sheet into the key space instead would have put a
 * sheet index into every conflict check, every save collector and every durable
 * key — the aliasing this shape avoids.
 *
 * Stores are created on demand and then kept: a store's lifetime is the edit
 * session, not the grid generation, so it has to survive the generation-keyed
 * `GridShell` remounts that a transform or refresh snapshot forces. Retaining a
 * sheet's store after its edits are gone costs an empty map and keeps the
 * hoisting guarantee simple.
 *
 * The session identity itself stays with its one owner — App's session id ref,
 * read here through the injected `current_session_id` — so there is no second
 * copy to keep in lockstep. The two moments identity reaches a store are
 * deliberately different:
 *
 *  - A *new* store is stamped at creation from the getter, so a store built
 *    after the session id ref moves is already fenced against the outgoing
 *    session's writers, with no dependency on any effect having run.
 *  - *Existing* stores keep their stamp until {@link
 *    EditSessionRegistry.adopt_session}, which runs from a layout effect at
 *    commit. The lag is the point: until the render under the new id commits,
 *    the on-screen grid is still the old session's, and its unmount-time folds
 *    are legitimate late writes that an eager re-stamp would silently drop.
 */

import {
    dirty_entry_value_dimension_present,
    latest_dirty_value_edit_order,
    worksheet_identity,
    worksheet_target_lookup,
    type CsvDirtyMap,
    type PendingChangesSaveReceipt,
    type WorksheetIdentityInput,
    type WorksheetTarget,
} from '../types';
import {
    create_edit_session_store,
    KNOWN_FILE_SIDE_LIMIT,
    type DirtyEntry,
    type EditSessionFormulaChange,
    type EditSessionFormulaInput,
    type EditSessionStore,
    type KnownFileSideBudget,
} from './edit-session-store';
import type { StagedMutation } from './staged-mutation';
import { collect_save_payload } from './csv-save-model';
import { parse_cell_key } from '../cell-key';
import { MAX_WORKBOOK_FORMULAS } from '../spreadsheet-safety';
import type { FormulaCalculationAddress, FormulaCalculationEdit } from '../formula-calculation';
import { rich_text_equal } from '../cell-content';
import { xlsx_edit_writes_formula } from '../xlsx-cell-value';
import type { XlsxFormulaCellMove } from '../xlsx-formula';
import {
    has_pending_structural_changes,
    type PendingAppendedRow,
    type PendingCellMoveProvenance,
    type RowIdentity,
    type PendingStructuralChanges,
    pending_rows,
    appended_rows,
} from '../pending-changes';
import {
    create_pending_row_store,
    type PendingRowStore,
} from './pending-row-store';

export interface EditSessionFormulaProjection {
    readonly edits: readonly FormulaCalculationEdit[];
    /** Pending-row inputs use a stable row id plus their current append index. */
    readonly pendingEdits: readonly PendingFormulaCalculationEdit[];
    /** Link writes can change the displayed value without a value edit. */
    readonly links: readonly FormulaCalculationAddress[];
    readonly linkRevision: number;
    readonly coordinateRevision: number;
    readonly calculationRevision: number;
    /** Pending-row topology/value revision; excludes source link/style-only edits. */
    readonly structuralRevision: number;
    readonly tooManyEdits: boolean;
    readonly hasFormulaEdits: boolean;
    readonly moves: readonly XlsxFormulaCellMove[];
}

export interface PendingFormulaCalculationEdit {
    readonly sheetIndex: number;
    readonly pendingRowId: string;
    readonly pendingRowIndex: number;
    readonly column: number;
    readonly value: string;
    readonly writesFormula: boolean;
    readonly runs?: FormulaCalculationEdit['runs'];
    readonly formulaAnchors?: FormulaCalculationEdit['formulaAnchors'];
}

export interface EditSessionSaveWorksheet {
    target: WorksheetTarget;
    edits: Readonly<Record<string, string>>;
    dirtyEdits: CsvDirtyMap;
    structuralChanges?: PendingStructuralChanges;
}

export type EditSessionSavePreflight =
    | {
        status: 'ready';
        worksheets: readonly EditSessionSaveWorksheet[];
    }
    | {
        status: 'blocked';
        reason: 'unresolvedBases' | 'parkedEdits';
        targets: readonly WorksheetTarget[];
    };

/**
 * A discard held back from every store's subscribers, with the overlays it will
 * remove.
 *
 * `worksheets` is in the shape `discard_history_source` consumes, and it is a
 * snapshot: the maps are the stores' own copy-on-write snapshots, taken in the
 * same call that staged the emptying, so the recorded action and the staged
 * state describe the same instant.
 */
export interface StagedDiscard {
    readonly mutations: readonly StagedMutation[];
    readonly worksheets: readonly {
        readonly target: WorksheetTarget;
        readonly entries: ReadonlyMap<string, DirtyEntry>;
    }[];
    readonly structuralWorksheets?: readonly {
        readonly target: WorksheetTarget;
        readonly changes: PendingStructuralChanges;
    }[];
}

export interface EditSessionRegistry {
    /** Aggregate observable for value projections spanning every live sheet. */
    subscribe(listener: () => void): () => void;
    revision(): number;
    /** Incrementally maintained formula inputs, with link roots separate from value edits. */
    formula_projection(source_row_counts?: readonly number[]): EditSessionFormulaProjection;
    /** Highest value/move order observed anywhere in this workbook session. */
    value_edit_order_floor(): number;
    /**
     * The store for one worksheet, created on first use.
     *
     * Created stamped with the current session for the same reason the single
     * store was: an unstamped store accepts a write from any writer, so leaving
     * the stamp to a later effect would make the session fence's soundness
     * depend on that effect having already run.
     */
    for_sheet(sheet_index: number): EditSessionStore;
    /**
     * Forget the known stored kinds (`EditSessionStore.known_file_side`) of
     * one worksheet's store (all of them, or those in `rows`), or of every
     * live and parked store, without creating one. For changes that
     * renumber or reshape rows or columns, or give a row new content.
     */
    forget_known_file_sides(sheet_index?: number, rows?: ReadonlySet<number>): void;
    /** `EditSessionStore.acknowledge_reported_kinds` on every live store, for the current session. */
    acknowledge_reported_kinds(pressed_at?: number): void;
    /** `EditSessionStore.drop_restores` on every live store, for the current session. */
    drop_restores(): void;
    /**
     * `EditSessionStore.distrust_known_file_sides` on one worksheet's store,
     * or on every live and parked store, without creating one. For changes
     * that may have moved rows or columns under the remembered kinds.
     */
    distrust_known_file_sides(sheet_index?: number, options?: { readonly entries?: true }): void;
    /**
     * `EditSessionStore.suspend_known_file_sides` on one worksheet's live
     * store, without creating one; `undefined` when it has none.
     */
    suspend_known_file_sides(sheet_index: number): (() => void) | undefined;
    /** Structural overlay for one worksheet, separate from source-keyed cells. */
    pending_rows_for_sheet(sheet_index: number): PendingRowStore;
    /** Re-stamp every existing store onto the current session. */
    adopt_session(): void;
    /**
     * Follow live stores through a workbook change and retain selected removed
     * stores as parked session state. Returned stores are reattached by stable
     * worksheet identity and reported as locally authoritative for hydration.
     */
    reconcile_sheets(
        previous: readonly WorksheetIdentityInput[],
        next: readonly WorksheetIdentityInput[],
        retain_removed: (target: WorksheetTarget, store: EditSessionStore) => boolean,
        retain_pending?: (target: WorksheetTarget, store: PendingRowStore) => boolean,
    ): {
        readonly locallyRetainedIndices: ReadonlySet<number>;
        readonly locallyRetainedStructuralIndices: ReadonlySet<number>;
        readonly retryPublications: readonly {
            target: WorksheetTarget;
            store: EditSessionStore;
        }[];
        readonly retryStructuralPublications: readonly {
            target: WorksheetTarget;
            store: PendingRowStore;
        }[];
    };
    /** Drop detached stores when their session ends without replacing live stores. */
    retire_parked(): void;
    /** Every live and parked store with the target used for publication. */
    publication_entries(sheets: readonly WorksheetIdentityInput[]): IterableIterator<{
        target: WorksheetTarget;
        store: EditSessionStore;
        parked: boolean;
    }>;
    pending_publication_entries(sheets: readonly WorksheetIdentityInput[]): IterableIterator<{
        target: WorksheetTarget;
        store: PendingRowStore;
        parked: boolean;
    }>;
    /** Whether any live or parked worksheet store contains dirty entries. */
    has_dirty_entries(): boolean;
    /**
     * Preflight an all-or-nothing workbook save. Every dirty live worksheet is
     * assembled once; any unresolved base or dirty parked store blocks the whole
     * operation rather than silently producing a partial save.
     */
    collect_dirty_worksheets(
        sheets: readonly WorksheetIdentityInput[],
    ): EditSessionSavePreflight;
    /**
     * A different document replaced this one: drop every store. An initial
     * snapshot owns the complete pending-edit projection, so any store that
     * survived it would be another file's edits waiting to leak through an
     * index collision.
     */
    replace_document(): void;
    /**
     * Empty every store's map, keeping the stores. A discard ends the
     * workbook-scoped session, so every sheet's local edits go at once — the
     * mounted grid's clear reaches only the sheet on screen.
     */
    clear_all(session_id: string | undefined): void;
    /**
     * Stage the same emptying, and hand back what is about to be thrown away.
     *
     * The snapshot and the staging are one call because they must describe ONE
     * state. Reading every map and then staging separately would leave a window
     * in which a keystroke landed: the recorded action would be missing that
     * cell, so undoing the discard would restore everything except the user's
     * last edit — and the store's own `valid()` cannot catch it, because the
     * staging would have been taken against the state that already included it.
     *
     * `undefined` when any store refuses to stage, which is a session that has
     * moved on. Nothing is staged in that case: a discard is one gesture, and
     * emptying the sheets that would still take it leaves half a session.
     *
     * Parked stores are included. Their edits are just as gone after a discard,
     * and a parked store holding entries is what blocks a save — so a discard
     * that skipped them would leave the block in place with nothing visible
     * causing it.
     */
    stage_discard(
        session_id: string | undefined,
        sheets: readonly WorksheetIdentityInput[],
    ): StagedDiscard | undefined;
    /**
     * Every store the registry holds, with the sheet index each sits at. The
     * close-flush boundary walks these: the session is workbook-scoped, so any
     * sheet's store may hold unpublished edits, not just the pointer sheet's.
     */
    entries(): IterableIterator<[number, EditSessionStore]>;
    pending_entries(): IterableIterator<[number, PendingRowStore]>;
}

/**
 * A sheet index plus its identity, as the whole target a history change records.
 *
 * Exported because highlight capture needs exactly this and building it by
 * spreading a `WorksheetIdentity` is a trap: the identity's field is `name`,
 * the target's is `sheetName`, so a spread yields a target that resolves by
 * index alone — and an index silently names a different worksheet after a move.
 */
export function target_for_sheet(
    sheetIndex: number,
    sheet: WorksheetIdentityInput,
): WorksheetTarget {
    const identity = worksheet_identity(sheet);
    return {
        sheetIndex,
        sheetName: identity.name,
        ...(identity.worksheetId !== undefined
            ? { worksheetId: identity.worksheetId }
            : {}),
    };
}

/**
 * Whether two snapshots differ only in how their Pending Rows and Pending
 * Columns are viewed: a row's height, a column's width, a cell's highlight. No
 * formula reads any of them, so a resize, an auto-fit, or a highlight must not
 * send the worksheet's results back to pending.
 */
function only_pending_view_differs(
    before: PendingStructuralChanges,
    after: PendingStructuralChanges,
): boolean {
    const prior_rows = pending_rows(before);
    const next_rows = pending_rows(after);
    const prior_columns = before.pendingColumns ?? [];
    const next_columns = after.pendingColumns ?? [];
    if (prior_rows.length !== next_rows.length || prior_columns.length !== next_columns.length) {
        return false;
    }
    const view_differs = prior_rows.some((row, index) =>
        row.viewerRowHeight !== next_rows[index]!.viewerRowHeight
        || row.highlights !== next_rows[index]!.highlights)
        || prior_columns.some((column, index) =>
            column.viewerWidth !== next_columns[index]!.viewerWidth
            || column.highlights !== next_columns[index]!.highlights);
    if (!view_differs) return false;
    const without_view = (changes: PendingStructuralChanges) => JSON.stringify({
        ...changes,
        appendedRows: pending_rows(changes).map(
            ({ viewerRowHeight: _height, highlights: _highlights, ...row }) => row,
        ),
        pendingColumns: (changes.pendingColumns ?? []).map(
            ({ viewerWidth: _width, highlights: _highlights, ...column }) => column,
        ),
    });
    return without_view(before) === without_view(after);
}

/**
 * Whether two snapshots place rows or columns differently: a changed row or
 * column layout, or Pending Columns added, removed or reordered. Compared by
 * content, since a store rebuilds these objects for changes that move nothing
 * (a Pending Column's width).
 */
export function pending_layout_differs(
    before: PendingStructuralChanges,
    after: PendingStructuralChanges,
): boolean {
    const differs = <T>(left: T | undefined, right: T | undefined): boolean =>
        left !== right && JSON.stringify(left ?? null) !== JSON.stringify(right ?? null);
    if (differs(before.rowLayout, after.rowLayout) || differs(before.columnLayout, after.columnLayout)) {
        return true;
    }
    if (before.pendingColumns === after.pendingColumns) return false;
    const prior = before.pendingColumns ?? [];
    const next = after.pendingColumns ?? [];
    return prior.length !== next.length || prior.some((column, index) => column.id !== next[index]!.id);
}

/** The shape of one worksheet's source, as a workbook snapshot reports it. */
export interface WorksheetSourceShape {
    readonly name: string;
    readonly worksheetId?: string;
    readonly sourceRowCount: number;
    readonly columnCount: number;
}

/** How a worksheet is matched across snapshots and receipts: by id, else by name. */
function worksheet_shape_key(sheet: { readonly name: string; readonly worksheetId?: string }): string {
    return sheet.worksheetId !== undefined ? `id:${sheet.worksheetId}` : `name:${sheet.name}`;
}

/**
 * Per worksheet, how many source rows this window's Save added: rows its
 * receipt appended less rows it removed. With `WorkbookSnapshot.savedRequest`
 * this is the whole of a refresh's row change on that sheet that the Save
 * explains (see `sheets_whose_cells_may_have_moved`).
 */
export function receipt_row_deltas(
    sheets: readonly { readonly name: string; readonly worksheetId?: string }[],
    receipt: Pick<PendingChangesSaveReceipt, 'appendedRows' | 'removedSourceRows'>,
): ReadonlyMap<string, number> {
    const lookup = worksheet_target_lookup(sheets);
    const deltas = new Map<string, number>();
    const add = (target: WorksheetTarget, delta: number) => {
        const index = lookup(target);
        const sheet = index === undefined ? undefined : sheets[index];
        if (sheet === undefined) return;
        const key = worksheet_shape_key(sheet);
        deltas.set(key, (deltas.get(key) ?? 0) + delta);
    };
    for (const assignment of receipt.appendedRows) add(assignment, 1);
    for (const removed of receipt.removedSourceRows) add(removed, -removed.sourceRows.length);
    return deltas;
}

/** This window's last ordinary Save, held for the refresh that shows its bytes. */
export interface OwnSaveReceipt {
    readonly saveRequestId: string;
    /** The source generation the window held when the receipt arrived. */
    readonly sourceGeneration: number;
    readonly deltas: ReadonlyMap<string, number>;
}

/**
 * The own-Save row changes a delivery may be explained by, and what to hold
 * for the next one. Only the first delivery of a new source after the
 * receipt answers it: with the receipt's deltas when the host says the
 * source is exactly that Save's bytes (`savedRequest` names it), with none
 * otherwise (another panel's Save, another program, absorbed bytes); the
 * receipt is spent either way. A delivery of the same source keeps it.
 */
export function own_save_deltas_for_refresh(
    held: OwnSaveReceipt | undefined,
    snapshot: { readonly sourceGeneration: number; readonly savedRequest?: string },
): { readonly deltas?: ReadonlyMap<string, number>; readonly held?: OwnSaveReceipt } {
    if (held === undefined) return {};
    if (snapshot.sourceGeneration === held.sourceGeneration) return { held };
    return snapshot.savedRequest === held.saveRequestId ? { deltas: held.deltas } : {};
}

/**
 * Whether a refresh may have moved cells on any sheet, whatever each sheet's
 * shape says: it brings bytes this window did not prove are its own Save's.
 *
 * New bytes can hold another program's or another panel's change, and a
 * same-shape change (rows reordered, one row deleted and another added)
 * moves cells as surely as a reshaping one. Bytes are new when the file's
 * physical revision differs from the one last applied, whatever the
 * delivery's reason (a header-row snapshot can replace an unapplied reload
 * and carry its bytes), or when the source generation does on anything but
 * a header-row change. Only this window's own Save, named by `savedRequest`
 * and matched to the receipt it holds (`own_save_deltas_for_refresh`), is
 * proven; `foreignSave` counts with no new bytes. The snapshot says nothing
 * about which sheets the bytes changed, so every sheet counts.
 */
export function refresh_may_move_every_sheet(
    snapshot: {
        readonly presentation: 'initial' | 'refresh';
        readonly reason: string;
        readonly sourceGeneration: number;
        readonly foreignSave?: true;
        readonly identity?: { readonly sourceBasis?: { readonly physicalRevision: number } };
    },
    applied: { readonly sourceGeneration: number; readonly physicalRevision?: number },
    own_save?: ReadonlyMap<string, number>,
): boolean {
    if (snapshot.presentation === 'initial') return false;
    if (snapshot.foreignSave === true) return true;
    if (own_save !== undefined) return false;
    const physical = snapshot.identity?.sourceBasis?.physicalRevision;
    if (physical !== undefined && applied.physicalRevision !== undefined && physical !== applied.physicalRevision) {
        return true;
    }
    return snapshot.sourceGeneration !== applied.sourceGeneration && snapshot.reason !== 'excelHeader';
}

/**
 * The worksheets (indices into `next`) whose source cells a refresh may have
 * moved: a changed column count, or a changed row count that this window's
 * own Save does not exactly explain. `own_save` is that Save's
 * `receipt_row_deltas`, given only when the refresh shows exactly the bytes
 * the Save wrote (`own_save_deltas_for_refresh`); its appended and removed
 * rows are at the tail, so every other row:col still names the same cell.
 * Anything else may have inserted or deleted rows anywhere. A worksheet new
 * to the refresh counts as moved, and so does every worksheet when the
 * refresh may hold another panel's Save (`WorkbookSnapshot.foreignSave`):
 * its row inserts and deletes can leave a sheet's shape as it was.
 */
export function sheets_whose_cells_may_have_moved(
    previous: readonly WorksheetSourceShape[],
    next: readonly WorksheetSourceShape[],
    own_save?: ReadonlyMap<string, number>,
    foreign_save = false,
): number[] {
    if (foreign_save) return next.map((_sheet, index) => index);
    const moved: number[] = [];
    next.forEach((sheet, index) => {
        const key = worksheet_shape_key(sheet);
        const before = previous.find((candidate) => worksheet_shape_key(candidate) === key);
        if (before === undefined || before.columnCount !== sheet.columnCount) {
            moved.push(index);
            return;
        }
        const delta = sheet.sourceRowCount - before.sourceRowCount;
        if (delta === 0) return;
        if (own_save !== undefined && own_save.get(key) === delta) return;
        moved.push(index);
    });
    return moved;
}

/**
 * Distrust the known stored kinds (`EditSessionStore.known_file_side`) of
 * each worksheet `sheets_whose_cells_may_have_moved` names. Its row:col keys
 * may name other cells now: a kind remembered for one cell must not land on
 * another's entry (Save checks an observed kind ahead of the base's, so it
 * could pass a real change), and forgetting it would let history's kind
 * pass unchecked; unknown makes Save show the file side. App suspends those
 * stores for the whole refresh instead (`suspend_known_file_sides`); this is
 * the same decision, once. Another panel's Save distrusts every store's,
 * parked ones' too.
 */
export function distrust_known_file_sides_of_reshaped_sheets(
    registry: Pick<EditSessionRegistry, 'distrust_known_file_sides'>,
    previous: readonly WorksheetSourceShape[],
    next: readonly WorksheetSourceShape[],
    own_save?: ReadonlyMap<string, number>,
    foreign_save = false,
): void {
    if (foreign_save) {
        registry.distrust_known_file_sides(undefined, { entries: true });
        return;
    }
    for (const index of sheets_whose_cells_may_have_moved(previous, next, own_save)) {
        registry.distrust_known_file_sides(index, { entries: true });
    }
}

/**
 * Forget the known stored kinds in every row a Save's receipt gave new
 * content: an appended row it saved (often at the address of a row deleted
 * earlier) and a row it removed. A kind known there belonged to the row
 * that was there before; the receipt's own kinds reach history separately.
 */
export function forget_known_file_sides_of_receipt_rows(
    registry: Pick<EditSessionRegistry, 'forget_known_file_sides'>,
    sheets: readonly WorksheetIdentityInput[],
    receipt: Pick<PendingChangesSaveReceipt, 'appendedRows' | 'removedSourceRows'>,
): void {
    const by_sheet = new Map<number, Set<number>>();
    const add = (target: WorksheetTarget, rows: readonly number[]) => {
        const sheet_index = worksheet_target_lookup(sheets)(target);
        if (sheet_index === undefined) return;
        const set = by_sheet.get(sheet_index) ?? new Set<number>();
        for (const row of rows) set.add(row);
        by_sheet.set(sheet_index, set);
    };
    for (const assignment of receipt.appendedRows) add(assignment, [assignment.sourceRow]);
    for (const removed of receipt.removedSourceRows) add(removed, removed.sourceRows);
    for (const [sheet_index, rows] of by_sheet) registry.forget_known_file_sides(sheet_index, rows);
}

export function create_edit_session_registry(
    current_session_id: () => string | undefined,
    /** How many known stored kinds the workbook keeps (`KnownFileSideBudget`). */
    known_file_side_limit = KNOWN_FILE_SIDE_LIMIT,
): EditSessionRegistry {
    let stores = new Map<number, EditSessionStore>();
    const parked = new Map<EditSessionStore, {
        target: WorksheetTarget;
        store: EditSessionStore;
    }>();
    // One budget for every live and parked store of the workbook.
    const live_stores = (): EditSessionStore[] => [...stores.values(), ...parked.keys()];
    const known_file_side_budget: KnownFileSideBudget = {
        limit: known_file_side_limit,
        used: 0,
        recount: () => live_stores().reduce((count, store) => count + store.known_file_side_count(), 0),
        overflow_largest: () => {
            let largest: EditSessionStore | undefined;
            for (const store of live_stores()) {
                if (store.known_file_side_count() === 0) continue;
                if (largest === undefined || store.known_file_side_count() > largest.known_file_side_count()) {
                    largest = store;
                }
            }
            return largest?.enter_unknown_kind_mode() === true;
        },
    };
    let pending_stores = new Map<number, PendingRowStore>();
    const pending_parked = new Map<PendingRowStore, {
        target: WorksheetTarget;
        store: PendingRowStore;
    }>();
    let revision = 0;
    const listeners = new Set<() => void>();
    const subscriptions = new Map<EditSessionStore, () => void>();
    const pending_subscriptions = new Map<PendingRowStore, () => void>();
    let formula_edits: FormulaCalculationEdit[] = [];
    const link_roots = new Map<string, FormulaCalculationAddress>();
    let link_revision = 0;
    let links: readonly FormulaCalculationAddress[] | undefined;
    const update_link_root = (sheetIndex: number, key: string, entry?: DirtyEntry) => {
        const id = `${sheetIndex}:${key}`;
        if (entry?.link === undefined) {
            if (!link_roots.delete(id)) return;
        } else {
            if (link_roots.has(id)) return;
            const cell = parse_cell_key(key);
            if (!cell) return;
            link_roots.set(id, { sheetIndex, row: cell.sourceRow, column: cell.sourceColumn });
        }
        links = undefined;
        link_revision++;
    };
    let formula_value_edit_count = 0;
    let formula_edit_count = 0;
    let formula_coordinate_revision = 0;
    let formula_calculation_revision = 0;
    let structural_formula_revision = 0;
    let too_many_formula_edits = false;
    let formula_moves: XlsxFormulaCellMove[] = [];
    let source_row_counts: readonly number[] = [];
    interface MoveContribution {
        readonly moved: PendingCellMoveProvenance;
        readonly destinationRow: number;
        readonly destinationRowIdentity?: RowIdentity;
        readonly destinationColumn: number;
    }
    interface PendingMoveProjection {
        readonly rows: Map<string, readonly MoveContribution[]>;
        readonly indexById: Map<string, number>;
        readonly appendBasisSourceRowCount: number | undefined;
        readonly tailRemovalCount: number;
    }
    const source_move_contributions = new Map<EditSessionStore, Map<string, MoveContribution>>();
    const source_move_orders = new Map<EditSessionStore, Map<string, number>>();
    const pending_move_projections = new Map<PendingRowStore, PendingMoveProjection>();
    const resolved_move_contributions = new Map<string, readonly XlsxFormulaCellMove[]>();
    const move_contribution_ids_by_sheet = new Map<number, Set<string>>();
    const active_formula_moves = new Map<string, {
        readonly move: XlsxFormulaCellMove;
        references: number;
    }>();
    type RelativePendingFormulaEdit = Omit<PendingFormulaCalculationEdit, 'sheetIndex'>;
    const pending_formula_rows = new Map<
        PendingRowStore,
        Map<string, readonly RelativePendingFormulaEdit[]>
    >();
    let pending_formula_edits: PendingFormulaCalculationEdit[] = [];
    // Monotonic on purpose: removed/discarded edits do not make an already
    // issued order reusable, and keeping the high-water mark makes lookup O(1).
    let value_edit_order_floor = 0;
    const publish = () => {
        revision += 1;
        for (const listener of listeners) listener();
    };
    const pending_formula_row = (
        store: PendingRowStore,
        row_id: string,
    ): readonly RelativePendingFormulaEdit[] => {
        const snapshot = store.snapshot();
        const pendingRowIndex = store.row_index(row_id);
        const row = pendingRowIndex === undefined ? undefined : pending_rows(snapshot)[pendingRowIndex];
        if (row === undefined) return [];
        const row_index = pendingRowIndex!;
        return Object.entries(row.cells).flatMap(([column_text, cell]) => {
            const column = Number(column_text);
            if (!Number.isSafeInteger(column) || column < 0) return [];
            const runs = cell.valueRuns?.runs;
            return [{
                pendingRowId: row.id,
                pendingRowIndex: row_index,
                column,
                value: cell.value,
                writesFormula: xlsx_edit_writes_formula(
                    cell.value,
                    runs && runs.length > 0 ? runs : undefined,
                ),
                ...(runs && runs.length > 0 ? { runs } : {}),
                ...(cell.formulaAnchors === undefined ? {} : { formulaAnchors: cell.formulaAnchors }),
            }];
        });
    };
    const rebuild_pending_formula_output = (): void => {
        const edits: PendingFormulaCalculationEdit[] = [];
        for (const [sheetIndex, store] of pending_stores) {
            for (const row of pending_formula_rows.get(store)?.values() ?? []) {
                for (const edit of row) edits.push({ sheetIndex, ...edit });
            }
        }
        edits.sort((left, right) => (left.sheetIndex - right.sheetIndex)
            || (left.pendingRowIndex - right.pendingRowIndex)
            || (left.column - right.column));
        pending_formula_edits = edits;
    };
    const rebuild_pending_formula_store = (store: PendingRowStore): void => {
        const rows = new Map<string, readonly RelativePendingFormulaEdit[]>();
        for (const row of pending_rows(store.snapshot())) {
            const edits = pending_formula_row(store, row.id);
            if (edits.length > 0) rows.set(row.id, edits);
        }
        pending_formula_rows.set(store, rows);
        rebuild_pending_formula_output();
    };

    const compare_formula_edits = (
        left: FormulaCalculationEdit,
        right: FormulaCalculationEdit,
    ): number => (left.sheetIndex - right.sheetIndex)
        || (left.row - right.row)
        || (left.column - right.column);
    const formula_edit_values_equal = (
        left: FormulaCalculationEdit,
        right: FormulaCalculationEdit,
    ): boolean => {
        if (left.value !== right.value || left.writesFormula !== right.writesFormula) return false;
        if (JSON.stringify(left.formulaAnchors ?? null) !== JSON.stringify(right.formulaAnchors ?? null)) {
            return false;
        }
        if (left.runs === undefined || right.runs === undefined) {
            return left.runs === right.runs;
        }
        return rich_text_equal({ runs: left.runs }, { runs: right.runs });
    };
    const formula_edit_position = (wanted: FormulaCalculationEdit): number => {
        let low = 0;
        let high = formula_edits.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (compare_formula_edits(formula_edits[middle], wanted) < 0) low = middle + 1;
            else high = middle;
        }
        return low;
    };
    const calculation_input = (input: EditSessionFormulaInput): EditSessionFormulaInput & {
        readonly writesFormula: boolean;
    } => {
        const runs = input.runs;
        const retained_runs = runs && runs.length > 0 ? runs : undefined;
        return {
            value: input.value,
            writesFormula: xlsx_edit_writes_formula(input.value, retained_runs),
            ...(retained_runs !== undefined ? { runs: retained_runs } : {}),
            ...(input.formulaAnchors !== undefined ? { formulaAnchors: input.formulaAnchors } : {}),
        };
    };
    const formula_input = (entry: DirtyEntry): ReturnType<typeof calculation_input> | undefined =>
        dirty_entry_value_dimension_present(entry)
            ? calculation_input({
                value: entry.value,
                ...(entry.valueRuns !== undefined ? { runs: entry.valueRuns.runs } : {}),
                ...(entry.formulaAnchors !== undefined ? { formulaAnchors: entry.formulaAnchors } : {}),
            })
            : undefined;
    const current_formula_entries = (): FormulaCalculationEdit[] => {
        const next: FormulaCalculationEdit[] = [];
        if (link_roots.size) {
            link_roots.clear();
            links = undefined;
            link_revision++;
        }
        formula_value_edit_count = 0;
        formula_edit_count = 0;
        for (const [sheetIndex, store] of stores) {
            for (const [key, entry] of store.snapshot()) {
                if (entry.link !== undefined) update_link_root(sheetIndex, key, entry);
                const input = formula_input(entry);
                if (input === undefined) continue;
                const cell = parse_cell_key(key);
                if (!cell) continue;
                formula_value_edit_count += 1;
                formula_edit_count += input.writesFormula ? 1 : 0;
                if (next.length >= MAX_WORKBOOK_FORMULAS) continue;
                next.push({
                    sheetIndex,
                    row: cell.sourceRow,
                    column: cell.sourceColumn,
                    value: input.value,
                    writesFormula: input.writesFormula,
                    ...(input.runs !== undefined ? { runs: input.runs } : {}),
                    ...(input.formulaAnchors !== undefined ? { formulaAnchors: input.formulaAnchors } : {}),
                });
            }
        }
        next.sort(compare_formula_edits);
        return next;
    };
    const rebuild_formula_projection = (): void => {
        const previous = formula_edits;
        const previous_too_many = too_many_formula_edits;
        const next = current_formula_entries();
        too_many_formula_edits = formula_value_edit_count > MAX_WORKBOOK_FORMULAS;
        if (too_many_formula_edits) next.length = 0;
        formula_edits = next;

        const coordinates_equal = !previous_too_many && !too_many_formula_edits
            && previous.length === next.length
            && previous.every((edit, index) => compare_formula_edits(edit, next[index]) === 0);
        const calculations_equal = coordinates_equal
            && previous.every((edit, index) => formula_edit_values_equal(edit, next[index]));
        if (!coordinates_equal) formula_coordinate_revision += 1;
        if (!calculations_equal) formula_calculation_revision += 1;
    };
    const source_move_contribution = (
        key: string,
        entry: DirtyEntry | undefined,
    ): MoveContribution | undefined => {
        const cell = parse_cell_key(key);
        if (!cell || entry?.movedFrom === undefined) return undefined;
        return {
            moved: entry.movedFrom,
            destinationRow: cell.sourceRow,
            destinationColumn: cell.sourceColumn,
        };
    };
    const source_move_projection = (
        store: EditSessionStore,
    ): Map<string, MoveContribution> => {
        const contributions = new Map<string, MoveContribution>();
        const order = new Map<string, number>();
        for (const [key, entry] of store.snapshot()) {
            const contribution = source_move_contribution(key, entry);
            if (contribution === undefined) continue;
            contributions.set(key, contribution);
            order.set(key, store.insertion_order(key) ?? order.size);
        }
        source_move_orders.set(store, order);
        return contributions;
    };
    const pending_row_move_projection = (
        row: PendingAppendedRow,
    ): readonly MoveContribution[] => Object.entries(row.cells).flatMap(([column, cell]) =>
        cell.movedFrom === undefined ? [] : [{
            moved: cell.movedFrom,
            destinationRow: 0,
            destinationRowIdentity: { kind: 'pending' as const, pendingRowId: row.id },
            destinationColumn: Number(column),
        }]);
    const pending_move_projection = (store: PendingRowStore): PendingMoveProjection => {
        const structural = store.snapshot();
        return {
            // Band positions: a pending cell move cannot coexist with a live
            // layout change, so no inserted row reaches this projection.
            rows: new Map(appended_rows(structural).map((row) => [
                row.id,
                pending_row_move_projection(row),
            ])),
            indexById: new Map(appended_rows(structural).map((row, index) => [row.id, index])),
            appendBasisSourceRowCount: structural.appendBasis?.sourceRowCount,
            tailRemovalCount: structural.tailRemovals.length,
        };
    };
    const move_key = (move: XlsxFormulaCellMove): string => JSON.stringify(move);
    const compare_moves = (left: XlsxFormulaCellMove, right: XlsxFormulaCellMove): number =>
        (left.order ?? 0) - (right.order ?? 0);
    const replace_resolved_move_contribution = (
        sheetIndex: number,
        contributionId: string,
        next: readonly XlsxFormulaCellMove[],
    ): void => {
        const previous = resolved_move_contributions.get(contributionId) ?? [];
        if (previous.length === next.length
            && previous.every((move, index) => move_key(move) === move_key(next[index]))) return;
        const output = formula_moves.slice();
        let needs_canonical_order = false;
        for (const move of previous) {
            const key = move_key(move);
            const active = active_formula_moves.get(key);
            if (active === undefined) continue;
            active.references -= 1;
            if (active.references > 0) continue;
            active_formula_moves.delete(key);
            const index = output.findIndex((candidate) => move_key(candidate) === key);
            if (index >= 0) output.splice(index, 1);
        }
        for (const move of next) {
            const key = move_key(move);
            const active = active_formula_moves.get(key);
            if (active !== undefined) {
                active.references += 1;
                continue;
            }
            if (output.some((candidate) => (candidate.order ?? 0) === (move.order ?? 0))) {
                needs_canonical_order = true;
            }
            active_formula_moves.set(key, { move, references: 1 });
            let low = 0;
            let high = output.length;
            while (low < high) {
                const middle = (low + high) >>> 1;
                if (compare_moves(output[middle], move) <= 0) low = middle + 1;
                else high = middle;
            }
            output.splice(low, 0, move);
        }
        if (next.length === 0) {
            resolved_move_contributions.delete(contributionId);
            move_contribution_ids_by_sheet.get(sheetIndex)?.delete(contributionId);
        } else {
            resolved_move_contributions.set(contributionId, next);
            const ids = move_contribution_ids_by_sheet.get(sheetIndex) ?? new Set<string>();
            ids.add(contributionId);
            move_contribution_ids_by_sheet.set(sheetIndex, ids);
        }
        formula_moves = output;
        if (needs_canonical_order) rebuild_formula_moves_from_contributions();
    };
    const resolved_moves = (
        sheetIndex: number,
        contribution: MoveContribution,
    ): readonly XlsxFormulaCellMove[] => {
        const moves = new Map<string, XlsxFormulaCellMove>();
        const pending_store = pending_stores.get(sheetIndex);
        const pending = pending_store === undefined
            ? undefined
            : pending_move_projections.get(pending_store);
        const source_count = source_row_counts[sheetIndex]
            ?? pending?.appendBasisSourceRowCount;
        const start = source_count === undefined || pending === undefined
            ? undefined
            : source_count - pending.tailRemovalCount;
        const physical_row = (
            identity: RowIdentity | undefined,
            fallback: number,
        ): number | undefined => {
            if (identity === undefined) return fallback;
            if (identity.kind === 'source') return identity.sourceRow;
            const index = pending?.indexById.get(identity.pendingRowId);
            if (index === undefined || start === undefined) return undefined;
            return start + index;
        };
        const add_move = (
            contribution: MoveContribution,
        ): void => {
            const { moved, destinationRow, destinationRowIdentity, destinationColumn }
                = contribution;
            const resolved_destination = physical_row(destinationRowIdentity, destinationRow);
            if (resolved_destination === undefined) return;
            for (const previous of moved.previous ?? []) {
                const source_row = physical_row(
                    previous.sourceRowIdentity,
                    previous.sourceRow,
                );
                const destination_row = physical_row(
                    previous.destinationRowIdentity,
                    previous.destinationRow,
                );
                if (source_row === undefined || destination_row === undefined) continue;
                const move = {
                    order: previous.order,
                    sheetIndex,
                    sourceRow: source_row,
                    sourceColumn: previous.sourceCol,
                    destinationRow: destination_row,
                    destinationColumn: previous.destinationCol,
                };
                moves.set(JSON.stringify(move), move);
            }
            const source_row = physical_row(moved.rowIdentity, moved.row);
            if (source_row === undefined) return;
            const move = {
                order: moved.order,
                sheetIndex,
                sourceRow: source_row,
                sourceColumn: moved.col,
                destinationRow: resolved_destination,
                destinationColumn,
            };
            moves.set(JSON.stringify(move), move);
        };
        add_move(contribution);
        return [...moves.values()];
    };
    const source_contribution_id = (sheetIndex: number, key: string): string =>
        `${sheetIndex}\u0000source\u0000${key}`;
    const pending_contribution_id = (sheetIndex: number, rowId: string): string =>
        `${sheetIndex}\u0000pending\u0000${rowId}`;
    const clear_resolved_moves_for_sheet = (sheetIndex: number): void => {
        for (const id of move_contribution_ids_by_sheet.get(sheetIndex) ?? []) {
            resolved_move_contributions.delete(id);
        }
        move_contribution_ids_by_sheet.delete(sheetIndex);
    };
    const rebuild_formula_moves_from_contributions = (): void => {
        active_formula_moves.clear();
        for (const moves of resolved_move_contributions.values()) {
            for (const move of moves) {
                const key = move_key(move);
                const active = active_formula_moves.get(key);
                if (active === undefined) {
                    active_formula_moves.set(key, { move, references: 1 });
                } else {
                    active.references += 1;
                }
            }
        }
        const canonical = new Map<string, XlsxFormulaCellMove>();
        for (const [sheetIndex, store] of stores) {
            const ordered_keys = [...(source_move_orders.get(store) ?? [])]
                .sort((left, right) => left[1] - right[1]);
            for (const [key] of ordered_keys) {
                for (const move of resolved_move_contributions.get(
                    source_contribution_id(sheetIndex, key),
                ) ?? []) canonical.set(move_key(move), move);
            }
        }
        for (const [sheetIndex, store] of pending_stores) {
            for (const rowId of pending_move_projections.get(store)?.rows.keys() ?? []) {
                for (const move of resolved_move_contributions.get(
                    pending_contribution_id(sheetIndex, rowId),
                ) ?? []) canonical.set(move_key(move), move);
            }
        }
        formula_moves = [...canonical.values()].sort(compare_moves);
    };
    const refresh_formula_moves_for_sheet = (sheetIndex: number, rebuild = true): void => {
        clear_resolved_moves_for_sheet(sheetIndex);
        const ids = new Set<string>();
        const source_store = stores.get(sheetIndex);
        for (const [key, contribution] of source_store === undefined
            ? []
            : source_move_contributions.get(source_store) ?? []) {
            const id = source_contribution_id(sheetIndex, key);
            const moves = resolved_moves(sheetIndex, contribution);
            if (moves.length === 0) continue;
            resolved_move_contributions.set(id, moves);
            ids.add(id);
        }
        const pending_store = pending_stores.get(sheetIndex);
        const pending = pending_store === undefined
            ? undefined
            : pending_move_projections.get(pending_store);
        for (const [rowId, row] of pending?.rows ?? []) {
            const id = pending_contribution_id(sheetIndex, rowId);
            const moves = row.flatMap((contribution) => resolved_moves(sheetIndex, contribution));
            if (moves.length === 0) continue;
            resolved_move_contributions.set(id, moves);
            ids.add(id);
        }
        if (ids.size > 0) move_contribution_ids_by_sheet.set(sheetIndex, ids);
        if (rebuild) rebuild_formula_moves_from_contributions();
    };
    const rebuild_all_formula_move_projections = (): void => {
        source_move_contributions.clear();
        source_move_orders.clear();
        for (const store of stores.values()) {
            source_move_contributions.set(store, source_move_projection(store));
        }
        pending_move_projections.clear();
        for (const store of pending_stores.values()) {
            pending_move_projections.set(store, pending_move_projection(store));
        }
        resolved_move_contributions.clear();
        move_contribution_ids_by_sheet.clear();
        active_formula_moves.clear();
        formula_moves = [];
        for (const sheetIndex of new Set([...stores.keys(), ...pending_stores.keys()])) {
            refresh_formula_moves_for_sheet(sheetIndex, false);
        }
        rebuild_formula_moves_from_contributions();
    };
    const apply_formula_change = (
        sheetIndex: number,
        change: Extract<EditSessionFormulaChange, { kind: 'entry' }>,
    ): void => {
        const previous = change.previous === undefined
            ? undefined
            : calculation_input(change.previous);
        const value = change.value === undefined
            ? undefined
            : calculation_input(change.value);
        if (change.previous !== undefined) {
            formula_value_edit_count -= 1;
            formula_edit_count -= previous?.writesFormula ? 1 : 0;
        }
        if (change.value !== undefined) {
            formula_value_edit_count += 1;
            formula_edit_count += value?.writesFormula ? 1 : 0;
        }
        formula_calculation_revision += 1;
        if ((change.previous === undefined) !== (change.value === undefined)) {
            formula_coordinate_revision += 1;
        }

        if (too_many_formula_edits) {
            if (formula_value_edit_count <= MAX_WORKBOOK_FORMULAS) {
                rebuild_formula_projection();
            }
            return;
        }
        const cell = parse_cell_key(change.key);
        if (!cell) {
            rebuild_formula_projection();
            return;
        }
        const wanted: FormulaCalculationEdit = {
            sheetIndex,
            row: cell.sourceRow,
            column: cell.sourceColumn,
            value: value?.value ?? '',
            writesFormula: value?.writesFormula ?? false,
            ...(value?.runs !== undefined ? { runs: value.runs } : {}),
            ...(value?.formulaAnchors !== undefined ? { formulaAnchors: value.formulaAnchors } : {}),
        };
        const position = formula_edit_position(wanted);
        const existing = formula_edits[position];
        const present = existing !== undefined && compare_formula_edits(existing, wanted) === 0;
        if (change.value === undefined) {
            if (present) {
                const next = formula_edits.slice();
                next.splice(position, 1);
                formula_edits = next;
            }
            return;
        }
        const next = formula_edits.slice();
        if (present) next[position] = wanted;
        else next.splice(position, 0, wanted);
        formula_edits = next;
        if (formula_edits.length > MAX_WORKBOOK_FORMULAS) {
            too_many_formula_edits = true;
            formula_edits = [];
        }
    };
    const watch = (store: EditSessionStore) => {
        if (subscriptions.has(store)) return;
        subscriptions.set(store, store.subscribe((change) => {
            let changed_sheet_index: number | undefined;
            for (const [sheetIndex, candidate] of stores) {
                if (candidate !== store) continue;
                changed_sheet_index = sheetIndex;
                if (change.kind === 'entry') {
                    apply_formula_change(sheetIndex, change);
                }
                break;
            }
            if (change.kind === 'reset') {
                value_edit_order_floor = Math.max(
                    value_edit_order_floor,
                    latest_dirty_value_edit_order(store.snapshot()),
                );
                rebuild_formula_projection();
                source_move_contributions.set(store, source_move_projection(store));
                if (changed_sheet_index !== undefined) {
                    refresh_formula_moves_for_sheet(changed_sheet_index);
                }
            } else if (change.key !== undefined) {
                const entry = store.get(change.key);
                if (changed_sheet_index !== undefined) update_link_root(changed_sheet_index, change.key, entry);
                if (entry !== undefined) {
                    value_edit_order_floor = Math.max(
                        value_edit_order_floor,
                        latest_dirty_value_edit_order([[change.key, entry]]),
                    );
                }
                const cached = source_move_contributions.get(store) ?? new Map();
                const order = source_move_orders.get(store) ?? new Map<string, number>();
                const contribution = source_move_contribution(change.key, entry);
                if (entry === undefined) {
                    cached.delete(change.key);
                    order.delete(change.key);
                } else if (contribution === undefined) {
                    cached.delete(change.key);
                } else {
                    cached.set(change.key, contribution);
                    order.set(
                        change.key,
                        store.insertion_order(change.key) ?? order.size,
                    );
                }
                source_move_contributions.set(store, cached);
                source_move_orders.set(store, order);
                if (changed_sheet_index !== undefined) {
                    replace_resolved_move_contribution(
                        changed_sheet_index,
                        source_contribution_id(changed_sheet_index, change.key),
                        contribution === undefined
                            ? []
                            : resolved_moves(changed_sheet_index, contribution),
                    );
                }
            }
            publish();
        }));
    };
    const unwatch_detached = () => {
        const retained = new Set(stores.values());
        for (const { store } of parked.values()) retained.add(store);
        for (const [store, unsubscribe] of subscriptions) {
            if (retained.has(store)) continue;
            unsubscribe();
            subscriptions.delete(store);
            source_move_contributions.delete(store);
            source_move_orders.delete(store);
        }
    };
    const watch_pending = (store: PendingRowStore) => {
        if (pending_subscriptions.has(store)) return;
        let last_snapshot = store.snapshot();
        pending_subscriptions.set(store, store.subscribe((change) => {
            const previous_snapshot = last_snapshot;
            last_snapshot = store.snapshot();
            // Inserted, deleted or moved rows or columns reshape the sheet a
            // known stored kind's row:col key describes.
            if (pending_layout_differs(previous_snapshot, last_snapshot)) {
                for (const [sheetIndex, candidate] of pending_stores) {
                    if (candidate === store) stores.get(sheetIndex)?.distrust_known_file_sides();
                }
            }
            if (change.kind === 'reset' && only_pending_view_differs(previous_snapshot, last_snapshot)) {
                publish();
                return;
            }
            structural_formula_revision += 1;
            let changed_sheet_index: number | undefined;
            for (const [sheetIndex, candidate] of pending_stores) {
                if (candidate !== store) continue;
                changed_sheet_index = sheetIndex;
                break;
            }
            const rows = change.kind === 'rows'
                ? change.rows
                : pending_rows(store.snapshot());
            for (const row of rows) {
                value_edit_order_floor = Math.max(value_edit_order_floor, row.createdOrder);
                for (const cell of Object.values(row.cells)) {
                    value_edit_order_floor = Math.max(
                        value_edit_order_floor,
                        cell.valueEditOrder ?? 0,
                    );
                }
            }
            if (change.kind === 'reset') {
                rebuild_pending_formula_store(store);
                pending_move_projections.set(store, pending_move_projection(store));
            } else {
                let cached = pending_formula_rows.get(store);
                if (cached === undefined) {
                    cached = new Map();
                    pending_formula_rows.set(store, cached);
                }
                for (const row of change.rows) {
                    const edits = pending_formula_row(store, row.id);
                    if (edits.length === 0) cached.delete(row.id);
                    else cached.set(row.id, edits);
                }
                rebuild_pending_formula_output();
                const current = pending_move_projections.get(store)
                    ?? pending_move_projection(store);
                for (const row of change.rows) {
                    const contributions = pending_row_move_projection(row);
                    current.rows.set(row.id, contributions);
                    if (changed_sheet_index !== undefined) {
                        replace_resolved_move_contribution(
                            changed_sheet_index,
                            pending_contribution_id(changed_sheet_index, row.id),
                            contributions.flatMap((contribution) =>
                                resolved_moves(changed_sheet_index!, contribution)),
                        );
                    }
                }
                pending_move_projections.set(store, current);
            }
            if (change.kind === 'reset' && changed_sheet_index !== undefined) {
                refresh_formula_moves_for_sheet(changed_sheet_index);
            }
            publish();
        }));
    };
    const unwatch_detached_pending = () => {
        const retained = new Set(pending_stores.values());
        for (const { store } of pending_parked.values()) retained.add(store);
        for (const [store, unsubscribe] of pending_subscriptions) {
            if (retained.has(store)) continue;
            unsubscribe();
            pending_subscriptions.delete(store);
            pending_formula_rows.delete(store);
            pending_move_projections.delete(store);
        }
        rebuild_pending_formula_output();
    };

    return {
        subscribe: (listener) => {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        revision: () => revision,
        formula_projection: (next_source_row_counts) => {
            if (next_source_row_counts !== undefined
                && (next_source_row_counts.length !== source_row_counts.length
                    || next_source_row_counts.some((count, index) =>
                        count !== source_row_counts[index]))) {
                const previous = source_row_counts;
                source_row_counts = Object.freeze([...next_source_row_counts]);
                let refreshed = false;
                for (let index = 0; index < Math.max(previous.length, source_row_counts.length); index += 1) {
                    if (previous[index] !== source_row_counts[index]) {
                        refresh_formula_moves_for_sheet(index, false);
                        refreshed = true;
                    }
                }
                if (refreshed) rebuild_formula_moves_from_contributions();
            }
            return ({
            edits: formula_edits,
            links: links ??= [...link_roots.values()],
            linkRevision: link_revision,
            pendingEdits: pending_formula_edits,
            coordinateRevision: formula_coordinate_revision,
            calculationRevision: formula_calculation_revision,
            structuralRevision: structural_formula_revision,
            tooManyEdits: too_many_formula_edits,
            hasFormulaEdits: formula_edit_count > 0,
            moves: formula_moves,
            });
        },
        value_edit_order_floor: () => value_edit_order_floor,
        suspend_known_file_sides: (sheet_index) => stores.get(sheet_index)?.suspend_known_file_sides(),
        forget_known_file_sides: (sheet_index, rows) => {
            if (sheet_index !== undefined) {
                stores.get(sheet_index)?.forget_known_file_sides(rows);
                return;
            }
            for (const store of stores.values()) store.forget_known_file_sides();
            for (const { store } of parked.values()) store.forget_known_file_sides();
        },
        acknowledge_reported_kinds: (pressed_at) => {
            for (const store of stores.values()) store.acknowledge_reported_kinds(current_session_id(), pressed_at);
        },
        drop_restores: () => {
            for (const store of stores.values()) store.drop_restores(current_session_id());
        },
        distrust_known_file_sides: (sheet_index, options) => {
            if (sheet_index !== undefined) {
                stores.get(sheet_index)?.distrust_known_file_sides(options);
                return;
            }
            for (const store of live_stores()) store.distrust_known_file_sides(options);
        },
        for_sheet: (sheet_index) => {
            const existing = stores.get(sheet_index);
            if (existing) return existing;
            const created = create_edit_session_store({
                session_id: current_session_id(),
            }, undefined, known_file_side_budget);
            stores.set(sheet_index, created);
            source_move_contributions.set(created, new Map());
            source_move_orders.set(created, new Map());
            watch(created);
            return created;
        },
        pending_rows_for_sheet: (sheet_index) => {
            const existing = pending_stores.get(sheet_index);
            if (existing) return existing;
            const created = create_pending_row_store({ session_id: current_session_id() });
            pending_stores.set(sheet_index, created);
            pending_move_projections.set(created, {
                rows: new Map(),
                indexById: new Map(),
                appendBasisSourceRowCount: undefined,
                tailRemovalCount: 0,
            });
            watch_pending(created);
            return created;
        },
        reconcile_sheets: (
            previous,
            next,
            retain_removed,
            retain_pending = (_target, store) => has_pending_structural_changes(store.snapshot()),
        ) => {
            const moved = new Map<number, EditSessionStore>();
            const locally_retained_indices = new Set<number>();
            const locally_retained_structural_indices = new Set<number>();
            const retry_publications: Array<{
                target: WorksheetTarget;
                store: EditSessionStore;
            }> = [];
            const next_index_for = worksheet_target_lookup(next);

            for (const [parked_store, entry] of parked) {
                const next_index = next_index_for(entry.target);
                if (next_index === undefined || moved.has(next_index)) {
                    retry_publications.push(entry);
                    continue;
                }
                parked.delete(parked_store);
                moved.set(next_index, entry.store);
                locally_retained_indices.add(next_index);
                retry_publications.push({
                    target: target_for_sheet(next_index, next[next_index]),
                    store: entry.store,
                });
            }
            for (const [previous_index, store] of stores) {
                const previous_sheet = previous[previous_index];
                if (!previous_sheet) continue;
                const target = target_for_sheet(previous_index, previous_sheet);
                const next_index = next_index_for(target);
                if (next_index !== undefined && !moved.has(next_index)) {
                    moved.set(next_index, store);
                    if (retain_removed(target, store)) {
                        locally_retained_indices.add(next_index);
                        retry_publications.push({
                            target: target_for_sheet(next_index, next[next_index]),
                            store,
                        });
                    }
                    continue;
                }
                if (!retain_removed(target, store)) continue;
                const entry = { target, store };
                parked.set(store, entry);
                retry_publications.push(entry);
            }
            stores = moved;
            const parked_pending_before = new Set(pending_parked.keys());
            const moved_pending = new Map<number, PendingRowStore>();
            const retry_structural_publications: Array<{
                target: WorksheetTarget;
                store: PendingRowStore;
            }> = [];
            for (const [parked_store, entry] of pending_parked) {
                const next_index = next_index_for(entry.target);
                if (next_index === undefined || moved_pending.has(next_index)) {
                    if (retain_pending(entry.target, entry.store)) {
                        retry_structural_publications.push(entry);
                    } else {
                        pending_parked.delete(parked_store);
                    }
                    continue;
                }
                pending_parked.delete(parked_store);
                moved_pending.set(next_index, entry.store);
                if (retain_pending(entry.target, entry.store)) {
                    locally_retained_structural_indices.add(next_index);
                    retry_structural_publications.push({
                        target: target_for_sheet(next_index, next[next_index]),
                        store: entry.store,
                    });
                }
            }
            for (const [previous_index, store] of pending_stores) {
                const previous_sheet = previous[previous_index];
                if (!previous_sheet) continue;
                const target = target_for_sheet(previous_index, previous_sheet);
                const next_index = next_index_for(target);
                if (next_index !== undefined && !moved_pending.has(next_index)) {
                    moved_pending.set(next_index, store);
                    if (retain_pending(target, store)) {
                        locally_retained_structural_indices.add(next_index);
                        retry_structural_publications.push({
                            target: target_for_sheet(next_index, next[next_index]),
                            store,
                        });
                    }
                    continue;
                }
                if (!retain_pending(target, store)) continue;
                const entry = { target, store };
                pending_parked.set(store, entry);
                retry_structural_publications.push(entry);
            }
            // A refresh that leaves every worksheet's Pending Changes where
            // they were, such as the one a row height, column width, or
            // highlight change brings, changes nothing a formula reads from them.
            const pending_moved = moved_pending.size !== pending_stores.size
                || [...moved_pending].some(([index, store]) => pending_stores.get(index) !== store)
                || pending_parked.size !== parked_pending_before.size
                || [...pending_parked.keys()].some((store) => !parked_pending_before.has(store));
            pending_stores = moved_pending;
            if (pending_moved) structural_formula_revision += 1;
            unwatch_detached();
            unwatch_detached_pending();
            rebuild_formula_projection();
            rebuild_pending_formula_output();
            rebuild_all_formula_move_projections();
            publish();
            return {
                locallyRetainedIndices: locally_retained_indices,
                locallyRetainedStructuralIndices: locally_retained_structural_indices,
                retryPublications: retry_publications,
                retryStructuralPublications: retry_structural_publications,
            };
        },
        retire_parked: () => {
            parked.clear();
            pending_parked.clear();
            structural_formula_revision += 1;
            unwatch_detached();
            unwatch_detached_pending();
            rebuild_pending_formula_output();
            publish();
        },
        publication_entries: function* (sheets) {
            for (const [sheet_index, store] of stores) {
                const sheet = sheets[sheet_index];
                if (!sheet) continue;
                yield {
                    target: target_for_sheet(sheet_index, sheet),
                    store,
                    parked: false,
                };
            }
            for (const entry of parked.values()) yield { ...entry, parked: true };
        },
        pending_publication_entries: function* (sheets) {
            for (const [sheet_index, store] of pending_stores) {
                const sheet = sheets[sheet_index];
                if (!sheet) continue;
                yield {
                    target: target_for_sheet(sheet_index, sheet),
                    store,
                    parked: false,
                };
            }
            for (const entry of pending_parked.values()) yield { ...entry, parked: true };
        },
        has_dirty_entries: () => {
            for (const store of stores.values()) {
                if (store.size() > 0) return true;
            }
            for (const { store } of parked.values()) {
                if (store.size() > 0) return true;
            }
            for (const store of pending_stores.values()) {
                if (has_pending_structural_changes(store.snapshot())) return true;
            }
            for (const { store } of pending_parked.values()) {
                if (has_pending_structural_changes(store.snapshot())) return true;
            }
            return false;
        },
        collect_dirty_worksheets: (sheets) => {
            const worksheets: EditSessionSaveWorksheet[] = [];
            const unresolved_targets: WorksheetTarget[] = [];
            const parked_targets: WorksheetTarget[] = [];

            const live_indices = new Set([...stores.keys(), ...pending_stores.keys()]);
            for (const sheet_index of live_indices) {
                const store = stores.get(sheet_index);
                const pending_store = pending_stores.get(sheet_index);
                const sheet = sheets[sheet_index];
                if (!sheet) continue;
                const snapshot = store?.snapshot() ?? new Map();
                const structural = pending_store?.snapshot();
                const has_structural = structural !== undefined
                    && has_pending_structural_changes(structural);
                if (snapshot.size === 0 && !has_structural) continue;
                const target = Object.freeze(
                    target_for_sheet(sheet_index, sheet),
                );
                const payload = collect_save_payload(snapshot);
                if (payload.status === 'blocked') {
                    unresolved_targets.push(target);
                    continue;
                }
                worksheets.push(Object.freeze({
                    target,
                    edits: payload.edits,
                    dirtyEdits: payload.dirtyEdits,
                    ...(has_structural ? { structuralChanges: structural } : {}),
                }));
            }
            for (const { target, store } of parked.values()) {
                if (store.size() === 0) continue;
                parked_targets.push(Object.freeze({ ...target }));
            }
            for (const { target, store } of pending_parked.values()) {
                if (!has_pending_structural_changes(store.snapshot())) continue;
                parked_targets.push(Object.freeze({ ...target }));
            }

            if (parked_targets.length > 0) {
                return Object.freeze({
                    status: 'blocked',
                    reason: 'parkedEdits',
                    targets: Object.freeze(parked_targets),
                });
            }
            if (unresolved_targets.length > 0) {
                return Object.freeze({
                    status: 'blocked',
                    reason: 'unresolvedBases',
                    targets: Object.freeze(unresolved_targets),
                });
            }
            worksheets.sort((left, right) =>
                left.target.sheetIndex - right.target.sheetIndex);
            return Object.freeze({
                status: 'ready',
                worksheets: Object.freeze(worksheets),
            });
        },
        replace_document: () => {
            stores.clear();
            parked.clear();
            pending_stores.clear();
            pending_parked.clear();
            structural_formula_revision += 1;
            unwatch_detached();
            unwatch_detached_pending();
            rebuild_pending_formula_output();
            rebuild_formula_projection();
            rebuild_all_formula_move_projections();
            publish();
        },
        stage_discard: (session_id, sheets) => {
            const mutations: StagedMutation[] = [];
            const worksheets: {
                target: WorksheetTarget;
                entries: ReadonlyMap<string, DirtyEntry>;
            }[] = [];
            const structuralWorksheets: Array<{
                target: WorksheetTarget;
                changes: PendingStructuralChanges;
            }> = [];
            // Snapshot and stage in one step per store, so no window exists
            // between reading a map and fixing the state that map came from. A
            // `target` of undefined is a store whose sheet is gone from the
            // workbook: it still has to be emptied — a discard empties everything
            // — but its cells have no identity to be named by in history, so it
            // is staged without being captured.
            const stage = (
                store: EditSessionStore,
                target: WorksheetTarget | undefined,
            ): boolean => {
                const entries = store.snapshot();
                const staged = store.stage_clear(session_id);
                if (staged === undefined) return false;
                mutations.push(staged);
                if (target !== undefined && entries.size > 0) {
                    worksheets.push({ target, entries });
                }
                return true;
            };
            for (const [sheet_index, store] of stores) {
                const sheet = sheets[sheet_index];
                if (!stage(
                    store,
                    sheet === undefined ? undefined : target_for_sheet(sheet_index, sheet),
                )) return undefined;
            }
            for (const { target, store } of parked.values()) {
                if (!stage(store, target)) return undefined;
            }
            const stage_pending = (
                store: PendingRowStore,
                target: WorksheetTarget | undefined,
            ): boolean => {
                const changes = store.snapshot();
                const staged = store.stage_clear(session_id);
                if (staged === undefined) return false;
                mutations.push(staged);
                if (target !== undefined && has_pending_structural_changes(changes)) {
                    structuralWorksheets.push({ target, changes });
                }
                return true;
            };
            for (const [sheet_index, store] of pending_stores) {
                const sheet = sheets[sheet_index];
                if (!stage_pending(
                    store,
                    sheet === undefined ? undefined : target_for_sheet(sheet_index, sheet),
                )) return undefined;
            }
            for (const { target, store } of pending_parked.values()) {
                if (!stage_pending(store, target)) return undefined;
            }
            return {
                mutations,
                worksheets,
                ...(structuralWorksheets.length > 0 ? { structuralWorksheets } : {}),
            };
        },
        clear_all: (session_id) => {
            for (const store of stores.values()) store.clear(session_id);
            for (const { store } of parked.values()) store.clear(session_id);
            for (const store of pending_stores.values()) store.clear(session_id);
            for (const { store } of pending_parked.values()) store.clear(session_id);
        },
        entries: () => stores.entries(),
        pending_entries: () => pending_stores.entries(),
        adopt_session: () => {
            // Unconditional: the store's adopt_session is a bare stamp
            // assignment with no notification, so there is nothing to save by
            // skipping a store already on the current session.
            const session_id = current_session_id();
            for (const store of stores.values()) store.adopt_session(session_id);
            for (const { store } of parked.values()) store.adopt_session(session_id);
            for (const store of pending_stores.values()) store.adopt_session(session_id);
            for (const { store } of pending_parked.values()) store.adopt_session(session_id);
        },
    };
}
