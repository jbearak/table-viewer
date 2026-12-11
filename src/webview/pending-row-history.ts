/**
 * Pure compare-and-swap planning for session-owned structural history: the
 * append arms (`rowAppend`, `tailRemoval`, `pendingRows`) and the layout arms
 * (`rowLayout`, `columnLayout`). Each arm checks that the worksheet's
 * structural store still holds what the recorded side expects, then plans the
 * other side; nothing here mutates a store.
 */

import {
    has_live_layout_change,
    own_pending_structural_changes,
    type PendingAppendedRow,
    type PendingColumn,
    type PendingStructuralChanges,
    type PendingTailRemoval,
    pending_rows,
} from '../pending-changes';
import { worksheet_target_key, type WorksheetTarget } from '../types';
import {
    canonical_column_layout,
    canonical_row_layout,
    type ColumnLayout,
    type RowLayout,
} from '../worksheet-layout';
import type { HistoryDirection } from './history-cell-state-model';
import {
    action_replay_changes,
    is_structural_history_change,
    type HistoryAction,
    type HistoryChange,
    type LayoutHistoryChange,
    type PendingEntryTransition,
} from './history-stack-model';

export interface PendingRowHistoryPlan {
    readonly worksheet: WorksheetTarget;
    readonly expected: PendingStructuralChanges;
    readonly next: PendingStructuralChanges;
}

export type PendingRowHistoryPlanResult =
    | { readonly kind: 'plan'; readonly plans: readonly PendingRowHistoryPlan[] }
    | { readonly kind: 'not-structural' }
    | { readonly kind: 'refused'; readonly reason: 'unavailable' | 'conflict' };

/** Cancel selected removals while preserving the invariant that the rest is a suffix. */
export function tail_removals_after_cancellation(
    removals: readonly PendingTailRemoval[],
    selected_ids: ReadonlySet<string>,
): readonly PendingTailRemoval[] | undefined {
    const selected = removals.filter((removal) => selected_ids.has(removal.appendHistoryId));
    if (selected.length === 0) return undefined;
    const restore_through = Math.max(...selected.map((removal) => removal.sourceRow));
    return removals.filter((removal) => removal.sourceRow > restore_through);
}

function equal(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * A Pending Column's width is view state, like a source column's: a resize
 * records no history. Replay compares columns without it, and a column the
 * replay keeps keeps the width it has now.
 */
function without_column_width(column: PendingColumn): PendingColumn {
    if (column.viewerWidth === undefined) return column;
    const { viewerWidth: _width, ...rest } = column;
    return rest;
}

function with_current_width(column: PendingColumn, current: PendingColumn | undefined): PendingColumn {
    // A column the replay brings back has no current width: it keeps its own.
    if (current === undefined) return column;
    const width = current.viewerWidth;
    if (width === column.viewerWidth) return column;
    const rest = without_column_width(column);
    return width === undefined ? rest : { ...rest, viewerWidth: width };
}

function without_column_widths(changes: PendingStructuralChanges): PendingStructuralChanges {
    if (!(changes.pendingColumns ?? []).some((column) => column.viewerWidth !== undefined)) return changes;
    return { ...changes, pendingColumns: changes.pendingColumns!.map(without_column_width) };
}

/**
 * A Pending Row's height is view state in the same way: a drag of its border
 * is stored on the row and records no history. Replay compares rows without
 * it, and a row the replay keeps keeps the height it has now.
 */
function without_row_height(row: PendingAppendedRow): PendingAppendedRow {
    if (row.viewerRowHeight === undefined) return row;
    const { viewerRowHeight: _height, ...rest } = row;
    return rest;
}

function with_current_height(
    row: PendingAppendedRow,
    current: PendingAppendedRow | undefined,
): PendingAppendedRow {
    // A row the replay brings back has no current height: it keeps its own.
    if (current === undefined) return row;
    const height = current.viewerRowHeight;
    if (height === row.viewerRowHeight) return row;
    const rest = without_row_height(row);
    return height === undefined ? rest : { ...rest, viewerRowHeight: height };
}

function without_row_heights(changes: PendingStructuralChanges): PendingStructuralChanges {
    const rows = pending_rows(changes);
    if (!rows.some((row) => row.viewerRowHeight !== undefined)) return changes;
    return { ...changes, appendedRows: rows.map(without_row_height) };
}

/**
 * A whole-slot snapshot as replay compares it: without column widths and row
 * heights (view state) and without the append basis. The basis is the host's
 * record of what it admitted, a high-water count and a schema fingerprint, not
 * something the user changed; the host fills in the value a replay installs,
 * so a recorded one that has since been advanced is not a difference.
 */
function comparable_snapshot(changes: PendingStructuralChanges): PendingStructuralChanges {
    const { appendBasis: _basis, ...rest } = without_row_heights(without_column_widths(changes));
    return rest;
}

/**
 * `desired` with every Pending Column `current` also holds at its current
 * width, and every Pending Row at its current height.
 */
function with_current_sizes(
    desired: PendingStructuralChanges,
    current: PendingStructuralChanges,
): PendingStructuralChanges {
    const rows_now = new Map(pending_rows(current).map((row) => [row.id, row]));
    const desired_rows = pending_rows(desired);
    const rows = desired_rows.map((row) => with_current_height(row, rows_now.get(row.id)));
    const sized: PendingStructuralChanges = rows.some((row, index) => row !== desired_rows[index])
        ? { ...desired, appendedRows: rows }
        : desired;
    if (sized.pendingColumns === undefined) return sized;
    const now = new Map((current.pendingColumns ?? []).map((column) => [column.id, column]));
    return {
        ...sized,
        pendingColumns: sized.pendingColumns.map((column) => with_current_width(column, now.get(column.id))),
    };
}

const structural = is_structural_history_change;

function layout_json(layout: RowLayout | ColumnLayout | null | undefined, axis: 'rows' | 'columns'): string {
    if (layout === null || layout === undefined) return 'null';
    return JSON.stringify(axis === 'rows'
        ? canonical_row_layout(layout as RowLayout)
        : canonical_column_layout(layout as ColumnLayout));
}

/**
 * Swap entries by ID: every transition's expected side must be what `current`
 * holds now (absent for null), and its desired side replaces it. Untouched
 * entries keep their place; new ones are placed by `createdOrder`, which is the
 * stored order of Pending Rows.
 */
function swap_entries<T extends { readonly id: string; readonly createdOrder: number }>(
    current: readonly T[],
    transitions: readonly PendingEntryTransition<T>[],
    direction: HistoryDirection,
    view: {
        readonly comparable: (entry: T) => T;
        readonly keep: (desired: T, now: T) => T;
    } = { comparable: (entry) => entry, keep: (desired) => desired },
): T[] | undefined {
    const by_id = new Map(current.map((entry, index) => [entry.id, index]));
    const replaced = new Map<string, T | null>();
    for (const transition of transitions) {
        const expected = direction === 'undo' ? transition.after : transition.before;
        const index = by_id.get(transition.id);
        const now = index === undefined ? null : current[index];
        if (!equal(
            now === null ? null : view.comparable(now),
            expected === null ? null : view.comparable(expected),
        )) return undefined;
        const desired = direction === 'undo' ? transition.before : transition.after;
        replaced.set(transition.id, desired === null || now === null ? desired : view.keep(desired, now));
    }
    const out: T[] = [];
    for (const entry of current) {
        if (!replaced.has(entry.id)) {
            out.push(entry);
            continue;
        }
        const desired = replaced.get(entry.id)!;
        if (desired !== null) out.push(desired);
        replaced.delete(entry.id);
    }
    for (const desired of replaced.values()) {
        if (desired === null) continue;
        const at = out.findIndex((entry) => entry.createdOrder > desired.createdOrder);
        out.splice(at < 0 ? out.length : at, 0, desired);
    }
    return out;
}

/** Plan one layout arm against `current`, or undefined on a compare-and-swap conflict. */
function with_layout_change(
    current: PendingStructuralChanges,
    change: LayoutHistoryChange,
    direction: HistoryDirection,
): PendingStructuralChanges | undefined {
    const { delta } = change;
    const axis = change.kind === 'rowLayout' ? 'rows' : 'columns';
    const expected_layout = direction === 'undo' ? delta.after : delta.before;
    const desired_layout = direction === 'undo' ? delta.before : delta.after;
    const current_layout = axis === 'rows' ? current.rowLayout : current.columnLayout;
    if (layout_json(current_layout, axis) !== layout_json(expected_layout, axis)) return undefined;
    const rows = swap_entries<PendingAppendedRow>(pending_rows(current), delta.pendingRows, direction, {
        comparable: without_row_height,
        keep: with_current_height,
    });
    const columns = swap_entries<PendingColumn>(current.pendingColumns ?? [], delta.pendingColumns, direction, {
        comparable: without_column_width,
        keep: with_current_width,
    });
    if (rows === undefined || columns === undefined) return undefined;
    const basis = <T>(
        transition: { readonly before: T | null; readonly after: T | null } | undefined,
        now: T | undefined,
    ): { ok: true; value: T | undefined } | { ok: false } => {
        if (transition === undefined) return { ok: true, value: now };
        const expected = direction === 'undo' ? transition.after : transition.before;
        if (!equal(now ?? null, expected)) return { ok: false };
        const desired = direction === 'undo' ? transition.before : transition.after;
        return { ok: true, value: desired ?? undefined };
    };
    // An append basis is the host's: its presence follows the recorded side,
    // and the host fills in the value. Only the Structural Basis is compared.
    const append_basis = delta.appendBasis === undefined
        ? current.appendBasis
        : (direction === 'undo' ? delta.appendBasis.before : delta.appendBasis.after) ?? undefined;
    const structural_basis = basis(delta.structuralBasis, current.structuralBasis);
    if (!structural_basis.ok) return undefined;
    const templates = new Map(current.formatTemplates.map((template) => [template.id, template]));
    for (const template of delta.formatTemplates) {
        if (!templates.has(template.id)) templates.set(template.id, template);
    }
    const used = new Set(rows.map((row) => row.formatTemplateId));
    const row_ids = new Set(rows.map((row) => row.id));
    const rowLayout = axis === 'rows' ? (desired_layout ?? undefined) as RowLayout | undefined : current.rowLayout;
    const columnLayout = axis === 'columns'
        ? (desired_layout ?? undefined) as ColumnLayout | undefined
        : current.columnLayout;
    const live_layout = has_live_layout_change({ rowLayout, columnLayout });
    // Conflicts name live rows only; the host derives them afresh after replay.
    // A worksheet-level conflict (`structuralBasisChanged`,
    // `unsupportedStructure`) names none; it stays while a live layout change
    // remains, the host's replay rule.
    const conflicts = current.conflicts.flatMap((conflict) => {
        if (conflict.reason === 'structuralBasisChanged' || conflict.reason === 'unsupportedStructure') {
            return live_layout ? [conflict] : [];
        }
        const pendingRowIds = conflict.pendingRowIds.filter((id) => row_ids.has(id));
        const formulaCells = conflict.formulaCells?.filter((cell) =>
            cell.rowIdentity.kind !== 'pending' || row_ids.has(cell.rowIdentity.pendingRowId));
        if (pendingRowIds.length === conflict.pendingRowIds.length
            && formulaCells?.length === conflict.formulaCells?.length) return [conflict];
        if (pendingRowIds.length === 0 && conflict.tailRemovalIds.length === 0
            && (formulaCells?.length ?? 0) === 0) return [];
        return [{ ...conflict, pendingRowIds, ...(formulaCells === undefined ? {} : { formulaCells }) }];
    });
    const { rowLayout: _rows, columnLayout: _columns, pendingColumns: _pending, structuralBasis: _basis,
        appendBasis: _append, ...rest } = current;
    try {
        return own_pending_structural_changes({
            ...rest,
            formatTemplates: [...templates.values()].filter((template) => used.has(template.id)),
            appendedRows: rows,
            conflicts,
            ...(append_basis === undefined ? {} : { appendBasis: append_basis }),
            ...(rowLayout === undefined ? {} : { rowLayout }),
            ...(columnLayout === undefined ? {} : { columnLayout }),
            ...(columns.length === 0 ? {} : { pendingColumns: columns }),
            ...(structural_basis.value === undefined ? {} : { structuralBasis: structural_basis.value }),
        });
    } catch {
        return undefined;
    }
}

/**
 * Appended rows and tail removals being replayed, edited in place.
 *
 * A paste can append up to 10,000 rows, and each row is its own change (a tail
 * removal once saved). Rebuilding and validating the whole worksheet's changes
 * for every row made undoing such a paste quadratic, so consecutive row and
 * removal changes edit this working copy and the result is validated once,
 * when a layout change or the end of the plan needs it.
 */
interface WorkingRows {
    readonly rows: PendingAppendedRow[];
    readonly row_ids: Set<string>;
    readonly templates: Map<string, PendingStructuralChanges['formatTemplates'][number]>;
    /** How many working rows use each template. */
    readonly template_uses: Map<string, number>;
    readonly removals: PendingTailRemoval[];
    readonly removal_ids: Set<string>;
}

function working_rows(changes: PendingStructuralChanges): WorkingRows {
    const rows = [...pending_rows(changes)];
    const removals = [...changes.tailRemovals];
    const template_uses = new Map<string, number>();
    for (const row of rows) {
        template_uses.set(row.formatTemplateId, (template_uses.get(row.formatTemplateId) ?? 0) + 1);
    }
    return {
        rows,
        row_ids: new Set(rows.map((row) => row.id)),
        templates: new Map(changes.formatTemplates.map((template) => [template.id, template])),
        template_uses,
        removals,
        removal_ids: new Set(removals.map((removal) => removal.appendHistoryId)),
    };
}

/** Where an entry sits in a working list; replay mostly touches the tail. */
function working_index<T>(
    entries: readonly T[],
    ids: ReadonlySet<string>,
    id: string,
    id_of: (entry: T) => string,
): number {
    if (!ids.has(id)) return -1;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
        if (id_of(entries[index]) === id) return index;
    }
    return -1;
}

function row_id(row: PendingAppendedRow): string {
    return row.id;
}

function removal_id(removal: PendingTailRemoval): string {
    return removal.appendHistoryId;
}

/**
 * Put `row` at `index` in the working copy, or false when the index is out of
 * range or the row's template is unknown. Templates no row uses are dropped at
 * each step, so one that goes unused and comes back moves to the end, as it
 * did when every step was validated on its own.
 */
function with_row(
    working: WorkingRows,
    row: PendingAppendedRow | null,
    pending_row_id: string,
    index: number | null,
    templates: Extract<HistoryChange, { kind: 'rowAppend' }>['delta']['formatTemplates'],
): boolean {
    const { rows } = working;
    const current_index = working_index(rows, working.row_ids, pending_row_id, row_id);
    const uses = working.template_uses;
    const release = (template_id: string): void => {
        const count = (uses.get(template_id) ?? 0) - 1;
        if (count > 0) {
            uses.set(template_id, count);
            return;
        }
        uses.delete(template_id);
        working.templates.delete(template_id);
    };
    // Released after the new row is counted, so a row replaced in place keeps
    // its template where it is.
    const replaced_template = current_index >= 0 ? rows[current_index].formatTemplateId : undefined;
    if (current_index >= 0) {
        rows.splice(current_index, 1);
        working.row_ids.delete(pending_row_id);
    }
    if (row !== null) {
        const resolved_index = index ?? (() => {
            const next = rows.findIndex(
                (candidate) => candidate.createdOrder > row.createdOrder,
            );
            return next < 0 ? rows.length : next;
        })();
        if (resolved_index < 0 || resolved_index > rows.length) return false;
        rows.splice(resolved_index, 0, row);
        working.row_ids.add(row.id);
        uses.set(row.formatTemplateId, (uses.get(row.formatTemplateId) ?? 0) + 1);
    }
    if (replaced_template !== undefined) release(replaced_template);
    for (const template of templates) {
        if (uses.has(template.id)) working.templates.set(template.id, template);
    }
    return row === null || working.templates.has(row.formatTemplateId);
}

/** Put `removal` at `index` in the working copy, or false when the index is out of range. */
function with_removal(
    working: WorkingRows,
    removal: PendingTailRemoval | null,
    append_history_id: string,
    index: number | null,
): boolean {
    const { removals } = working;
    const current_index = working_index(removals, working.removal_ids, append_history_id, removal_id);
    if (current_index >= 0) {
        removals.splice(current_index, 1);
        working.removal_ids.delete(append_history_id);
    }
    if (removal !== null) {
        // Removals are kept in source order, and a saved paste's arrive in it.
        const last = removals[removals.length - 1];
        const resolved_index = index ?? (() => {
            if (last === undefined || last.sourceRow <= removal.sourceRow) return removals.length;
            const next = removals.findIndex(
                (candidate) => candidate.sourceRow > removal.sourceRow,
            );
            return next < 0 ? removals.length : next;
        })();
        if (resolved_index < 0 || resolved_index > removals.length) return false;
        removals.splice(resolved_index, 0, removal);
        working.removal_ids.add(removal.appendHistoryId);
    }
    return true;
}

/** The validated changes a working copy describes, or undefined when they are invalid. */
function settle_working_rows(
    changes: PendingStructuralChanges,
    working: WorkingRows,
): PendingStructuralChanges | undefined {
    try {
        return own_pending_structural_changes({
            ...changes,
            appendedRows: working.rows,
            formatTemplates: [...working.templates.values()].filter(
                (template) => working.template_uses.has(template.id),
            ),
            tailRemovals: working.removals,
        });
    } catch {
        return undefined;
    }
}

/** Plan the structural arm of an action without mutating any worksheet store. */
export function plan_pending_row_history_replay(
    action: HistoryAction,
    direction: HistoryDirection,
    read: (worksheet: WorksheetTarget) => PendingStructuralChanges | undefined,
): PendingRowHistoryPlanResult {
    if (!action.changes.some(structural)) {
        return { kind: 'not-structural' };
    }
    const states = new Map<string, {
        worksheet: WorksheetTarget;
        expected: PendingStructuralChanges;
        current: PendingStructuralChanges;
        working?: WorkingRows;
    }>();
    // Fold a run of row changes back into `current`; false when it is invalid.
    const settle = (state: { current: PendingStructuralChanges; working?: WorkingRows }): boolean => {
        if (state.working === undefined) return true;
        const next = settle_working_rows(state.current, state.working);
        state.working = undefined;
        if (next === undefined) return false;
        state.current = next;
        return true;
    };
    for (const change of action_replay_changes(action, direction)) {
        if (!structural(change)) continue;
        const key = worksheet_target_key(change.delta.worksheet);
        let state = states.get(key);
        if (state === undefined) {
            const current = read(change.delta.worksheet);
            if (current === undefined) return { kind: 'refused', reason: 'unavailable' };
            state = { worksheet: change.delta.worksheet, expected: current, current };
            states.set(key, state);
        }
        if (change.kind !== 'rowAppend' && change.kind !== 'tailRemoval' && !settle(state)) {
            return { kind: 'refused', reason: 'conflict' };
        }
        if (change.kind === 'rowAppend') {
            const expected = direction === 'undo' ? change.delta.after : change.delta.before;
            const desired = direction === 'undo' ? change.delta.before : change.delta.after;
            const expected_index = direction === 'undo'
                ? change.delta.afterIndex
                : change.delta.beforeIndex;
            const desired_index = direction === 'undo'
                ? change.delta.beforeIndex
                : change.delta.afterIndex;
            state.working ??= working_rows(state.current);
            const working = state.working;
            const index = working_index(
                working.rows,
                working.row_ids,
                change.delta.pendingRowId,
                row_id,
            );
            const current = index < 0 ? null : working.rows[index];
            if (
                !equal(
                    current === null ? null : without_row_height(current),
                    expected === null ? null : without_row_height(expected),
                )
                || (expected_index !== null && (index < 0 ? null : index) !== expected_index)
            ) {
                return { kind: 'refused', reason: 'conflict' };
            }
            if (!with_row(
                working,
                desired === null || current === null ? desired : with_current_height(desired, current),
                change.delta.pendingRowId,
                desired_index,
                change.delta.formatTemplates,
            )) return { kind: 'refused', reason: 'conflict' };
            continue;
        }
        if (change.kind === 'rowLayout' || change.kind === 'columnLayout') {
            const next = with_layout_change(state.current, change, direction);
            if (next === undefined) return { kind: 'refused', reason: 'conflict' };
            state.current = next;
            continue;
        }
        if (change.kind === 'pendingRows') {
            const expected = direction === 'undo' ? change.delta.after : change.delta.before;
            const desired = direction === 'undo' ? change.delta.before : change.delta.after;
            if (!equal(comparable_snapshot(state.current), comparable_snapshot(expected))) {
                return { kind: 'refused', reason: 'conflict' };
            }
            state.current = with_current_sizes(desired, state.current);
            continue;
        }
        const expected = direction === 'undo' ? change.delta.after : change.delta.before;
        const desired = direction === 'undo' ? change.delta.before : change.delta.after;
        const expected_index = direction === 'undo'
            ? change.delta.afterIndex
            : change.delta.beforeIndex;
        const desired_index = direction === 'undo'
            ? change.delta.beforeIndex
            : change.delta.afterIndex;
        state.working ??= working_rows(state.current);
        const working = state.working;
        const index = working_index(
            working.removals,
            working.removal_ids,
            change.delta.appendHistoryId,
            removal_id,
        );
        const current = index < 0 ? null : working.removals[index];
        if (
            !equal(current, expected)
            || (
                expected !== null
                && expected_index !== null
                && (index < 0 ? null : index) !== expected_index
            )
        ) {
            return { kind: 'refused', reason: 'conflict' };
        }
        if (!with_removal(
            working,
            desired,
            change.delta.appendHistoryId,
            desired_index,
        )) return { kind: 'refused', reason: 'conflict' };
    }
    for (const state of states.values()) {
        if (!settle(state)) return { kind: 'refused', reason: 'conflict' };
    }
    return {
        kind: 'plan',
        plans: [...states.values()].map(({ worksheet, expected, current }) => ({
            worksheet,
            expected,
            next: current,
        })),
    };
}
