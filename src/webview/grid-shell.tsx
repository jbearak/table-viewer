import { cell_key, parse_cell_key } from '../cell-key';
import React, {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type MutableRefObject,
} from 'react';
import { flushSync } from 'react-dom';
import {
    CompactSelection,
    DataEditor,
    GridCellKind,
    type CellClickedEventArgs,
    type CellEditSource,
    type DataEditorRef,
    type DrawHeaderCallback,
    type EditListItem,
    type GridCell,
    type GridColumn,
    type HeaderClickedEventArgs,
    type GridKeyEventArgs,
    type GridMouseEventArgs,
    type GridSelection,
    type Item,
    type PasteId,
    type ProvideEditorCallback,
    type Rectangle,
    direction,
    getDefaultTheme,
    getEmHeight,
    splitMultiLineText,
} from './glide-data-grid';
import type { RenderedCell, SheetMeta } from '../data-source/interface';
import {
    EMPTY_TRANSFORM,
    dirty_entry_value_dimension_present,
    latest_dirty_value_edit_order,
    type CellHighlightColor,
    type CellHighlightMutation,
    type CellHighlightSelection,
    type CsvDirtyEntry,
    type CsvDirtyMap,
    type CsvObservedFileBase,
    type CsvSaveLifecycle,
    type CsvSaveOperation,
    type DisplayRowInterval,
    MAX_PERSISTED_ROW_HEIGHTS,
    type MovedCellFormat,
    type ClonedCellOrigin,
    clone_wins,
    resolve_copy_clone,
    without_clone_content,
    type HostMessage,
    type MergeRange,
    type ScrollPosition,
    type SheetCellHighlightState,
    type SheetTransformState,
    type SortDirection,
    type SourceRowHeightRun,
    type WorksheetTarget,
    type WorksheetPendingChanges,
} from '../types';
import {
    column_insert_anchor_is_live,
    column_insert_created_order,
    column_move_announcement,
    column_move_block_refusal,
    column_move_item_model,
    default_pending_column_names,
    INSERT_COLUMN_CANCELED_MESSAGE,
    moved_block_display_columns,
    PENDING_COLUMN_HIDE_MESSAGE,
    PENDING_COLUMN_TRANSFORM_MESSAGE,
    RENAME_ONLY_NEW_COLUMNS_MESSAGE,
    SHORTENED_HEADER_COPY_MESSAGE,
    SHORTENED_HEADER_RENAME_MESSAGE,
    nearest_live_column,
    pending_column_format,
    pending_column_rename_names,
    plan_column_delete,
    plan_column_insert,
    plan_column_move,
    plan_column_restore,
    plan_pending_column_cells,
    pending_column_cells_change,
    plan_pending_column_highlights,
    plan_pending_column_update,
    resolve_column_move_drop,
    resolve_column_structure_selection,
    type ColumnStructureSelection,
    type PendingColumnCellEdit,
    type PendingColumnHighlightEdit,
} from './column-structure-model';
import {
    column_projections_equal,
    create_layout_column_projection,
    with_column_layout,
    type ColumnProjection,
    type ProjectedColumn,
} from './column-projection';
import {
    build_layout_grid_columns,
    clamp_column_width,
    column_letter,
    LAST_COLUMN_RESIZE_GUTTER_PX,
    MAX_AUTO_FIT_COLUMN_WIDTH_PX,
    MAX_COLUMN_WIDTH_PX,
} from './grid-model';
import { ContextMenu } from './context-menu';
import {
    cell_context_menu_items,
    has_distinct_copy_selection,
} from './cell-context-menu';
import {
    ColumnContextMenu,
    header_column_can_be_renamed,
    MultiColumnContextMenu,
} from './column-context-menu';
import {
    grid_selection_contains_column,
    header_drag_columns,
    header_drag_state_for_selection,
    selected_display_columns,
    selected_source_columns,
    type HeaderDragState,
} from './column-selection-model';
import { row_context_menu_items } from './row-context-menu';
import {
    structure_menu_items,
    type StructureGestures,
    type StructureMenuItems,
    type StructureMenuState,
    type StructureMenuTarget,
} from './structure-menu';
import { use_row_marker_selection } from './use-row-marker-selection';
import { draw_sort_glyphs, header_sort_metadata } from './header-sort-glyph';
import {
    append_sort,
    is_editable_target,
    replace_sort,
    transform_shortcut,
} from './transform-ui-model';
import {
    copied_cell_text,
    copied_literal,
    format_selection_tsv,
    copy_truncation_message,
    DEFAULT_MAX_COPY_SOURCE_BYTES,
    display_row_indices,
    copy_html_over_budget,
    max_copy_rows_for_columns,
    tsv_line_bytes,
} from './grid-copy-model';
import {
    resolve_nav,
    is_copy_key,
    is_edit_key,
    move_sequential_cell,
    sequential_append_target_column,
} from './grid-nav-model';
import { move_active_cell } from './selection';
import { MergeIndex } from './merge-index';
import {
    build_grid_cell,
    build_merge_anchor_cell,
    cell_allows_wrapping,
    displayed_text,
    formula_result_matches_persisted,
    rich_cell_display_data,
    type CellEditOverlay,
} from './cell-renderer';

let last_value_edit_order = 0;
function next_value_edit_order(after_order = 0): number {
    const clock = Date.now() * 1_000;
    const next = Math.max(clock, last_value_edit_order + 1, after_order + 1);
    if (!Number.isSafeInteger(next)) {
        throw new RangeError('Pending edit order exceeds the safe integer range');
    }
    last_value_edit_order = next;
    return last_value_edit_order;
}
import {
    is_rich_text_cell,
    rich_cell_fit,
    rich_text_cell_renderer,
} from './rich-text-cell-renderer';
import {
    fit_row_height,
    lines_to_last_visible,
    source_height_runs,
    type FittedSourceRow,
    type MeasuredCell,
} from './fit-row-model';
import { row_fit_targets, rows_hold_fit_target } from './row-fit-targets';
import { parse_http_external_url } from '../external-url';
import type { CellHyperlink } from '../cell-content';
import { capture_cut_links, replay_grid_links, visible_link } from './cut-links';
import { HyperlinkDialog, type HyperlinkDialogHandle } from './hyperlink-dialog';
import { RenameColumnDialog } from './rename-column-dialog';
import { committed_column_name, vacated_column_names } from '../column-name';
import {
    CELL_TOOLTIP_SHOW_DELAY_MS,
    cell_tooltip_content,
    cell_tooltip_position,
    link_open_hint,
    rich_text_overflows_cell,
    clamp_tooltip_text,
    text_overflows_cell,
} from './cell-overflow-model';
import { header_tooltip_size, header_tooltip_text } from './header-tooltip';
import { browserIsOSX } from './glide-data-grid/common/browser-detect.js';
import { count_lines, editor_cell_text, has_line_break } from './line-breaks';
import {
    cut_formatting_removals,
    cut_move_origin,
    moved_cell_format,
    use_editing,
    without_move_content,
    type CellValueEdit,
    type DirtyEntry,
    type HistoryCaptureOptions,
} from './use-editing';
import type { HistoryStore } from './history-store';
import type { HistoryChange } from './history-stack-model';
import { tail_removals_after_cancellation } from './pending-row-history';
import { commit_staged_transaction, type StagedMutation } from './staged-mutation';
import {
    cell_edit_base,
    cell_edit_text,
    cell_whole_style,
    dirty_value_edit_text,
    literal_equals_intent,
    parse_committed_edit,
    parse_cell_edit,
    type EditSyntax,
    type EqualsIntent,
    type ParsedCellEdit,
} from '../cell-edit-model';
import { cell_date_serial, format_xlsx_edit_preview, type XlsxNumberFormat } from '../spreadsheet-format';
import { get_raw_cell_text } from '../cell-display';
import { clone_clipboard_text_literal, clone_fallback_entry } from '../clone-fallback';
import { MAX_SHEET_ROWS } from '../spreadsheet-safety';
import { recordTextCopy, type TextCopyRow } from './glide-data-grid/data-editor/copy-paste';
import type { CopyClone } from './glide-data-grid/internal/data-grid/data-grid-types';
import { chain_leaves_cells, type OwnSaveTransitions } from './own-save-transitions';
import { joinSelectionRanges } from './glide-data-grid/data-editor/data-editor-fns';
import {
    xlsx_edit_writes_formula,
    xlsx_runs_require_inline_string,
    xlsx_number_read_back,
} from '../xlsx-cell-value';
import { UNKNOWN_XLSX_FORMULA_RESULT, type XlsxFormulaCellMove } from '../xlsx-formula';
import type { GridFormulaImpact } from './formula-grid-impact';
import {
    create_edit_session_store,
    type EditSessionStore,
} from './edit-session-store';
import {
    csv_save_operations_equal,
    is_valid_csv_save_lifecycle,
    remove_operation_owned_pending_edits,
    resolve_csv_save_hydration,
    save_lifecycle_correlation,
    save_operation_worksheet,
    terminal_csv_save_settles_operation,
} from './csv-save-lifecycle';
import {
    canvas_font,
    fit_column_width,
    fit_column_widths,
    measurable_from_rendered,
    type MeasurableCell,
} from './fit-column-model';
import { CsvCellEditor, type CsvCellEditorProps } from './csv-cell-editor';
import {
    EditorRetypeHistory,
    hold_key,
    hold_typing,
    type EditorCommitNavigation,
    type EditorKeyEvent,
    type HeldTyping,
} from './csv-cell-editor-model';
import {
    RowResizeOverlay,
    type RowResizeOverlayHandle,
} from './row-resize-overlay';
import { AppendDock } from './append-dock';
import {
    AppendComposer,
    EMPTY_APPEND_COMPOSER_DRAFT,
    type AppendComposerDraft,
    type ComposerColumnKey,
} from './append-composer';
import { row_boundary_hit } from './row-resize-model';
import { read_overlay_editor_value } from './live-editor';

type LiveEdit = {
    value: string;
    original: string;
    equalsIntent?: EqualsIntent;
} & (
    | { kind: 'source'; key: string }
    | { kind: 'pending'; pendingRowId: string; sourceColumn: number }
    | { kind: 'pendingColumn'; pendingColumnId: string; rowKey: string }
);

function live_edit_changed(live: LiveEdit): boolean {
    return live.value !== live.original
        || (live.equalsIntent === 'retyped' && xlsx_edit_writes_formula(live.value, undefined));
}

interface PendingColumnTextEdit {
    readonly pendingColumnId: string;
    readonly rowKey: string;
    readonly text: string;
    readonly literal?: true | 'string';
    readonly equalsIntent?: EqualsIntent;
}

import {
    changed_highlight_keys,
    changed_tint_keys,
    source_key_damage,
} from './grid-repaint-model';
import { expand_glide_selection } from './selection-glide';
import {
    find_matcher,
    MAX_REPAGE_RETRIES,
    scan_for_match,
    type FindChunk,
    type FindDirection,
    type FindPosition,
    type FindScanResult,
} from './find-model';
import {
    grid_selection_contains_cell,
    highlight_selection_may_have_renderable_highlight,
    highlight_selection_from_grid,
    merge_display_row_intervals,
    selected_display_row_intervals,
} from './highlight-selection-model';
import { highlight_rgba, history_flash_rgba } from './highlight-theme';
import {
    HISTORY_FLASH_DURATION_MS,
    begin_history_flash,
    history_flash_covers,
    history_flash_damage,
    resolve_history_focus,
    type HistoryFlash,
    type HistoryFocusOutcome,
    type PendingHistoryFocus,
} from './history-focus-model';
import {
    clamp_row_height,
    default_row_height_for_font,
    line_height_for_font,
    natural_row_height,
    custom_height_row_count,
    DEFAULT_ROW_HEIGHT_PX,
    MAX_ROW_HEIGHT_PX,
    MIN_ROW_HEIGHT_PX,
    type RowHeightLayer,
    type RowHeightOverrides,
} from './row-heights';
import {
    create_row_height_index,
    geometry_row_height,
    indexed_row_height,
    ROW_HEIGHT_QUANTUM,
    type RowHeightIndex,
} from './row-height-index';
import {
    display_height_runs,
    preview_row_height_index,
    raw_row_height_of,
    same_row_heights,
    source_display_height_runs,
    type RowHeightInputs,
    type RowHeightPreview,
} from './row-height-runs';

/** Pixel proximity to a row border that arms the resize strip. */
const ROW_RESIZE_TOLERANCE_PX = 5;

/** A finished press on a column border. */
interface BorderPress {
    readonly display_column: number;
    /** The column that stood at `display_column` when it was pressed. */
    readonly key: string | undefined;
    /** Whether the press moved the border. */
    readonly dragged: boolean;
    /** Which press in the window it was, counting every press anywhere. */
    readonly ordinal: number;
}

/**
 * Whether the last two presses on a column border were a double-click on
 * `display_column`'s border: both on it, both on the column `key` names (the
 * one there now: an Undo or Redo can move columns between two clicks),
 * neither dragging it, and no other press anywhere in the window between
 * them. How close in time they were is
 * Glide's to judge: it asks for a fit only within its double-click time.
 */
function border_was_double_clicked(
    presses: readonly BorderPress[],
    display_column: number,
    key: string | undefined,
): boolean {
    const [last, previous] = presses;
    return last !== undefined
        && previous !== undefined
        && !last.dragged
        && !previous.dragged
        && last.display_column === display_column
        && previous.display_column === display_column
        && key !== undefined
        && last.key === key
        && previous.key === key
        && last.ordinal === previous.ordinal + 1;
}

/**
 * Vertical overscroll reserved while the dock is offered. The launcher sits
 * fixed in the bottom-left corner and overlays the last visible row markers;
 * this lets the grid scroll past its last row far enough that every marker
 * the launcher covers can be scrolled clear of it — at least twice the
 * launcher's occupied band (32px button + 8px insets on both sides).
 */
const APPEND_DOCK_OVERSCROLL_PX = 96;
/**
 * The whole editing state of a clean cell on an editable sheet with no session:
 * it opens an editor when asked. Shared, so marking every painted cell this way
 * allocates nothing.
 */
const ARMED_CELL_OVERLAY: CellEditOverlay = Object.freeze({ editable: true });

/** Module-level so the DataEditor prop is referentially stable. */
const custom_renderers = [rich_text_cell_renderer];

/** Resident-row cap sampled when auto-fitting columns (bounds the measure cost
 *  on huge sheets; we only ever measure already-loaded text, never force a
 *  fetch). */
const AUTO_FIT_SAMPLE_ROWS = 2000;
/** Find loads at most this many loader pages per chunk; the loader's own page
 *  caps (64 Ki cells, 8 MiB) keep eight pages inside its cache budget. */
const FIND_CHUNK_PAGES = 8;
/** Pages a Parquet or .dta Copy Sheet loads before it weighs what they copy. */
const COPY_SHEET_CHUNK_PAGES = 4;
/** Bounds one chunk's planning walk across rows that need no page. */
const FIND_CHUNK_MAX_ROWS = 100_000;
/** Glide exposes its ref before the internal scroller is always ready. Retry a
 * queued preview restore briefly, then leave it pending for the first visible
 * region callback to finish. */
const PREVIEW_RESTORE_MAX_ATTEMPTS = 8;
const PREVIEW_RESTORE_RETRY_MS = 16;
const PREVIEW_RESTORE_SETTLE_MS = 32;

/**
 * Markdown serialization cache for `get_cell_content`'s overlay `edit_value`.
 * That callback is Glide's per-cell paint path, and re-serializing every
 * visible editable cell's runs each frame is measurable on wide sheets. Both
 * inputs — a dirty entry and a loaded cell — are immutable objects replaced
 * wholesale on change, so object identity is a sound cache key; module-level
 * because the WeakMap holds nothing alive. Markdown-only: plain sheets never
 * compute an edit_value here.
 */
const markdown_edit_text_cache = new WeakMap<object, string>();

/** Dirty entries and loaded cells are immutable, so the preview dies naturally
 * when either the edit changes or the row loader replaces its page. */
interface DirtyPresentation {
    readonly requires_rich: boolean;
    readonly display?: string;
}
const dirty_presentation_cache
    = new WeakMap<DirtyEntry, WeakMap<RenderedCell, DirtyPresentation>>();

/** Said when a paste of the app's own copy is too large to keep as clones of the copied cells. */
export const LARGE_PASTE_VALUES_MESSAGE = "Formatting wasn't copied for this large paste: "
    + 'its cells were pasted as values, as text from another program is.';

/** Said when a paste of the app's own copy pastes its text alone. */
export const STALE_COPY_PASTE_MESSAGE = 'The file changed after this copy was taken, so it pasted as text, '
    + 'as text from another program does, not as a copy of the cells.';

/** What a loaded number with no number format displays through. */
const GENERAL_NUMBER_FORMAT: XlsxNumberFormat = Object.freeze({ code: 'General' });
/** An `.xlsx` cell with no value and no style, for an edit of a cell that has neither. */
const BLANK_XLSX_CELL: RenderedCell = Object.freeze({ raw: null, formatted: '', bold: false, italic: false });

/**
 * Source cells a cut moved its formatting away from (`movedFrom.format`),
 * keyed `row:col`, by the order of the latest such cut.
 */
function format_move_source_orders(
    entries: Iterable<readonly [string, CsvDirtyEntry]>,
): ReadonlyMap<string, number> {
    const latest = new Map<string, number>();
    for (const [, entry] of entries) {
        const moved = entry.movedFrom;
        if (moved === undefined) continue;
        // Each cut says for itself whether it moved formatting.
        for (const [key, order] of [
            ...(moved.format === undefined || moved.rowIdentity?.kind === 'pending'
                ? []
                : [[`${moved.row}:${moved.col}`, moved.order] as const]),
            ...(moved.previous ?? []).filter((step) => step.format === true && step.sourceRowIdentity?.kind !== 'pending')
                .map((step) => [`${step.sourceRow}:${step.sourceCol}`, step.order] as const),
        ]) {
            if (order > (latest.get(key) ?? -1)) latest.set(key, order);
        }
    }
    return latest;
}

const PLAIN_MOVED_FORMAT: MovedCellFormat = Object.freeze({});
const moved_presentation_cache = new WeakMap<MovedCellFormat, WeakMap<RenderedCell, RenderedCell>>();

/**
 * A paste's clone of a copied cell, while Save writes it: in the file it was
 * copied from (`digest`, the file shown). In another, Save writes the value as
 * typed text in the cell's own style, and the grid shows that.
 */
function live_clone(dirty: CsvDirtyEntry | undefined, digest: string | undefined): ClonedCellOrigin | undefined {
    const cloned = dirty?.clonedFrom;
    return cloned !== undefined && cloned.revision === digest ? cloned : undefined;
}

const clone_fallbacks = new WeakMap<CsvDirtyEntry, CsvDirtyEntry>();

/**
 * The entry the grid shows for a pending value, as Save writes it: a pasted
 * clone that no longer clones (`live_clone`) is its clipboard text pasted from
 * another program, in the cell's own style (`clone_fallback_entry`).
 */
function shown_entry<T extends CsvDirtyEntry | undefined>(dirty: T, digest: string | undefined): T {
    if (dirty?.clonedFrom === undefined || live_clone(dirty, digest) !== undefined) return dirty;
    let fallback = clone_fallbacks.get(dirty);
    if (fallback === undefined) clone_fallbacks.set(dirty, fallback = clone_fallback_entry(dirty));
    return fallback as T;
}

/**
 * A cell as Save will format it after a cut or a paste of the app's own copy.
 * Excel's Cut moves the origin's formatting with its value and leaves the
 * source plain, and its paste brings the copied cell's, which Save writes
 * (`moved_cell_styles` and the clone pass in xlsx-package.ts); the grid shows
 * the number format and font of it. `moved_away` is the order of the latest
 * cut that took this cell's formatting away, if any.
 */
function moved_presentation_cell(
    cell: RenderedCell | null | undefined,
    dirty: CsvDirtyEntry | undefined,
    moved_away: number | undefined,
    digest: string | undefined,
): RenderedCell | null | undefined {
    const moved = dirty?.movedFrom?.format !== undefined && dirty.movedFrom.rowIdentity?.kind !== 'pending'
        ? dirty.movedFrom
        : undefined;
    const cloned = live_clone(dirty, digest) !== undefined && clone_wins(dirty) ? dirty!.clonedFrom : undefined;
    const brought = cloned ?? moved;
    // A stored cell Undo or Redo puts back, in a style a Save changed it from,
    // shows as that style presents it (`StoredCellRestore.format`).
    const restore = dirty?.storedValue;
    const restored = restore !== undefined && restore.value === dirty!.value ? restore.format : undefined;
    const format = restored
        ?? ((moved_away ?? -1) > (brought?.order ?? -1) ? PLAIN_MOVED_FORMAT : brought?.format);
    if (format === undefined) return cell;
    const base = cell ?? BLANK_XLSX_CELL;
    let by_cell = moved_presentation_cache.get(format);
    if (by_cell === undefined) moved_presentation_cache.set(format, by_cell = new WeakMap());
    const cached = by_cell.get(base);
    if (cached !== undefined) return cached;
    const { numberFormat: _own_format, ...rest } = base;
    const presented: RenderedCell = {
        ...rest,
        ...(format.numberFormat === undefined ? {} : { numberFormat: format.numberFormat }),
        bold: format.bold === true,
        italic: format.italic === true,
        underline: format.underline === true,
        strikethrough: format.strikethrough === true,
    };
    by_cell.set(base, presented);
    return presented;
}

function dirty_requires_rich_text(
    dirty: DirtyEntry,
    cell: RenderedCell | null | undefined,
): boolean {
    const runs = dirty.valueRuns?.runs;
    return runs !== undefined && xlsx_runs_require_inline_string(
        runs,
        cell ? cell_whole_style(cell) : undefined,
    );
}

/**
 * An edit as it displays once saved. In an `.xlsx` cell with no number format
 * a number goes through General, as the saved cell's value does: 1.50 shows
 * 1.5 and 1000000000000000 shows 1E+15.
 */
function cached_dirty_presentation(
    dirty: DirtyEntry,
    cell: RenderedCell,
    xlsx_editing: boolean,
): DirtyPresentation {
    let by_cell = dirty_presentation_cache.get(dirty);
    if (!by_cell) {
        by_cell = new WeakMap();
        dirty_presentation_cache.set(dirty, by_cell);
    }
    const cached = by_cell.get(cell);
    if (cached) return cached;
    const requires_rich = dirty_requires_rich_text(dirty, cell);
    const number_format = cell.numberFormat ?? (xlsx_editing ? GENERAL_NUMBER_FORMAT : undefined);
    const display = number_format
        ? format_xlsx_edit_preview(dirty.value, number_format, {
            was_boolean: cell.rawType === 'boolean',
            was_iso_date: cell.xlsxIsoDate,
            // A copy or cut of a string shows as the text Save keeps.
            force_text: requires_rich || dirty.valueKind === 't',
            current_date_serial: cell_date_serial(cell),
        })
        : undefined;
    const presentation = {
        requires_rich,
        ...(display !== undefined ? { display } : {}),
    };
    by_cell.set(cell, presentation);
    return presentation;
}

/**
 * What the undo menu will say this gesture was.
 *
 * Named from the gesture Glide reports rather than from what the cells ended up
 * containing: a paste of empty strings is still a paste to the user, and "Undo
 * Clear cells" for it would name an operation they did not perform.
 */
function edit_history_label(source: CellEditSource, count: number): string {
    switch (source) {
        case 'paste': return 'Paste';
        case 'fill': return 'Fill';
        case 'delete': return count === 1 ? 'Clear cell' : 'Clear cells';
        default: return count === 1 ? 'Edit cell' : 'Edit cells';
    }
}

function cached_markdown_edit_text(
    source: object,
    serialize: () => string,
): string {
    const hit = markdown_edit_text_cache.get(source);
    if (hit !== undefined) return hit;
    const text = serialize();
    markdown_edit_text_cache.set(source, text);
    return text;
}

function calculated_formula_display(
    result: string | undefined,
    show_formatting: boolean,
    cell: Pick<RenderedCell, 'numberFormat' | 'xlsxIsoDate'> | null | undefined,
): string | undefined {
    if (
        result === undefined
        || !show_formatting
        || result.startsWith(UNKNOWN_XLSX_FORMULA_RESULT)
    ) {
        return result;
    }
    // A cell with no number format shows General: the 15 digits the calculator
    // reports, 19/9 as 2.11111111111111, would read 2.111111111 once saved.
    return format_xlsx_edit_preview(result, cell?.numberFormat ?? GENERAL_NUMBER_FORMAT, {
        was_boolean: false,
        was_iso_date: cell?.xlsxIsoDate,
    });
}

/**
 * A typed Pending Column value as it displays once saved: through the number
 * format the cell will have, or General in an `.xlsx` cell with none, as a
 * source cell's edit is. Styled text stays text.
 */
function pending_column_value_display(
    cell: PendingRowCell,
    shown: string,
    number_format: XlsxNumberFormat | undefined,
    xlsx_editing: boolean,
): string {
    const format = number_format ?? (xlsx_editing ? GENERAL_NUMBER_FORMAT : undefined);
    return format === undefined || cell.valueRuns !== undefined
        ? shown
        : format_xlsx_edit_preview(cell.value, format);
}

/**
 * The value-edit half of a cell's paint overlay. Shared by the paint callback
 * and the hover-tooltip measurement so the two cannot disagree on what a dirty
 * cell displays (same rule as cell-renderer's renders_rich). Only a VALUE edit
 * replaces the displayed text — a link-only entry's `value` is the unedited
 * cell's raw text. Diff mode needs a trustworthy "before": a base_pending
 * entry's base is a placeholder until its page lands, so it shows the new
 * value alone. `xlsx_editing` enables both XLSX rich text and formula semantics;
 * CSV/TSV use the plain edit syntax and keep a leading `=` as literal text.
 */
function dirty_value_overlay_fields(
    dirty: DirtyEntry,
    diff_mode: boolean,
    show_formatting: boolean,
    cell: RenderedCell | null | undefined,
    xlsx_editing = false,
    calculated_formula_result?: string,
): Pick<
    CellEditOverlay,
    'dirty_value' | 'dirty_display' | 'dirty_rich' | 'diff_base'
        | 'formula_result_pending' | 'formula_result'
> | undefined {
    if (!dirty_entry_value_dimension_present(dirty)) return undefined;
    // A clone of a saved cell shows what that cell showed, which Save writes
    // (one that no longer clones comes here as its fallback: `shown_entry`).
    const cloned = xlsx_editing && dirty.clonedFrom?.content != null ? dirty.clonedFrom : undefined;
    const shown = show_formatting && !diff_mode ? cloned?.shown : undefined;
    const dirty_runs = dirty.valueRuns?.runs;
    const retained_runs = dirty_runs && dirty_runs.length > 0 ? dirty_runs : undefined;
    const formula_edit = xlsx_editing
        && xlsx_edit_writes_formula(dirty.value, retained_runs);
    const formula_result_pending = formula_edit && calculated_formula_result === undefined;
    const presentation_cell = cell ?? (xlsx_editing ? BLANK_XLSX_CELL : undefined);
    const presentation = !formula_edit && show_formatting && !diff_mode && presentation_cell
        && (presentation_cell.numberFormat || xlsx_editing)
        ? cached_dirty_presentation(dirty, presentation_cell, xlsx_editing)
        : undefined;
    const requires_rich = !formula_edit
        && show_formatting && !diff_mode && xlsx_editing && dirty.valueRuns
        ? presentation?.requires_rich ?? dirty_requires_rich_text(dirty, cell)
        : false;
    return {
        dirty_value: dirty.value,
        ...(formula_edit && calculated_formula_result !== undefined
            ? { formula_result: calculated_formula_result }
            : {}),
        ...(formula_result_pending ? { formula_result_pending: true as const } : {}),
        ...(shown !== undefined
            ? { dirty_display: shown }
            : presentation?.display !== undefined ? { dirty_display: presentation.display } : {}),
        ...(requires_rich ? { dirty_rich: dirty.valueRuns } : {}),
        ...(diff_mode && !dirty.base_pending
            ? { diff_base: dirty.observedBase?.value ?? dirty.base }
            : {}),
    };
}

import { use_row_loader } from './use-row-loader';
import type { SavedCellPatch } from './row-loader';
import {
    saved_presentation_refusal,
    type SavedPresentationFacts,
    type SavedPresentationProposal,
} from './saved-presentation';
import { theme_font_size_px, tint_from_color, use_vscode_theme } from './vscode-theme';

/** Alpha of the whole-row band behind added/deleted rows in git compare mode.
 *  Painted under cell text like the edit tints (see DIRTY_TINT_ALPHA), so
 *  legibility must not depend on the theme's own alpha choices. */
const COMPARE_BAND_ALPHA = 0.12;
/** Band fallbacks when the theme's git decoration foregrounds are unparseable
 *  (named colors) — conventional diff green/red at the band alpha. */
const COMPARE_ADDED_BG_FALLBACK = `rgba(76, 175, 80, ${COMPARE_BAND_ALPHA})`;
const COMPARE_DELETED_BG_FALLBACK = `rgba(229, 75, 75, ${COMPARE_BAND_ALPHA})`;

function pending_rendered_cell(
    cell: PendingRowCell | undefined,
    format: PendingRowFormat,
    source_column: number,
): RenderedCell | null {
    const number_format = format.kind === 'xlsx'
        ? format.cellNumberFormats?.[source_column] ?? undefined
        : undefined;
    const font_style = format.kind === 'xlsx'
        ? format.cellFontStyles?.[source_column]
        : undefined;
    if (cell === undefined && number_format === undefined && font_style === undefined) return null;
    const raw = cell?.value ?? '';
    const formula = format.kind === 'xlsx'
        && xlsx_edit_writes_formula(raw, cell?.valueRuns?.runs)
        ? raw
        : undefined;
    return {
        raw: formula === undefined ? raw : '',
        // A number with no number format displays through General once saved.
        formatted: formula === undefined
            ? format.kind !== 'xlsx' || (number_format === undefined && cell?.valueRuns !== undefined)
                ? raw
                : format_xlsx_edit_preview(raw, number_format ?? GENERAL_NUMBER_FORMAT)
            : UNKNOWN_XLSX_FORMULA_RESULT,
        ...(formula === undefined ? {} : { formula, formulaResultPending: true as const }),
        ...(cell?.valueRuns === undefined ? {} : { richText: cell.valueRuns }),
        ...(cell?.link == null ? {} : { hyperlink: cell.link }),
        ...(number_format === undefined ? {} : { numberFormat: number_format }),
        bold: font_style?.bold ?? false,
        italic: font_style?.italic ?? false,
        rawType: raw === '' ? 'empty' : 'string',
    };
}

import {
    host_bridge,
    pending_changes_durability,
    warnings_posted_count,
} from './host-bridge';
import { pending_signal, type PendingSignal } from './pending-signal';
import {
    create_pending_row_store,
    probe_row_move_runs,
    type PendingRowStoreChange,
    type PendingRowStore,
    STRUCTURE_TRANSFORMED_MESSAGE,
    TOO_MANY_PENDING_ROWS_MESSAGE,
    type WorksheetStructureContext,
    type RowSelectionRun,
} from './pending-row-store';
import {
    nearest_live_row,
    has_inserted_or_moved_rows,
    insert_anchor_is_live,
    insert_created_order,
    INSERT_CANCELED_MESSAGE,
    INSERTED_ROWS_TRANSFORM_MESSAGE,
    plan_row_insert,
    only_appended_rows,
    only_appended_runs,
    ROWS_NOT_LOADED_MESSAGE,
    FILE_CHANGED_WHILE_LOADING_MESSAGE,
    plan_row_delete,
    plan_row_delete_runs,
    plan_row_restore,
    plan_row_restore_runs,
    removed_source_row_test,
    moved_block_display_rows,
    plan_row_move,
    resolve_row_move_drop,
    resolve_row_structure_selection,
    row_move_announcement,
    row_move_block_refusal,
    row_move_item_model,
    row_structure_label,
    STRUCTURE_BUSY_MESSAGE,
    merge_ranges_of,
    structure_auto_filter,
    type RowStructurePlan,
    type RowStructureSelection,
    type RowStructureSelectionOptions,
} from './row-structure-model';
import type { WorksheetStructuralSupport } from '../viewer-snapshot';
import {
    pending_changes_after_move_discard,
    plan_pending_move_discard,
} from './pending-move-closure';
import {
    has_pending_structural_changes,
    MAX_PENDING_APPENDED_ROWS,
    type PendingAppendedRow,
    type PendingColumn,
    type PendingAppendBasis,
    type PendingFormulaReferenceBasis,
    type PendingRowCell,
    type PendingRowFormat,
    type PendingRowFormatTemplate,
    type PendingStructuralChanges,
    type PendingTailRemoval,
    type RowIdentity,
    type StructuralBasis,
    appended_rows,
    is_inserted_row,
    has_live_layout_change,
    MAX_PENDING_USER_CHANGES_ENCODED_BYTES,
    // `pending_rows` names this shell's structural snapshot below.
    pending_rows as stored_pending_rows,
} from '../pending-changes';
import {
    create_pending_row_projection,
    type PendingRowProjection,
} from './pending-row-projection';
import {
    column_identities_equal,
    column_identity_key,
    header_body_start,
    index_column_layout,
    index_row_layout,
    row_identity_key,
    row_identities_equal,
    source_column_layout,
    type ColumnIdentity,
    type RowLayout,
    type SourceInterval,
} from '../worksheet-layout';
import { scroll_preview_to_row } from './preview-scroll';
import {
    formula_anchor_context,
    prospective_column_of,
    type FormulaAnchorWorkbook,
    type ReferencedPendingIds,
} from '../formula-anchor-layout';
import { anchor_formula, type FormulaAnchors } from '../formula-anchors';
import {
    committed_formula_cell_fields,
    committed_formula_fields,
    formula_display,
    formula_result_key,
    formula_workbook_with_appended_rows,
    pending_column_result_key,
    type CommittedFormulaFields,
    type FormulaDisplay,
} from './formula-anchor-model';
import './glide-data-grid/styles.css';

function pending_topology_signature(
    changes: PendingStructuralChanges,
    tail_projection_key: string,
): string {
    return pending_topology_signature_for_rows(
        topology_row_keys(stored_pending_rows(changes)),
        changes.tailRemovals,
        tail_projection_key,
        changes.rowLayout,
    );
}

/**
 * Each Pending Row by ID and origin: an inserted row sits in the layout, an
 * appended one in the band, so "Keep new rows at the end" moves rows without
 * changing the row set.
 */
function topology_row_keys(rows: readonly PendingAppendedRow[]): string[] {
    return rows.map((row) => is_inserted_row(row) ? `insert:${row.id}` : row.id);
}

/** A row layout's signature, computed once per (immutable) layout object. */
const row_layout_signatures = new WeakMap<RowLayout, string>();
function row_layout_signature(layout: RowLayout | undefined): string {
    if (layout === undefined) return '';
    let signature = row_layout_signatures.get(layout);
    if (signature === undefined) {
        signature = JSON.stringify(layout);
        row_layout_signatures.set(layout, signature);
    }
    return signature;
}

/**
 * Where every displayed row sits. The layout is part of it, so a gesture
 * that changes placement without changing the row set (Delete or Restore in
 * layout mode, and Move from delivery step 7) changes the paste and
 * selection topology keys too.
 */
function pending_topology_signature_for_rows(
    row_keys: readonly string[],
    tail_removals: readonly PendingTailRemoval[],
    tail_projection_key: string,
    row_layout: RowLayout | undefined,
): string {
    return JSON.stringify([
        row_keys,
        tail_removals.map((removal) => [
            removal.appendHistoryId,
            removal.sourceRow,
        ]),
        tail_projection_key,
        row_layout_signature(row_layout),
    ]);
}

interface SelectionIdentityBounds {
    readonly start?: RowIdentity;
    readonly end?: RowIdentity;
    /** Raw host/source-display fallback when an endpoint is not resident. */
    readonly startSourceDisplayRow?: number;
    readonly endSourceDisplayRow?: number;
    /** Structural identities inside the interval, bounded by pending-row limits. */
    readonly interior: readonly RowIdentity[];
}

interface PreserveInteriorIdentity {
    readonly identity: RowIdentity;
    /** Raw display position before a newly resolved removal is compressed. */
    readonly oldDisplayRow?: number;
}

interface PendingTopologySelectionSnapshot {
    readonly selection: GridSelection;
    readonly rows: readonly SelectionIdentityBounds[];
    readonly current?: {
        readonly active?: RowIdentity;
        readonly activeSourceDisplayRow?: number;
        readonly column: number;
        readonly range: Rectangle & SelectionIdentityBounds;
        readonly rangeStack: readonly (Rectangle & SelectionIdentityBounds)[];
    };
}

interface DeferredPendingTopologySelection {
    readonly selection: GridSelection;
    readonly projection: PendingRowProjection;
    readonly topologyKey: string | null;
    readonly activeCandidateSourceRows: ReadonlySet<number>;
    readonly candidates: readonly PreserveInteriorIdentity[];
}

function projected_selection_row_identity(
    projection: PendingRowProjection,
    display_row: number,
): RowIdentity | undefined {
    return projection.row_at(display_row)?.identity;
}

function projected_selection_source_display_row(
    projection: PendingRowProjection,
    display_row: number,
): number | undefined {
    const row = projection.row_at(display_row);
    return row?.kind === 'source' ? row.sourceDisplayRow : undefined;
}

function preserved_selection_display_row(
    projection: PendingRowProjection,
    candidate: PreserveInteriorIdentity,
): number | undefined {
    return candidate.oldDisplayRow === undefined
        ? projection.display_row_for_identity(candidate.identity)
        : projection.display_row_for_source_display(candidate.oldDisplayRow)
            ?? projection.display_row_for_identity(candidate.identity);
}

function selection_identity_bounds(
    projection: PendingRowProjection,
    start: number,
    end: number,
    preserve_interior: readonly PreserveInteriorIdentity[] = [],
): SelectionIdentityBounds {
    let start_identity = projected_selection_row_identity(projection, start);
    let end_identity = projected_selection_row_identity(projection, end);
    const interior: RowIdentity[] = [];
    for (
        let row = Math.max(start, projection.deletedBandStart);
        row <= Math.min(end, projection.rowCount - 1);
        row += 1
    ) {
        const identity = projected_selection_row_identity(projection, row);
        if (identity !== undefined) interior.push(identity);
    }
    // Pending Inserted Rows sit inline in layout mode, before the bands the
    // loop above scans; capture the ones inside the range by identity too, so
    // a topology change (such as "Keep new rows at the end") keeps them selected.
    for (const row of projection.inline_pending_display_rows(start + 1, end - 1)) {
        const identity = projected_selection_row_identity(projection, row);
        if (identity !== undefined) interior.push(identity);
    }
    // A saved source row can enter the bounded deletion band only AFTER the
    // topology mutation. Capture just those incoming removal identities while
    // they still live in the old source band; scanning the whole selected source
    // interval would turn a million-row selection into a million-row update.
    for (const candidate of preserve_interior) {
        const { identity } = candidate;
        const old_display_row = preserved_selection_display_row(projection, candidate);
        if (old_display_row === start && start_identity === undefined) {
            start_identity = identity;
        } else if (old_display_row === end && end_identity === undefined) {
            end_identity = identity;
        } else if (old_display_row !== undefined
            && old_display_row > start
            && old_display_row < end) interior.push(identity);
    }
    const start_source_display_row = start_identity === undefined
        ? projected_selection_source_display_row(projection, start)
        : undefined;
    const end_source_display_row = end_identity === undefined
        ? projected_selection_source_display_row(projection, end)
        : undefined;
    return {
        start: start_identity,
        end: end_identity,
        ...(start_source_display_row === undefined
            ? {}
            : { startSourceDisplayRow: start_source_display_row }),
        ...(end_source_display_row === undefined
            ? {}
            : { endSourceDisplayRow: end_source_display_row }),
        interior,
    };
}

function capture_pending_topology_selection(
    selection: GridSelection,
    projection: PendingRowProjection,
    preserve_interior: readonly PreserveInteriorIdentity[] = [],
): PendingTopologySelectionSnapshot {
    const current = selection.current;
    const range_reader = (selection.rows as unknown as {
        toRanges?: () => readonly [number, number][];
        toArray?: () => number[];
    });
    const row_ranges = range_reader.toRanges?.() ?? (() => {
        const values = range_reader.toArray?.() ?? [];
        const ranges: [number, number][] = [];
        for (const value of values) {
            const last = ranges.at(-1);
            if (last !== undefined && last[1] === value) last[1] = value + 1;
            else ranges.push([value, value + 1]);
        }
        return ranges;
    })();
    const active_source_display_row = current === undefined
        ? undefined
        : projected_selection_source_display_row(projection, current.cell[1]);
    return {
        selection,
        rows: row_ranges.map(([start, end]) =>
            selection_identity_bounds(projection, start, end - 1, preserve_interior)),
        ...(current === undefined ? {} : {
            current: {
                active: projected_selection_row_identity(projection, current.cell[1])
                    ?? preserve_interior.find((candidate) =>
                        preserved_selection_display_row(projection, candidate)
                            === current.cell[1])?.identity,
                ...(active_source_display_row === undefined
                    ? {}
                    : { activeSourceDisplayRow: active_source_display_row }),
                column: current.cell[0],
                range: {
                    ...current.range,
                    ...selection_identity_bounds(
                        projection,
                        current.range.y,
                        current.range.y + current.range.height - 1,
                        preserve_interior,
                    ),
                },
                rangeStack: current.rangeStack.map((range) => ({
                    ...range,
                    ...selection_identity_bounds(
                        projection,
                        range.y,
                        range.y + range.height - 1,
                        preserve_interior,
                    ),
                })),
            },
        }),
    };
}

function remap_selection_bounds(
    bounds: SelectionIdentityBounds,
    projection: PendingRowProjection,
): readonly [number, number] | undefined {
    const endpoint_position = (
        identity: RowIdentity | undefined,
        source_display_row: number | undefined,
    ): number | undefined => identity === undefined
        ? source_display_row === undefined
            ? undefined
            : projection.display_row_for_source_display(source_display_row)
        : projection.display_row_for_identity(identity);
    const positions = [
        endpoint_position(bounds.start, bounds.startSourceDisplayRow),
        ...bounds.interior.map((identity) => projection.display_row_for_identity(identity)),
        endpoint_position(bounds.end, bounds.endSourceDisplayRow),
    ].filter((row): row is number => row !== undefined);
    if (positions.length === 0) return undefined;
    return [Math.min(...positions), Math.max(...positions)];
}

function remap_pending_topology_selection(
    snapshot: PendingTopologySelectionSnapshot,
    projection: PendingRowProjection,
): GridSelection {
    let rows = CompactSelection.empty();
    for (const bounds of snapshot.rows) {
        const mapped = remap_selection_bounds(bounds, projection);
        if (mapped !== undefined) rows = rows.add([mapped[0], mapped[1] + 1]);
    }
    const current = (() => {
        const captured = snapshot.current;
        if (captured === undefined) return undefined;
        const active_row = captured.active === undefined
            ? captured.activeSourceDisplayRow === undefined
                ? undefined
                : projection.display_row_for_source_display(
                    captured.activeSourceDisplayRow,
                )
            : projection.display_row_for_identity(captured.active);
        if (active_row === undefined) return undefined;
        const mapped_range = remap_selection_bounds(captured.range, projection);
        const range_rows = mapped_range === undefined
            ? [active_row, active_row] as const
            : [
                Math.min(mapped_range[0], active_row),
                Math.max(mapped_range[1], active_row),
            ] as const;
        const rangeStack = captured.rangeStack.flatMap((range) => {
            const mapped = remap_selection_bounds(range, projection);
            return mapped === undefined ? [] : [{
                x: range.x,
                y: mapped[0],
                width: range.width,
                height: mapped[1] - mapped[0] + 1,
            }];
        });
        return {
            cell: [captured.column, active_row] as Item,
            range: {
                x: captured.range.x,
                y: range_rows[0],
                width: captured.range.width,
                height: range_rows[1] - range_rows[0] + 1,
            },
            rangeStack,
        };
    })();
    return {
        columns: snapshot.selection.columns,
        rows,
        ...(current === undefined ? {} : { current }),
    };
}

function pending_snapshot_rows_by_id(
    rows: readonly PendingAppendedRow[],
): ReadonlyMap<string, { readonly row: PendingAppendedRow; readonly index: number }> {
    return new Map(rows.map((row, index) => [row.id, { row, index }]));
}

function pending_snapshot_removals_by_id(
    removals: readonly PendingTailRemoval[],
): ReadonlyMap<string, { readonly removal: PendingTailRemoval; readonly index: number }> {
    return new Map(removals.map((removal, index) => [
        removal.appendHistoryId,
        { removal, index },
    ]));
}

function pending_values_equal(left: unknown, right: unknown): boolean {
    return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Pending Column cells one Highlight gesture may set: each is a key in the
 * Pending Changes envelope, so a whole-sheet selection is refused up front.
 */
export const MAX_PENDING_COLUMN_HIGHLIGHTS = 100_000;
export const TOO_MANY_PENDING_COLUMN_HIGHLIGHTS_MESSAGE =
    'Highlight fewer cells in new columns at once.';
/** A native cut of rows not loaded yet, refused before it replaces the clipboard. */
export const NATIVE_CUT_UNLOADED_MESSAGE =
    'Nothing was cut: some of the selected rows are not loaded yet. Scroll through the selection to load it, then cut again.';
/**
 * A copy or cut of a multiple selection Excel would refuse: a copy whose
 * ranges share neither their rows nor their columns, or any cut of a range
 * with ranges kept beside it. Nothing is copied or cut.
 */
export function multiple_selections_message(action: 'copy' | 'cut'): string {
    return action === 'cut'
        ? "Nothing was cut: this action won't work on multiple selections. Cut one range at a time."
        : "Nothing was copied: this action won't work on multiple selections. "
            + 'Select ranges that share the same rows or the same columns.';
}
/** A native cut of a row too large to display, whose cells read as a blank stand-in. */
export const NATIVE_CUT_WITHHELD_MESSAGE =
    'Nothing was cut: some of the selected rows are too large to display.';

/** A paste over rows not loaded yet, refused before any cell or row changes. */
export const NATIVE_PASTE_UNLOADED_MESSAGE =
    'Nothing was pasted: some destination rows are not loaded yet. Scroll through them, then paste again.';
/** A cut's paste whose source rows were evicted since the cut. */
export const NATIVE_PASTE_CUT_UNLOADED_MESSAGE =
    'Nothing was pasted: some of the cut rows are no longer loaded. Scroll back through them, then paste again.';
/**
 * A paste whose cells changed between its admission and its write: an edit
 * made while it waited for the rows it appends. The paste would overwrite it.
 */
export const NATIVE_PASTE_CHANGED_MESSAGE =
    'Nothing was pasted: cells changed while the paste was waiting for its new rows. Paste again.';
/** An edit to a row a waiting paste appended, which it would roll back with the paste. */
export const PASTE_ROWS_BEING_ADDED_MESSAGE =
    'Those rows are still being added by a paste. Try again in a moment.';
/** A paste whose rows the loader cannot hold resident together, however one scrolls. */
export const NATIVE_PASTE_TOO_MANY_ROWS_MESSAGE =
    'Nothing was pasted: it changes more rows than can be loaded at once. Paste a smaller range.';
/**
 * A paste (or a cut's move) whose cells would take the pending changes past
 * their size limit, which is in encoded bytes, not cells.
 */
export function native_paste_too_large_message(cells: number, moved: boolean): string {
    const limit = Math.round(MAX_PENDING_USER_CHANGES_ENCODED_BYTES / (1024 * 1024));
    const size = `${cells.toLocaleString('en-US')} cells; pending changes are limited to about ${limit} MB`;
    return moved
        ? `Nothing was moved: the cut is too large to apply at once (${size}). Cut a smaller range.`
        : `Nothing was pasted: it is too large to apply at once (${size}). Paste a smaller range.`;
}
/** A paste that would change a row too large to display, whose cells read as a blank stand-in. */
export const NATIVE_PASTE_WITHHELD_MESSAGE =
    'Nothing was pasted: some of the rows it would change are too large to display.';

/** Work the "paste a smaller range" check did, for tests to bound. */
export const paste_fit_counters = { merges_visited: 0 };
/** The message a paste stops with when its destination can no longer be found. */
export const NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE =
    'The table layout changed while pasting. No cells were changed.';
/** Rows a paste's gesture names by identity; any more are named while the layout holds still. */
const PASTE_DESTINATION_CAPTURED_ROWS = 10_000;

/**
 * Where a paste was aimed when its gesture came, by identity: its rows from
 * the target down (while they can be named) and its columns from the target
 * right, with the layout they were in. However long the paste then waits,
 * it lands on these rows and columns, wherever they are by then, or stops.
 */
interface PasteDestination {
    /** The target's display row then, and the rows the grid had. */
    readonly anchorRow: number;
    readonly rowCount: number;
    readonly topologyKey: string;
    /** From the target row down; completed when the paste's size is known. */
    readonly rows: RowIdentity[];
    /** Column keys from the target column right. */
    readonly columns: readonly string[];
    /** The clipboard's rows and widest row, once `onPaste` has them. */
    size?: { readonly rows: number; readonly columns: number };
    /**
     * The pastes queued ahead of it then, whose new rows can be where its
     * own would have gone: rows the person's earlier pastes added.
     */
    readonly ahead: readonly { readonly appendedRowIds?: ReadonlySet<string> }[];
}

/** What GridShell reads of a cut source cell Glide hands `onPaste`. */
interface PasteCutSource {
    readonly rowIdentity: RowIdentity;
    /** Where the cell was when it was cut, in display rows. */
    readonly gridLocation: readonly [number, number];
}

/** Build the row-owned history transition represented by two store snapshots. */
export function pending_row_history_changes(
    worksheet: WorksheetTarget,
    before: PendingStructuralChanges,
    after: PendingStructuralChanges,
    changed_rows?: readonly { readonly id: string; readonly index: number }[],
    /**
     * Arms of the same gesture that replay after its row and removal arms and
     * before its metadata arm, such as a Pending Column cell change. The
     * metadata arm's snapshots are the post-gesture state, which these arms
     * have reached on redo and not yet left on undo.
     */
    before_metadata: readonly HistoryChange[] = [],
): HistoryChange[] {
    const templates = new Map([
        ...before.formatTemplates,
        ...after.formatTemplates,
    ].map((template) => [template.id, template]));
    const build_row_change = (
        pending_row_id: string,
        prior: { readonly row: PendingAppendedRow; readonly index: number } | undefined,
        next: { readonly row: PendingAppendedRow; readonly index: number } | undefined,
    ): HistoryChange | undefined => {
        if (
            prior?.index === next?.index
            && pending_values_equal(prior?.row ?? null, next?.row ?? null)
        ) return undefined;
        const used_template_ids = new Set([
            prior?.row.formatTemplateId,
            next?.row.formatTemplateId,
        ].filter((id): id is string => id !== undefined));
        return {
            kind: 'rowAppend',
            delta: {
                worksheet,
                pendingRowId: pending_row_id,
                before: prior?.row ?? null,
                after: next?.row ?? null,
                beforeIndex: prior?.index ?? null,
                afterIndex: next?.index ?? null,
                formatTemplates: [...used_template_ids].flatMap((id) => {
                    const template = templates.get(id);
                    return template === undefined ? [] : [template];
                }),
            },
        };
    };
    const hinted_rows = changed_rows !== undefined
        && stored_pending_rows(before).length === stored_pending_rows(after).length
        && changed_rows.every(({ id, index }) => stored_pending_rows(before)[index]?.id === id
            && stored_pending_rows(after)[index]?.id === id)
        ? changed_rows
        : undefined;
    let aligned = hinted_rows !== undefined
        || stored_pending_rows(before).length === stored_pending_rows(after).length;
    if (aligned && hinted_rows === undefined) {
        for (let index = 0; index < stored_pending_rows(before).length; index += 1) {
            if (stored_pending_rows(before)[index].id !== stored_pending_rows(after)[index].id) {
                aligned = false;
                break;
            }
        }
    }
    const row_changes: HistoryChange[] = [];
    if (aligned) {
        const indices = hinted_rows?.map(({ index }) => index)
            ?? stored_pending_rows(before).map((_, index) => index);
        for (const index of indices) {
            const prior = stored_pending_rows(before)[index];
            const next = stored_pending_rows(after)[index];
            if (prior === next) continue;
            const change = build_row_change(
                prior.id,
                { row: prior, index },
                { row: next, index },
            );
            if (change !== undefined) row_changes.push(change);
        }
    } else {
        const before_rows = pending_snapshot_rows_by_id(stored_pending_rows(before));
        const after_rows = pending_snapshot_rows_by_id(stored_pending_rows(after));
        const row_ids = new Set([...before_rows.keys(), ...after_rows.keys()]);
        // Rows on both sides in the same relative order only shift by the
        // removals and insertions around them, which the removal and
        // insertion arms replay in index-stable order. An arm re-indexing
        // such a row would expect its old index after those arms had already
        // moved it, and refuse the replay.
        const surviving_before = stored_pending_rows(before).filter((row) => after_rows.has(row.id));
        const surviving_after = stored_pending_rows(after).filter((row) => before_rows.has(row.id));
        const order_kept = surviving_before.every((row, index) => surviving_after[index]?.id === row.id);
        for (const pending_row_id of row_ids) {
            const prior = before_rows.get(pending_row_id);
            const next = after_rows.get(pending_row_id);
            if (
                order_kept && prior !== undefined && next !== undefined
                && pending_values_equal(prior.row, next.row)
            ) continue;
            const change = build_row_change(
                pending_row_id,
                before_rows.get(pending_row_id),
                after_rows.get(pending_row_id),
            );
            if (change !== undefined) row_changes.push(change);
        }
    }
    // Apply removals from the end and insertions from the beginning. That keeps
    // every recorded index stable while a multi-row gesture is replayed.
    row_changes.sort((left, right) => {
        if (left.kind !== 'rowAppend' || right.kind !== 'rowAppend') return 0;
        const left_removes = left.delta.after === null;
        const right_removes = right.delta.after === null;
        if (left_removes !== right_removes) return left_removes ? -1 : 1;
        return left_removes
            ? (right.delta.beforeIndex ?? -1) - (left.delta.beforeIndex ?? -1)
            : (left.delta.afterIndex ?? -1) - (right.delta.afterIndex ?? -1);
    });

    const before_removals = pending_snapshot_removals_by_id(before.tailRemovals);
    const after_removals = pending_snapshot_removals_by_id(after.tailRemovals);
    const removal_ids = before.tailRemovals === after.tailRemovals
        ? new Set<string>()
        : new Set([...before_removals.keys(), ...after_removals.keys()]);
    const removal_changes = [...removal_ids].map(
        (append_history_id): HistoryChange | undefined => {
            const prior = before_removals.get(append_history_id);
            const next = after_removals.get(append_history_id);
            if (
                prior?.index === next?.index
                && pending_values_equal(prior?.removal ?? null, next?.removal ?? null)
            ) return undefined;
            return {
                kind: 'tailRemoval',
                delta: {
                    worksheet,
                    appendHistoryId: append_history_id,
                    before: prior?.removal ?? null,
                    after: next?.removal ?? null,
                    beforeIndex: prior?.index ?? null,
                    afterIndex: next?.index ?? null,
                },
            };
        },
    ).filter((change): change is HistoryChange => change !== undefined);
    removal_changes.sort((left, right) => {
        if (left.kind !== 'tailRemoval' || right.kind !== 'tailRemoval') return 0;
        const left_removes = left.delta.after === null;
        const right_removes = right.delta.after === null;
        if (left_removes !== right_removes) return left_removes ? -1 : 1;
        return left_removes
            ? (right.delta.beforeIndex ?? -1) - (left.delta.beforeIndex ?? -1)
            : (left.delta.afterIndex ?? -1) - (right.delta.afterIndex ?? -1);
    });
    const metadata_change: HistoryChange[] = pending_values_equal(
        before.conflicts,
        after.conflicts,
    ) && pending_values_equal(
        before.appendBasis,
        after.appendBasis,
    ) ? [] : [{
        kind: 'pendingRows',
        delta: {
            worksheet,
            // Row/removal transitions run before this exact structural arm.
            // Put those dimensions on their post-gesture side in both snapshots,
            // so this delta owns only the append-basis and conflict transition.
            // Undo reverses the action and therefore restores the old authority
            // facts before restoring rows.
            before: {
                ...after,
                ...(before.appendBasis === undefined
                    ? { appendBasis: undefined }
                    : { appendBasis: before.appendBasis }),
                conflicts: before.conflicts,
            },
            after,
        },
    }];
    return [...row_changes, ...removal_changes, ...before_metadata, ...metadata_change];
}

/**
 * Editing snapshot reported up to {@link App} so it can drive the toolbar dirty
 * indicator, persist pending edits, and surface file-change information — all
 * App-level concerns, while the dirty map itself lives next to the loader here.
 */
export interface EditingStatus {
    is_dirty: boolean;
    /** True while an open overlay editor differs from its base — an in-progress
     *  edit the user hasn't committed yet. Observable (state-driven) so App can
     *  react to it without polling the DOM. */
    has_live_uncommitted: boolean;
    /** True from the synchronous save boundary through its terminal result. */
    save_in_flight: boolean;
    /** Live `"row:col" → {value, base}` dirty map, for persistence + save. */
    edits: Record<string, DirtyEntry>;
    /** Keys whose underlying cell drifted since the edit (external change). */
    conflicted: string[];
}

/** Host-authorized structural rows. The renderer never invents row identities
 * or XLSX formatting dependencies locally. */
export interface AppendRowsAdmission {
    readonly rowIds: readonly string[];
    readonly formatTemplate: PendingRowFormatTemplate;
    readonly appendBasis: PendingAppendBasis;
    /** Settle the host reservation exactly once after local installation. */
    readonly settle: (accepted: boolean) => void;
}

/** One row insert the grid asks the host to admit. */
export interface StructuralInsertRequest {
    readonly anchor: RowIdentity;
    readonly side: 'before' | 'after';
    readonly count: number;
}

/** The host's admission of a row insert: insert-origin IDs and what they were authored against. */
export interface StructuralInsertAdmission {
    readonly rowIds: readonly string[];
    readonly formatTemplate: PendingRowFormatTemplate;
    readonly structuralBasis: StructuralBasis;
    readonly appendBasis: PendingAppendBasis;
    /** Settle the host reservation exactly once: installed, or released. */
    readonly settle: (accepted: boolean) => void;
}

/** One column insert the grid asks the host to admit. */
export interface StructuralColumnInsertRequest {
    readonly anchor: ColumnIdentity;
    readonly side: 'before' | 'after';
    readonly count: number;
}

/** The host's admission of a column insert: Pending Column IDs and the basis they were authored against. */
export interface StructuralColumnInsertAdmission {
    readonly columnIds: readonly string[];
    readonly structuralBasis: StructuralBasis;
    /** Settle the host reservation exactly once: installed, or released. */
    readonly settle: (accepted: boolean) => void;
}

/** How a fold of the open cell editor treats an exiting session's fence. */
export interface LiveEditFoldOptions {
    /** Fenced with no changed overlay answers true (and dismisses) instead of false. */
    readonly fenced_empty_ok?: boolean;
}

/**
 * Imperative editing actions GridShell exposes to {@link App} (the toolbar
 * toggle and file-change notice live in App's layout, but the dirty map lives here
 * next to the loader). Populated into a ref App provides.
 */
export interface EditingHandle {
    /** Fold this sheet's live editor, then ask App to atomically save the workbook. */
    request_save(): boolean;
    /** Drop every dirty edit. */
    clear_dirty(): void;
    /** Legacy bulk action: drop edits whose underlying file-side cell changed. */
    discard_conflicted(): void;
    /**
     * Drop exactly the named source-keyed edits. Separate from
     * {@link discard_conflicted}, which uses renderer observations and is therefore
     * residency-gated. Keys the host names for a filtered-out row, evicted page, or
     * removed row use this explicit path instead.
    */
    discard_keys(keys: readonly string[]): void;
    /** Whether this mounted view can locate a source-keyed cell. */
    can_reveal_source_cell(source_row: number, source_column: number): boolean;
    /** Reveal and select a source-keyed cell, loading its row when its position is derivable. */
    reveal_source_cell(
        source_row: number,
        source_column: number,
        is_current?: () => boolean,
    ): Promise<boolean>;
    /** Reveal and select a pending row by its stable identity. */
    reveal_pending_row(pending_row_id: string): boolean;
    /** Remove conflicted pending rows as one undoable gesture. */
    remove_pending_rows(pending_row_ids: readonly string[]): boolean;
    /** Reveal an undo-only saved-row removal by stable append history identity. */
    reveal_tail_removal(append_history_id: string): boolean;
    /** Cancel conflicted saved-row removals as one undoable gesture. */
    cancel_tail_removals(append_history_ids: readonly string[]): boolean;
    /** Fence every renderer-side mutation before a host close/reload flush. */
    stop_edit_admission(): void;
    /**
     * Snapshot the current Glide overlay into the source-keyed dirty map.
     *
     * Under an exiting session's fence it answers false before it looks at the
     * overlay, so it refuses with nothing open. `fenced_empty_ok` asks it to
     * look first: fenced with a changed overlay still answers false; fenced
     * with no overlay, or an unchanged one, dismisses the overlay and answers
     * true, since nothing would be written. Only a caller that must not be
     * stopped by a fence with nothing behind it passes the option (a view
     * gesture's fold, a remounting snapshot); every other caller gets the
     * plain answer.
     */
    commit_live_edit(options?: LiveEditFoldOptions): boolean;
    /** Fold the overlay that was open when the close/reload fence was raised, once. */
    commit_live_edit_at_close_barrier(): boolean;
    /**
     * Commit the overlay and synchronously publish this worksheet's complete map.
     * With `fenced_empty_ok`, fenced and nothing changed answers true without
     * publishing: publication is what the fence forbids.
     */
    flush_live_edit(options?: LiveEditFoldOptions): boolean;
    /** True when there are committed edits or an open editor with changes. */
    has_uncommitted_changes(): boolean;
    /**
     * True while the grid is doing something that needs the editing session
     * although nothing is unsaved yet: a gesture waiting on the grant, an open
     * editor, menu, dialog, or append surface.
     */
    session_busy(): boolean;
    /**
     * After a successful Save, keep its cells on screen until the reloaded
     * file replaces the rows (see saved-presentation.ts). Called by App right
     * after it has released the editing session for that Save. True when the
     * saved cells are now shown.
     */
    present_saved(operation: CsvSaveOperation, facts: SavedPresentationFacts): boolean;
    /** Show the rows as read before the Save again. True if saved cells were shown. */
    restore_saved(): boolean;
    /**
     * A refresh begun for the Save with this success revision, or a later one,
     * ended without adopting a file: show the rows as read before the Save.
     */
    saved_refresh_ended(revision: number): void;
    /**
     * True while keys typed for an editor are held for the session it waits
     * on. Undo and redo then do nothing: in the open editor they would undo
     * its text, never the workbook.
     */
    typing_held(): boolean;
    /**
     * True while typed keys have yet to land in an editor: held for a session
     * or an appended row, or opening one. A Header Row change waits for them,
     * then folds that editor, so its text commits before edits pause.
     */
    typing_pending(): boolean;
    /**
     * True while a gesture the grid has taken is still on its way to being
     * recorded: one waiting for the editing session (until the grant has been
     * rendered into the grid and its continuation has run), a row admission
     * the grid was asked for and has not finished (queued behind another, or
     * out), or a paste Glide has not finished. A press of Undo or Redo is
     * held behind it, so the press undoes the gesture made before it.
     */
    gesture_pending(): boolean;
}

/** Imperative focus bridge used by App after generation-keyed remounts. */
export interface HighlightSelectionHandle {
    apply(color: CellHighlightColor): boolean;
    clear(): boolean;
}

/**
 * The row the selection is on, for the Header Row button's "Use row N as
 * header" items: a file row whose number the row gutter shows as N.
 */
export interface HeaderRowChoice {
    /** The host display row, as "Use row as header" in the row menu posts it. */
    readonly display_row: number;
    /** The file row, 0-based: N - 1. */
    readonly source_row: number;
}

export interface GridFocusHandle {
    /** Generation owned by the GridShell instance exposing this handle. */
    generation: number;
    /** Whether this mounted grid currently owns DOM focus. */
    has_focus(): boolean;
    /** Focus the mounted Glide grid; false while no DataEditor is available. */
    focus(): boolean;
    /** Pending-row identity under the active cell, captured before Save rekeys it. */
    pending_active_cell?(): {
        readonly pendingRowId: string;
        readonly sourceColumn: number;
    } | undefined;
    /** Source cell under the active cell, captured before a structural save renumbers it. */
    source_active_cell?(): {
        readonly sourceRow: number;
        readonly sourceColumn: number;
    } | undefined;
}

export interface SavedRowFocus {
    readonly sequence: number;
    readonly sheetIndex: number;
    readonly sourceRow: number;
    readonly sourceColumn: number;
    readonly restoreFocus: boolean;
}

/**
 * One-shot selection of a cell by row and column identity, such as Review
 * Changes' Go to cell, applied once this sheet's grid can place it.
 */
export interface CellFocus {
    readonly sequence: number;
    readonly sheetIndex: number;
    readonly row: RowIdentity;
    readonly column: ColumnIdentity;
}

/** One-shot stable pending-row cursor restoration across a GridShell remount. */
export interface PendingRowFocus {
    readonly sequence: number;
    readonly sheetIndex: number;
    readonly pendingRowId: string;
    readonly sourceColumn: number;
    readonly restoreFocus: boolean;
}

/** Whether focus belongs to this grid, including Glide's body-level editor portal. */
function grid_owns_focus(root: HTMLElement | null, active: Element | null): boolean {
    if (!(active instanceof HTMLElement)) return false;
    if (root?.contains(active)) return true;
    const portal = document.getElementById('portal');
    const overlay = active.closest('.gdg-clip-region');
    return portal !== null && overlay !== null && portal.contains(overlay);
}

export interface GridActionsHandle {
    /** Sheet this handle's grid is mounted for; guards stale-remount races. */
    sheet_index: number;
    select_all(): void;
    /** Loads the sheet's rows before serializing, so it resolves asynchronously. */
    copy_sheet(): Promise<void>;
    /** Copy the current cell selection as TSV, mirroring Glide's own Ctrl+C.
     *  No-op when nothing is selected. */
    copy_selection(): void;
    /** Select the next cell whose painted text contains `query`; see find-model.ts. */
    find(query: string, direction: FindDirection, inclusive: boolean): Promise<FindScanResult>;
    /** Stop any running find scan without moving the selection. */
    cancel_find(): void;
    /** Auto-fit Rows: measure every saved row of the view; see `scan_row_fits`. */
    scan_row_fits(on_progress?: (done: number, total: number) => void): Promise<RowFitScanOutcome>;
    /** Stop a running Auto-fit Rows scan, which then answers `cancelled`. */
    cancel_row_fit_scan(): void;
}

export interface PendingPreviewScroll {
    row: number;
    sequence: number;
}

/** Local half of a host-backed gesture over source and pending rows. */
export interface PendingHostGesture {
    /** Commit the pending-row mutation and one combined history action. */
    commit(source_changes: readonly HistoryChange[], label: string): boolean;
    /** Abandon the still-staged pending-row mutation after a host refusal. */
    cancel(): void;
}

interface RowResizePreview {
    row: number;
    /** Full selection materialized once when the drag finishes. */
    commit_rows: GridSelection['rows'] | null;
    /** Live preview selection. Like Glide columns, only active from its first row. */
    preview_rows: GridSelection['rows'] | null;
    /** The height the row is drawn at as the drag began (`geometry_row_height`). */
    start_height: number;
    /** Its height as stored, which the drawn one rounds and caps. */
    raw_start_height: number;
    height: number;
    /** `pending_selection_topology_key` as the drag began: which row a display index names. */
    topology_key: string;
    /** Which press in the window this is: see `window_press_count_ref`. */
    ordinal: number;
    /** The border moved at some point of the press, even if it came back. */
    moved: boolean;
}

/** Loader pages Auto-fit Rows loads and measures at a time. */
const ROW_FIT_SCAN_CHUNK_PAGES = 16;

/** How an Auto-fit Rows scan ended: see `scan_row_fits` in GridShell. */
export type RowFitScanOutcome =
    | { readonly kind: 'fitted'; readonly runs: readonly SourceRowHeightRun[] }
    | { readonly kind: 'cancelled' | 'changed' | 'unloaded' | 'fileChanged' | 'limit' };

/** What a row fit fits: see `fit_row_heights` in GridShell. */
type RowFitTarget =
    | { readonly border: number }
    | {
        readonly rows: readonly DisplayRowInterval[];
        /** `display_rows_key` when the rows were read. */
        readonly topology_key: string;
    };

/** A finished press on a row border, for telling a double-click from two drags. */
interface RowBorderPress {
    readonly row: number;
    readonly moved: boolean;
    readonly topology_key: string;
    readonly ordinal: number;
}

/**
 * Whether the last two presses on a row border were a double-click on `row`'s
 * border, the rule `border_was_double_clicked` keeps for columns: both on
 * it, neither moving it, no other press anywhere in between, and both on the
 * rows `topology_key` names now (an insert or an undo between the clicks can
 * put another row at that index).
 */
function row_border_was_double_clicked(
    presses: readonly RowBorderPress[],
    row: number,
    topology_key: string,
): boolean {
    const [last, previous] = presses;
    return last !== undefined
        && previous !== undefined
        && !last.moved
        && !previous.moved
        && last.row === row
        && previous.row === row
        && last.topology_key === topology_key
        && previous.topology_key === topology_key
        && last.ordinal === previous.ordinal + 1;
}

export interface GridShellProps {
    sheet_meta: SheetMeta;
    sheet_index: number;
    /** Workbook-wide recursive pending-result projection for this worksheet. */
    pending_formula_impact?: GridFormulaImpact;
    /** Raw calculation results keyed by canonical `row:column`. */
    formula_results?: ReadonlyMap<string, string>;
    /** Source-pending results retained beneath the current edit overlay. */
    source_formula_results?: ReadonlyMap<string, string>;
    cell_moves?: readonly XlsxFormulaCellMove[];
    /** Ordered unsaved cell moves, applied to formula source before display/edit. */
    formula_move_retargeter?: (
        formula: string,
        formulaSheetIndex: number,
        afterOrder?: number,
    ) => string;
    formula_reference_bases?: (
        value: string,
        additional_pending_rows?: number,
    ) => readonly PendingFormulaReferenceBasis[];
    /**
     * Every worksheet's layout and append band, which formulas render and
     * anchor against. Absent before the workbook's metadata arrives.
     */
    formula_anchor_workbook?: FormulaAnchorWorkbook;
    /** Calculation results are keyed by prospective `row:column` (see `prospective_formula_request`). */
    formula_results_prospective?: boolean;
    /**
     * The Pending Rows and Pending Columns of `target` that stored Formula
     * Anchors name, outside `target`'s own Pending Rows and Pending Columns
     * (the store reads those itself). Built once per structural action.
     */
    formula_anchor_references?: (target: WorksheetTarget) => ReferencedPendingIds;
    generation: number;
    /** Source revision the pending structural overlay was derived from. */
    source_generation: number;
    /**
     * The content digest of the file shown (`WorkbookSnapshot.sourceDigest`):
     * what a copy of an `.xlsx` cell records, so its paste clones the cell
     * only into the file it was taken from.
     */
    source_digest?: string;
    /** This window's Saves, through which a copy from before one still holds. */
    own_save_transitions?: OwnSaveTransitions;
    /**
     * Effective displayed row count (may be filtered).
     *
     * There is deliberately no `transformed` beside it any more, and the absence is worth
     * a sentence. The shell used to be told whether its display rows were a permutation
     * of source rows, and its three readers were all row-height suppressions — the resize
     * overlay's mount, hover-arming, multiline auto-grow. All three are gone: durable
     * heights are keyed by canonical source row and arrive already projected into display
     * space, so a permuted view is no different here from an unpermuted one. The merge
     * flattening the flag was also cited for is decided in App, which simply passes
     * `merges` empty. Nothing in a shell that reads a display-keyed projection and posts
     * display intervals needs to know which it is looking at; a future guard that thinks
     * it does is a display→source mapping trying to grow a second home.
     */
    row_count?: number;
    show_formatting: boolean;
    /** The toolbar fit is installed for this sheet. Fitting changes widths,
     * but must not disable word wrapping for capped, unsampled, or edited text. */
    auto_fit_active?: boolean;
    column_projection: ColumnProjection;
    /** Persisted widths keyed by canonical source column. */
    column_widths: Record<number, number>;
    /**
     * A finished column-width gesture: every source column it sized, once,
     * with the width it left each at, whether or not this window showed
     * another width for it before (its copy can be behind what is stored). A
     * border drag (with the columns Glide fans it out to) or a double-click
     * fit. Nothing is reported while a border is dragged: the widths are
     * drafts drawn here until the press ends.
     */
    on_columns_resized: (
        changes: readonly { readonly column: number; readonly width: number }[],
    ) => void;
    /**
     * Whether a resize the person just finished may be written now. App folds
     * the open cell editor first and says why when it may not. Asked before
     * the gesture stages or stores anything; absent means always.
     */
    size_gesture_may_start?: () => boolean;
    /**
     * Heights keyed by *display* row: the host's projection of the durable
     * source-keyed map into the coordinate space of the view currently installed. So
     * it is safe to read at a display row under any permutation, which is what makes
     * the row-resize affordances below unconditional.
     */
    row_heights: RowHeightOverrides;
    /**
     * Resizes committed here but not yet reflected in `row_heights`, newest last.
     * App owns their lifetime (they are void once the view generation moves); this
     * shell only reads them, over `row_heights`, via `resolved_row_height`.
     */
    row_height_overlay?: readonly RowHeightLayer[];
    /**
     * A completed resize, as the inclusive display-row intervals it named. Intervals
     * rather than an expanded row list because the committed rows are the user's whole
     * row selection, which can be select-all; and display rows rather than source rows
     * because the host is the only party that can map them — for a select-all those
     * rows were never loaded here. See the `setRowHeights` message.
     */
    on_row_resize: (
        rows: readonly DisplayRowInterval[],
        /** `null` resets the rows: each loses its custom height. */
        height: number | null,
        options: {
            /**
             * A resize or reset the person made, which becomes a step in undo
             * history. False for the row a committed multi-line edit grows.
             */
            readonly gesture: boolean;
            readonly on_result?: (applied: boolean) => void;
        },
    ) => void;
    /**
     * A row auto-fit (a double-click on a row border), as ascending runs of
     * source rows each with its own height (`null`: the row fits the default
     * and keeps no custom height). By source row because only resident rows
     * are fitted, and the grid knows theirs. A step in undo history.
     */
    on_row_fit?: (
        runs: readonly SourceRowHeightRun[],
        on_result?: (applied: boolean) => void,
    ) => void;
    merges: MergeRange[];
    preview_mode?: boolean;
    // Whether this panel holds the workbook's editing session. There is no mode
    // for the user to enter: App acquires the session behind the first editing
    // gesture (see `on_request_edit_session`) and releases it once nothing is
    // unsaved. Editing is only possible when csv_editable.
    editing_session_held?: boolean;
    /**
     * Ask App for the editing session, resolving once the host has granted or
     * refused it. Supplied only while the file can be edited and no session is
     * held, which is what makes cells accept an editing gesture before one
     * exists: the grid holds the gesture, asks, and runs it on the grant.
     * `quiet` marks a request the user did not make as an edit.
     */
    on_request_edit_session?: (quiet?: boolean) => Promise<boolean>;
    /**
     * Something only the grid can see has ended with nothing changed — an
     * editor closed, a menu dismissed — so App may release an empty session.
     */
    on_edit_session_idle?: () => void;
    /**
     * Takes a Save asked for while a paste waits for the rows it appends, and
     * returns what runs it once the pastes queued by then have ended. App
     * notes the Save's place among the person's gestures and the document it
     * was asked for, and runs it through its ordinary Save, which reaches
     * whichever grid is mounted then, or the next one to mount.
     */
    on_save_deferred_for_paste?: () => () => void;
    /** Diff toolbar toggle: dirty cells paint before/after instead of just the
     *  new value. App-owned so it survives Edit off/on within the session. */
    diff_mode?: boolean;
    /** Git compare mode: host posts a compareDiff page beside every rowData
     *  window; changed cells paint before/after and added/deleted rows get a
     *  band tint. Read-only — App withdraws editing when this is on. */
    git_compare?: boolean;
    /** Compare-mode header diffs for this sheet: promoted column names live
     *  outside the row space, so a header-only edit never reaches the per-cell
     *  diff. Changed headers are annotated in the column title instead. */
    compare_changed_column_names?: readonly { col: number; base: string }[];
    /** The sheet's header names, on either side, are too long to compare by
     *  text: changed columns say so instead of showing the original name. */
    compare_changed_column_names_too_long?: boolean;
    /** Parent-owned identity of the committed editing activation. It advances
     *  whenever a session is acquired or released. */
    edit_activation_id: number;
    csv_editable?: boolean;
    /**
     * Whether a highlight gesture is awaiting the host's acknowledgement.
     *
     * Cells stop OFFERING an editor for that window, on the same reasoning as
     * `save_in_flight`: a highlight round-trips through durable state, and it is
     * recorded only when the host's deltas come back, so an edit recorded while
     * one is outstanding would enter the history BEFORE the highlight the user
     * made first — undo would then revert the highlight when the user expected
     * their typing back. The window is one host round trip, and the highlight
     * panel is already disabled across it.
     *
     * The affordance only. The barrier that actually keeps such an edit out of
     * the history is App's `gestures_admitted`, which every recorded gesture
     * passes through — including the hyperlink dialog, which reaches the store
     * without consulting any editability flag here.
     */
    highlight_in_flight?: boolean;
    /**
     * A view request of this window is awaiting the host: a sort, filter, or
     * hide the person made, a column visibility write, or a view step's
     * replay. No cell opens an editor until it settles, for the reason above:
     * its history step is recorded, or moved, only on the host's answer.
     *
     * Unlike a highlight in flight it can last as long as a sort takes, so a
     * menu opened meanwhile lists the editing items it will list once the
     * request lands, disabled. Unlisting them would move the rest of the menu
     * under the pointer when it lands.
     *
     * The affordance only, as above; App's `gestures_admitted` is the barrier.
     */
    view_request_in_flight?: boolean;
    /**
     * A Header Row change is being prepared or is in flight. Its Pending Changes
     * move with it in one durable write, so no editing affordance opens until
     * it lands: like a highlight in flight, but App's own fence.
     */
    edits_paused?: boolean;
    /**
     * An edit gesture (a typed key, Delete, Enter, paste, cut, double-click)
     * met a cell that `edits_paused` alone keeps from taking it, so App can
     * say why nothing happened.
     */
    on_edit_paused_gesture?: () => void;
    /**
     * Cmd/Ctrl+S met cells App alone keeps from taking edits: App says why
     * nothing is saved. Refusal only; a Save is never started from here.
     */
    on_save_paused?: () => void;
    /** A host-backed append reservation is outstanding; all edits are fenced. */
    append_in_flight?: boolean;
    /**
     * The source's effective append row ceiling — `append_row_ceiling_for` on
     * the host, delivered through the snapshot capability. Defaults to
     * `MAX_SHEET_ROWS`, the value every format shared before the ceiling
     * became a property of the profile; delimited sources pass Infinity.
     */
    append_row_ceiling?: number;
    /**
     * This worksheet's entry of the snapshot's `structuralEditing`
     * capability. Absent when structural editing is off, which hides the row
     * Delete and Restore items and keeps "Remove pending rows".
     */
    structural_support?: WorksheetStructuralSupport;
    /** How this sheet's cells are edited ('markdown' for xlsx). Default 'plain'. */
    edit_syntax?: EditSyntax;
    edit_session_id?: string;
    /** Workbook-wide durable order high-water mark, including inactive sheets. */
    value_edit_order_floor?: number;
    /** App-owned operation survives generation-keyed GridShell remounts. */
    save_operation?: CsvSaveOperation;
    save_lifecycle?: CsvSaveLifecycle;
    /** App owns workbook-wide operation construction and host posting. */
    on_save_request?: () => CsvSaveOperation | undefined;
    initial_edits?: Record<string, string | DirtyEntry>;
    /**
     * App-owned dirty map. Its lifetime is the edit session, so committed edits
     * outlive this generation-keyed mount; without it the shell falls back to a
     * mount-scoped store seeded from `initial_edits`.
     */
    edit_session?: EditSessionStore;
    /** Session-owned structural rows; never folded into source-keyed edits. */
    pending_row_store?: PendingRowStore;
    /** App-owned so an uncommitted composer draft survives a grid remount. */
    append_composer_draft?: AppendComposerDraft;
    on_append_composer_draft_change?: (draft: AppendComposerDraft) => void;
    /** Admit one atomic append gesture against the current source generation. */
    on_append_rows?: (count: number) => Promise<AppendRowsAdmission | undefined>;
    /** Admit one row insert against the current source generation. */
    on_insert_rows?: (request: StructuralInsertRequest) => Promise<StructuralInsertAdmission | undefined>;
    /** Ask the host to admit a column insert; resolves undefined when it is refused. */
    on_insert_columns?: (
        request: StructuralColumnInsertRequest,
    ) => Promise<StructuralColumnInsertAdmission | undefined>;
    /**
     * The workbook's undo history. Hoisted like `edit_session`, and for a
     * stronger reason: history spans every sheet, so it cannot live in a shell
     * that is mounted per sheet and keyed by generation. A consumer without one
     * (the shell's own tests) edits exactly as before, unrecorded.
     */
    history_store?: HistoryStore;
    /**
     * Whether a new edit gesture may start. Absent means always.
     *
     * Carries the replay reservation down: while an undo is in flight, a keystroke
     * would be planned against a state the replay is about to move.
     */
    gestures_admitted?: () => boolean;
    /**
     * Whether a press of Undo or Redo is waiting to be carried out. A getter
     * and not a rendered value: the hold is in force in the task that makes
     * it, and a key repeat or a click in that same task must already meet it.
     *
     * Read where an editor is asked for and where a Save is, which it
     * refuses; and where a gesture the other gates have already refused
     * (a delete, fill or cut; a row or column structure action; a highlight)
     * says why, through `on_history_hold_gesture`. A gesture made during a
     * hold opens no editor and saves nothing: it was made after the press,
     * and the press must not undo it. It does
     * not enter `editable_cells` or `edit_armed`, and touches no cell's
     * `editable`: the work the press waits for needs the grid editable, and
     * that flag is also the writability a paste made before the press reads.
     */
    history_press_held?: () => boolean;
    /** A key, a double click, or a Save was refused for `history_press_held`, so App can say so. */
    on_history_hold_gesture?: () => void;
    /**
     * The ticket a gesture takes when it is made, and the way its later
     * continuation shows it at App's gates: work made before a waiting press
     * is still recorded, work made after it is not. Both stable.
     */
    gesture_ticket?: () => number;
    with_gesture_ticket?: <T>(ticket: number, run: () => T) => T;
    /** Keys held for an editor have landed in one, or will not: see `typing_pending`. */
    on_held_typing_end?: () => void;
    /**
     * A gesture that took `ticket` ended without recording anything: its
     * session was refused, its view moved, or it was refused when it ran. A
     * press of Undo or Redo made after it, and held behind it, was for its
     * step; App drops that press rather than let it undo the step under it.
     */
    on_gesture_unrecorded?: (ticket: number | undefined) => void;
    /**
     * Source-keyed keys the host refused the last save over. Unioned into the
     * informational tint so a `baseMismatch` cell is visibly marked even when the
     * webview cannot inspect its non-resident row. A
     * `rowsRemoved` key has no cell to tint (its row is past `row_count`), which is
     * why the banner names its row numbers instead.
     */
    host_rejected_keys?: readonly string[];
    /** Current file sides returned by save-time validation for non-resident edits. */
    host_observed_bases?: Readonly<Record<string, CsvObservedFileBase>>;
    on_editing_change?: (status: EditingStatus) => void;
    // App provides this ref; GridShell populates it with imperative save/discard
    // actions so App's toolbar + file-change review can drive editing that lives here.
    editing_ref?: MutableRefObject<EditingHandle | null>;
    // App provides this ref; GridShell populates it with a function that measures
    // loaded rows and returns fitted column widths (null when nothing is loaded).
    auto_fit_ref?: MutableRefObject<(() => Record<number, number> | null) | null>;
    /** Auto-fit widths for the visible Pending Columns, by Pending Column ID. */
    pending_auto_fit_ref?: MutableRefObject<(() => Record<string, number>) | null>;
    /** Notifies App when a deferred auto-fit may have become measurable. */
    on_auto_fit_sample_change?: () => void;
    /** App-owned bridge for restoring focus after generation-keyed remounts. */
    grid_focus_ref?: MutableRefObject<GridFocusHandle | null>;
    /** App-owned bridge for sheet-tab actions (select all / copy sheet). */
    grid_actions_ref?: MutableRefObject<GridActionsHandle | null>;
    /**
     * Where an undo or redo landed, retained by App across the sheet switch and
     * the generation-keyed remount a cross-sheet replay causes.
     *
     * Declarative rather than a method on `grid_actions_ref`: that handle carries
     * repeatable user actions, while this is a one-shot state transition with a
     * correlation that has to survive a remount to be delivered at all.
     */
    history_focus?: PendingHistoryFocus | null;
    /** Clears the App-owned request, reporting what the grid was able to do. */
    on_history_focus_applied?: (sequence: number, outcome: HistoryFocusOutcome) => void;
    /** One-shot source-keyed cursor restoration after a saved pending row is rekeyed. */
    saved_row_focus?: SavedRowFocus | null;
    on_saved_row_focus_applied?: (
        sequence: number,
        visible: boolean | null,
    ) => void;
    /** Stable pending-row cursor captured before a source-refresh remount. */
    pending_row_focus?: PendingRowFocus | null;
    on_pending_row_focus_applied?: (sequence: number, visible: boolean) => void;
    /** A cell to select by identity; `visible` is false when this view cannot show it. */
    cell_focus?: CellFocus | null;
    on_cell_focus_applied?: (sequence: number, visible: boolean) => void;
    /**
     * This sheet's mapping generation, for checking a host-resolved focus against
     * the view actually installed. A projection resolved against a mapping that
     * has since moved names rows that are no longer the ones the replay touched.
     */
    mapping_generation?: number;
    /** Latest preview scroll request, retained by App across GridShell remounts. */
    pending_preview_scroll?: PendingPreviewScroll | null;
    /** Clears the App-owned request only after Glide accepts the scroll. */
    on_preview_scroll_applied?: (sequence: number) => void;
    /** Reports the latest user-visible preview row to App across remounts. */
    on_preview_visible_row_change?: (row: number) => void;
    /** Pixel offset captured by App before this generation-keyed mount. */
    initial_scroll_position?: ScrollPosition;
    /** Reports the worksheet's exact pixel offset so App can restore a remount. */
    on_scroll_position_change?: (position: ScrollPosition) => void;
    transform_state?: SheetTransformState;
    transform_sections?: boolean;
    /**
     * Transforms are refused only while a session claim is in flight. Menus
     * show their transform items through it, disabled, so a menu that acquires
     * the session as it opens keeps the same items while the grant lands.
     */
    transform_waits_for_claim?: boolean;
    transform_pending?: boolean;
    /**
     * Whether the sort, filter, and Hide rows controls wait: a replay or a
     * restore is in flight on the sheet. The person's own request in flight,
     * hides included, does not hold them, because a new choice replaces it. Defaults to
     * `transform_pending`.
     */
    transform_choice_pending?: boolean;
    /**
     * The rules the transform in flight will install. Menus offer their items
     * by these, so an item does not appear or vanish under the pointer when the
     * transform lands; `transform_choice_pending` decides whether they are
     * disabled.
     */
    pending_transform_target?: SheetTransformState;
    on_transform_change?: (state: SheetTransformState) => void;
    on_open_filter?: (
        source_column: number,
        anchor: { left: number; top: number },
        restore_focus: () => void,
    ) => void;
    on_hide_column?: (source_column: number) => void;
    on_hide_columns?: (source_columns: number[]) => void;
    on_hide_rows?: (display_rows: DisplayRowInterval[]) => void;
    can_promote_row_to_header?: boolean;
    /** A transform is in flight on some sheet: "Use row as header" is shown disabled. */
    promote_row_to_header_waits?: boolean;
    on_promote_row_to_header?: (display_row: number) => void;
    /** Focus recovery target when hiding the final visible header removes Glide. */
    on_focus_columns?: () => void;
    cell_highlights?: SheetCellHighlightState;
    on_highlight_selection?: (
        selection: CellHighlightSelection,
        mutation: CellHighlightMutation,
        pending_gesture?: PendingHostGesture,
    ) => void;
    on_highlight_selection_available_change?: (available: boolean) => void;
    highlight_ref?: MutableRefObject<HighlightSelectionHandle | null>;
    /** The row the selection is on, when it is a file row; see `HeaderRowChoice`. */
    on_header_row_choice_change?: (choice: HeaderRowChoice | undefined) => void;
}

/** On a sheet of heavy rows (one-row pages, perhaps), the most pages of merge
 * anchors above the view kept resident with it, besides the view's own pages. */
export const MAX_HEAVY_VIEW_ANCHORS = 8;

/**
 * Glide DataEditor wrapper (Phase D): virtualized rows fed by the paged loader,
 * lettered columns from sheet meta, VS Code theming, scroll-driven fetching,
 * column-resize persistence, per-row variable heights, and merge-aware cells via
 * {@link build_grid_cell} (native span for horizontal merges; vertical/2D merges
 * blank here and painted by the overlay). Read-only; editing/selection restored
 * in Phase E.
 */
export function GridShell({
    sheet_meta,
    sheet_index,
    pending_formula_impact,
    formula_results,
    source_formula_results,
    formula_move_retargeter,
    cell_moves,
    formula_reference_bases,
    formula_anchor_workbook,
    formula_results_prospective = false,
    formula_anchor_references,
    generation,
    source_generation,
    source_digest,
    own_save_transitions,
    row_count: source_row_count = sheet_meta.rowCount,
    show_formatting,
    auto_fit_active = false,
    column_projection: base_column_projection,
    column_widths,
    on_columns_resized,
    size_gesture_may_start,
    row_heights,
    row_height_overlay,
    on_row_resize,
    on_row_fit,
    merges,
    preview_mode = false,
    editing_session_held = false,
    on_request_edit_session,
    on_edit_session_idle,
    on_save_deferred_for_paste,
    diff_mode = false,
    git_compare = false,
    compare_changed_column_names,
    compare_changed_column_names_too_long = false,
    edit_activation_id,
    csv_editable = false,
    highlight_in_flight = false,
    view_request_in_flight = false,
    edits_paused = false,
    on_edit_paused_gesture,
    on_save_paused,
    append_in_flight = false,
    append_row_ceiling = MAX_SHEET_ROWS,
    structural_support,
    edit_syntax = 'plain',
    edit_session_id,
    value_edit_order_floor = 0,
    save_operation,
    save_lifecycle = { revision: 0, state: 'idle' },
    on_save_request = () => undefined,
    initial_edits,
    edit_session,
    pending_row_store,
    append_composer_draft,
    on_append_composer_draft_change,
    on_append_rows,
    on_insert_rows,
    on_insert_columns,
    history_store,
    gestures_admitted,
    history_press_held,
    on_history_hold_gesture,
    gesture_ticket,
    with_gesture_ticket,
    on_held_typing_end,
    on_gesture_unrecorded,
    host_rejected_keys,
    host_observed_bases,
    on_editing_change,
    editing_ref,
    auto_fit_ref,
    pending_auto_fit_ref,
    on_auto_fit_sample_change,
    grid_focus_ref,
    grid_actions_ref,
    history_focus = null,
    on_history_focus_applied = () => {},
    saved_row_focus = null,
    on_saved_row_focus_applied = () => {},
    pending_row_focus = null,
    on_pending_row_focus_applied = () => {},
    cell_focus = null,
    on_cell_focus_applied = () => {},
    mapping_generation = 1,
    pending_preview_scroll = null,
    on_preview_scroll_applied = () => {},
    on_preview_visible_row_change = () => {},
    initial_scroll_position,
    on_scroll_position_change = () => {},
    transform_state = EMPTY_TRANSFORM,
    transform_sections = false,
    transform_waits_for_claim = false,
    transform_pending = false,
    transform_choice_pending = transform_pending,
    pending_transform_target,
    on_transform_change = () => {},
    on_open_filter = () => {},
    on_hide_column = () => {},
    on_hide_columns = () => {},
    on_hide_rows = () => {},
    can_promote_row_to_header = false,
    promote_row_to_header_waits = false,
    on_promote_row_to_header = () => {},
    on_focus_columns = () => {},
    cell_highlights,
    on_highlight_selection = () => {},
    on_highlight_selection_available_change,
    highlight_ref,
    on_header_row_choice_change,
}: GridShellProps): React.JSX.Element {
    // The Worksheet Layout's columns: display columns follow column identity
    // (`s:<n>`, `p:<id>`), so widths, sorts, filters, selection, and find
    // stay on their column wherever it moves.
    const fallback_pending_store_ref = useRef<PendingRowStore | null>(null);
    if (pending_row_store === undefined && fallback_pending_store_ref.current === null) {
        fallback_pending_store_ref.current = create_pending_row_store({
            session_id: edit_session_id,
        });
    }
    const pending_store = pending_row_store ?? fallback_pending_store_ref.current!;
    const subscribe_column_layout = useCallback(
        (listener: () => void) => pending_store.subscribe(() => listener()),
        [pending_store],
    );
    const read_column_layout = useCallback(() => pending_store.snapshot().columnLayout, [pending_store]);
    const column_layout = useSyncExternalStore(subscribe_column_layout, read_column_layout, read_column_layout);
    const column_layout_key = column_layout === undefined ? '' : JSON.stringify(column_layout);
    const column_projection = useMemo(
        () => with_column_layout(base_column_projection, sheet_meta.columnCount, column_layout),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [base_column_projection, sheet_meta.columnCount, column_layout_key],
    );
    const visible_source_columns = column_projection.visible_to_source;
    const projected_columns = column_projection.columns;
    const column_layout_index = useMemo(
        () => index_column_layout(column_layout ?? source_column_layout(sheet_meta.columnCount)),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [column_layout_key, sheet_meta.columnCount],
    );
    const display_column_count = visible_source_columns.length;
    const has_visible_columns = display_column_count > 0;
    const loader = use_row_loader(
        sheet_index,
        source_row_count,
        generation,
        has_visible_columns,
        sheet_meta.columnCount,
        sheet_meta.estimatedRowBytes,
    );
    const {
        theme,
        highContrast: high_contrast,
        dirtyBg: dirty_bg,
        conflictBg: conflict_bg,
        diffDeletedFg: diff_deleted_fg,
        diffAddedFg: diff_added_fg,
        diffMovedFg: diff_moved_fg,
    } = use_vscode_theme();
    // Stable object for build_grid_cell / the paint closure's dep array.
    const diff_colors = useMemo(
        () => ({ deleted: diff_deleted_fg, added: diff_added_fg }),
        [diff_deleted_fg, diff_added_fg],
    );
    // Band tints for whole added/deleted rows, derived from the same theme
    // foregrounds as the diff text so they track the active theme together.
    const compare_row_bgs = useMemo(
        () => ({
            added: tint_from_color(diff_added_fg, COMPARE_BAND_ALPHA, COMPARE_ADDED_BG_FALLBACK),
            deleted: tint_from_color(
                diff_deleted_fg, COMPARE_BAND_ALPHA, COMPARE_DELETED_BG_FALLBACK),
            // No separate literal fallback: diff_moved_fg is itself already a
            // resolved color rather than a theme variable that may be missing.
            moved: tint_from_color(diff_moved_fg, COMPARE_BAND_ALPHA, diff_moved_fg),
        }),
        [diff_added_fg, diff_deleted_fg, diff_moved_fg],
    );
    // The configured font size, resolved once from the theme so cell painting,
    // canvas measurement, and default row heights all agree.
    const font_size_px = theme_font_size_px(theme);
    // Clamped like every drawn height (`geometry_row_height`), so the number
    // handed to the grid, the index, the merge and wrap checks and the fit's
    // "is it the default" all see one value.
    const default_row_height = geometry_row_height(default_row_height_for_font(font_size_px), DEFAULT_ROW_HEIGHT_PX);
    const grid_ref = useRef<DataEditorRef | null>(null);
    // Saving folds a link dialog through this handle before snapshotting the
    // workbook, just as it folds Glide's cell overlay through read_live_edit.
    const hyperlink_dialog_ref = useRef<HyperlinkDialogHandle | null>(null);
    const hyperlink_dialog_pin_ref = useRef<symbol | null>(null);
    // The file shown, which a copy records and a paste's clone is checked
    // against; read through a ref by callbacks that outlive a render.
    const source_digest_ref = useRef(source_digest);
    source_digest_ref.current = source_digest;
    const hyperlink_focus_restore_epoch_ref = useRef(0);
    const grid_root_ref = useRef<HTMLDivElement | null>(null);
    const row_resize_ref = useRef<RowResizeOverlayHandle | null>(null);
    const row_resize_preview_ref = useRef<RowResizePreview | null>(null);
    /** The last two finished presses on a row border, newest first. */
    const row_border_presses_ref = useRef<readonly RowBorderPress[]>([]);
    const [row_resize_preview, set_row_resize_preview] =
        useState<RowResizePreview | null>(null);
    const visible_ref = useRef<Rectangle>({ x: 0, y: 0, width: 0, height: 0 });
    const last_preview_row = useRef<number | null>(null);
    const applied_preview_sequence_ref = useRef<number | null>(null);
    const preview_restore_not_before_ref = useRef(0);
    const preview_restore_timer_ref = useRef<number | null>(null);
    const preview_restore_token_ref = useRef(0);

    // True for the duration of this shell's own focus call, whose focus event
    // Glide handles synchronously. See `on_grid_selection_change`.
    const focusing_grid_ref = useRef(false);
    const focus_grid = useCallback((): boolean => {
        focusing_grid_ref.current = true;
        try {
            // Glide's ref can exist before its internal focus target is wired after a
            // remount. Prefer the mounted tabbable element itself.
            const target = grid_root_ref.current?.querySelector<HTMLElement>(
                '[tabindex="0"]',
            );
            if (target) {
                target.focus();
                if (document.activeElement === target) return true;
            }
            const grid = grid_ref.current;
            if (!grid) return false;
            grid.focus();
            return grid_owns_focus(grid_root_ref.current, document.activeElement);
        } finally {
            focusing_grid_ref.current = false;
        }
    }, []);

    // Controlled selection. We intercept every change to snap it onto whole
    // merges (a click/drag landing on a covered cell selects the merge block);
    // native Ctrl+C then copies the rectangle via `getCellsForSelection`.
    const [grid_selection, set_grid_selection] = useState<GridSelection>({
        columns: CompactSelection.empty(),
        rows: CompactSelection.empty(),
    });
    const grid_selection_ref = useRef(grid_selection);
    grid_selection_ref.current = grid_selection;
    const pending_projection_ref = useRef<PendingRowProjection>(null!);
    const committed_pending_projection_ref = useRef<PendingRowProjection | null>(null);
    const committed_pending_projection_key_ref = useRef<string | null>(null);
    const pending_topology_selection_ref = useRef<PendingTopologySelectionSnapshot | null>(null);
    const deferred_pending_topology_selection_ref =
        useRef<DeferredPendingTopologySelection | null>(null);

    // Right-click context menu, anchored at client coords with the cell that was
    // clicked (merge-snapped). Null when closed.
    const suppress_menu_restore_ref = useRef(false);
    const [context_menu, set_context_menu] = useState<({
        kind: 'cell';
        x: number;
        y: number;
        row: number;
        display_col: number;
        /** Undefined for a cell in a Pending Column. */
        source_col: number | undefined;
    } | {
        kind: 'header';
        x: number;
        y: number;
        display_col: number;
        /** Undefined for a Pending Column. */
        source_col: number | undefined;
        /** The column's identity and the structure selection, captured at open. */
        structure: ColumnStructureSelection;
    } | {
        kind: 'multi-column';
        x: number;
        y: number;
        /** Selected display columns (ascending) snapshotted at menu-open time. */
        display_cols: number[];
        /** Matching canonical source columns, in display order; Pending Columns have none. */
        source_cols: number[];
        structure: ColumnStructureSelection;
    } | {
        kind: 'row';
        x: number;
        y: number;
        row: number;
        row_number: number;
        selected_row_count: number;
        /** Raw host display intervals, captured before structural compression. */
        source_display_rows: DisplayRowInterval[];
        /**
         * The grid rows the menu acts on, Pending Rows included, and the
         * `display_rows_key` they were read under: what Copy copies and
         * Auto-fit fits while that key still holds.
         */
        display_rows: { readonly rows: DisplayRowInterval[]; readonly topology_key: string };
        /** Whether one of those rows can be fitted: Auto-fit is offered. */
        can_fit_rows: boolean;
        /** Stable structural identities captured when the menu opened. */
        pending_row_ids: string[];
        tail_removal_source_rows: number[];
        /** Row identities for Delete and Restore, when structural editing is on. */
        structure?: RowStructureSelection;
    }) | null>(null);

    // The rules asked for: what a transform in flight will install, or what is
    // installed. A choice is built from these and the controls show them, so a
    // second choice made while the first is in flight keeps the first.
    const requested_transform_state = transform_pending
        ? pending_transform_target ?? transform_state
        : transform_state;
    const sort_metadata = useMemo(
        () => header_sort_metadata(requested_transform_state.sort),
        [requested_transform_state.sort],
    );
    const show_sort_priority = requested_transform_state.sort.length > 1;
    const draw_header: DrawHeaderCallback = useCallback((args, draw_content) => {
        draw_content();
        const source_column = visible_source_columns[args.columnIndex];
        const entry = source_column === undefined
            ? undefined
            : sort_metadata.get(source_column);
        if (entry) {
            draw_sort_glyphs(
                args.ctx,
                args.rect,
                args.theme,
                entry,
                show_sort_priority,
            );
        }
    }, [show_sort_priority, sort_metadata, visible_source_columns]);

    const merge_index = useMemo(() => new MergeIndex(merges), [merges]);
    // The vendored grid owns merge behavior (rendering, selection snapping,
    // navigation, copy blanking) from this one prop, in display coordinates.
    // App withholds merges (`merges={[]}`) whenever a transform or hidden
    // column makes display differ from source, so source coordinates *are*
    // display coordinates here — mapped 1:1, not projected. A partial
    // projection would be worse than none: it could map an anchor column
    // while leaving the width in source space.
    const merged_ranges = useMemo<Rectangle[]>(() => merges.map((m) => ({
        x: m.startCol,
        y: m.startRow,
        width: m.endCol - m.startCol + 1,
        height: m.endRow - m.startRow + 1,
    })), [merges]);
    // Only multi-row merges can have an anchor row above the viewport; filter
    // once so the per-scroll preload scan walks just these, not the (capped at
    // 10k) full list.
    const vertical_merged_ranges = useMemo(
        () => merged_ranges.filter((m) => m.height > 1),
        [merged_ranges],
    );
    const source_column_for_display = useCallback(
        (display_column: number) => visible_source_columns[display_column],
        [visible_source_columns],
    );
    const display_column_for_source = useCallback(
        (source_column: number) => column_projection.source_to_visible[source_column],
        [column_projection.source_to_visible],
    );

    const {
        ensure_row_intervals,
        get_merge_anchor,
        ensure_rows_loaded,
        repage_count,
        rows_unavailable,
        row_bytes,
        get_row_bytes,
        trim_rows,
        pin_rows,
        unpin_rows,
        get_row,
        get_source_row,
        get_cell_raw_for_source,
        get_cell_for_source,
        get_display_row_for_source,
        get_compare_status,
        get_compare_base,
        sample_loaded_rows,
        get_page_size,
        get_max_resident_pages,
        is_row_withheld,
        resident_row_ranges,
        present_saved_cells,
        restore_saved_cells,
        saved_cells_active,
        loaded_generation,
        version,
    } = loader;
    const lifecycle_operation = save_lifecycle.state === 'active'
        && save_lifecycle.operation.editSessionId === edit_session_id
        ? save_lifecycle.operation
        : undefined;
    const restored_save_operation = save_operation?.editSessionId === edit_session_id
        ? save_operation
        : lifecycle_operation;
    const worksheet_payload = useCallback((operation: CsvSaveOperation | undefined) =>
        operation && save_operation_worksheet(
            operation,
            sheet_index,
            sheet_meta.name,
            sheet_meta.worksheetId,
        ), [sheet_index, sheet_meta.name, sheet_meta.worksheetId]);
    const restored_worksheet = useMemo(
        () => worksheet_payload(restored_save_operation),
        [restored_save_operation, worksheet_payload],
    );
    // Fallback for a consumer that doesn't hoist the session store (the shell's
    // own tests). Lazy so `resolve_csv_save_hydration` runs once at store
    // creation rather than on every render; its live job is session filtering at
    // mount, which grid-shell-save.test.ts covers.
    const fallback_store_ref = useRef<EditSessionStore | null>(null);
    if (edit_session === undefined && fallback_store_ref.current === null) {
        fallback_store_ref.current = create_edit_session_store(
            { session_id: edit_session_id },
            resolve_csv_save_hydration(
                { authoritative: save_lifecycle, operation: save_operation },
                edit_session_id,
                sheet_index,
                sheet_meta.name,
                sheet_meta.worksheetId,
                initial_edits,
            ),
        );
    }
    const store = edit_session ?? fallback_store_ref.current!;

    // --- Saved presentation (saved-presentation.ts) --------------------------
    // The Save this grid proposed, against the rows it then held.
    const saved_presentation_proposal_ref = useRef<SavedPresentationProposal | undefined>(undefined);
    // Read through a ref where an effect must not re-run when it changes.
    const loaded_generation_ref = useRef(loaded_generation);
    loaded_generation_ref.current = loaded_generation;
    // The success revision of the Save whose cells are shown, if any.
    const saved_presentation_revision_ref = useRef<number | undefined>(undefined);
    const restore_saved = useCallback((): boolean => {
        saved_presentation_revision_ref.current = undefined;
        if (!restore_saved_cells()) return false;
        // Cells changed text: a Find scan under way is stale, and a tooltip
        // measured over a saved cell would go on showing it.
        find_epoch_ref.current += 1;
        hide_cell_tooltip_ref.current();
        return true;
    }, [restore_saved_cells]);
    const present_saved = useCallback((
        operation: CsvSaveOperation,
        facts: SavedPresentationFacts,
    ): boolean => {
        const proposal = saved_presentation_proposal_ref.current;
        if (proposal?.save_request_id === operation.saveRequestId) {
            saved_presentation_proposal_ref.current = undefined;
        }
        const worksheet = worksheet_payload(operation);
        const xlsx_editing = edit_syntax === 'markdown';
        const refusal = saved_presentation_refusal({
            operation,
            worksheet,
            proposal,
            generation: loaded_generation(),
            facts,
            xlsx_editing,
            header_source_row: sheet_meta.excelFirstRowHeader?.active === true
                ? sheet_meta.excelFirstRowHeader.sourceRow ?? 0
                : undefined,
            remaining_dirty: store.snapshot().size,
        });
        if (refusal !== undefined || worksheet === undefined) return false;
        const patches = new Map<number, Map<number, SavedCellPatch>>();
        const moved_away = format_move_source_orders(Object.entries(worksheet.dirtyEdits));
        for (const [key, dirty] of Object.entries(worksheet.dirtyEdits)) {
            const [row, column] = key.split(':').map(Number) as [number, number];
            let columns = patches.get(row);
            if (columns === undefined) patches.set(row, columns = new Map());
            columns.set(column, (loaded) => {
                const original = moved_presentation_cell(loaded, dirty, moved_away.get(key), source_digest_ref.current);
                // As the dirty overlay showed it with formatting on, which is
                // how the reload will show it; the raw value is what was typed.
                const overlay = dirty_value_overlay_fields(dirty, false, true, original, xlsx_editing);
                // A number reads back in its own form (`1e3` as `1000`), and
                // Formatting off shows the raw value. Styled text that needs
                // its runs is written as text and keeps its spelling.
                const raw = xlsx_editing && !dirty_requires_rich_text(dirty, original)
                    ? xlsx_number_read_back(dirty.value) ?? dirty.value
                    : dirty.value;
                return {
                    ...(original ?? BLANK_XLSX_CELL),
                    raw: raw === '' ? null : raw,
                    formatted: overlay?.dirty_display ?? dirty.value,
                    richText: overlay?.dirty_rich,
                    numericRaw: undefined,
                    rawType: undefined,
                    comparisonKey: undefined,
                    filterKey: undefined,
                    rawByteLength: undefined,
                    formula: undefined,
                    formulaResultPending: undefined,
                    xlsxIsoDate: undefined,
                };
            });
        }
        present_saved_cells(patches);
        saved_presentation_revision_ref.current = facts.revision;
        find_epoch_ref.current += 1;
        hide_cell_tooltip_ref.current();
        return true;
    }, [
        edit_syntax,
        loaded_generation,
        present_saved_cells,
        sheet_meta.excelFirstRowHeader,
        store,
        worksheet_payload,
    ]);
    const saved_refresh_ended = useCallback((revision: number) => {
        const shown = saved_presentation_revision_ref.current;
        if (shown !== undefined && revision >= shown) restore_saved();
    }, [restore_saved]);
    // An entry that reaches this worksheet while saved cells are shown (an
    // Undo replay, a recovered or peer snapshot) took its base elsewhere; show
    // the rows it was made against.
    useLayoutEffect(() => {
        if (saved_cells_active() && store.snapshot().size > 0) restore_saved();
    });
    const pending_store_changes_ref = useRef<PendingRowStoreChange>({ kind: 'reset' });
    const pending_topology_revision_ref = useRef(0);
    const pending_payload_revision_ref = useRef(0);
    const subscribe_pending_store = useCallback((listener: () => void) =>
        pending_store.subscribe((change) => {
            if (change.kind === 'reset' && pending_projection_ref.current !== null) {
                // Store listeners run synchronously after the mutation and before
                // React replaces the rendered snapshot. Capture the selection
                // against the old projection here, while its pending-row accessor
                // still reads the prior `pending_rows_ref` value.
                const projection = pending_projection_ref.current;
                const selection = grid_selection_ref.current;
                const candidates = pending_store.snapshot().tailRemovals.map((removal) => ({
                    identity: {
                        kind: 'source' as const,
                        sourceRow: removal.sourceRow,
                    },
                }));
                pending_topology_selection_ref.current =
                    capture_pending_topology_selection(selection, projection, candidates);
                const prior_deferred = deferred_pending_topology_selection_ref.current;
                const candidate_source_rows = new Set(candidates.flatMap((candidate) =>
                    candidate.identity.kind === 'source'
                        ? [candidate.identity.sourceRow]
                        : []));
                const has_unresolved_candidate = candidates.some((candidate) =>
                    projection.display_row_for_identity(candidate.identity) === undefined);
                const merged_candidates = prior_deferred === null
                    ? candidates
                    : [...new Map([
                        ...prior_deferred.candidates,
                        ...candidates,
                    ].map((candidate) => [
                        candidate.identity.kind === 'source'
                            ? `source:${candidate.identity.sourceRow}`
                            : `pending:${candidate.identity.pendingRowId}`,
                        candidate,
                    ])).values()];
                deferred_pending_topology_selection_ref.current = prior_deferred !== null
                    ? {
                        ...prior_deferred,
                        activeCandidateSourceRows: candidate_source_rows,
                        candidates: merged_candidates,
                    }
                    : has_unresolved_candidate
                        ? {
                            selection,
                            projection,
                            topologyKey: committed_pending_projection_key_ref.current,
                            activeCandidateSourceRows: candidate_source_rows,
                            candidates,
                        }
                        : null;
            }
            const accumulated = pending_store_changes_ref.current;
            if (change.kind === 'reset' || accumulated.kind === 'reset') {
                pending_store_changes_ref.current = { kind: 'reset' };
                pending_topology_revision_ref.current += 1;
            } else {
                const rows = new Map(accumulated.rows.map((row) => [row.id, row]));
                for (const row of change.rows) rows.set(row.id, row);
                pending_store_changes_ref.current = { kind: 'rows', rows: [...rows.values()] };
            }
            pending_payload_revision_ref.current += 1;
            listener();
        }), [pending_store]);
    const pending_rows = useSyncExternalStore(
        subscribe_pending_store,
        pending_store.snapshot,
        pending_store.snapshot,
    );
    const pending_rows_ref = useRef(pending_rows);
    pending_rows_ref.current = pending_rows;
    const pending_payload_revision = pending_payload_revision_ref.current;
    const source_display_request_sequence_ref = useRef(0);
    const [resolved_source_display_rows, set_resolved_source_display_rows] = useState<{
        readonly generation: number;
        readonly mappingGeneration: number;
        readonly rows: ReadonlyMap<number, number | null>;
    }>({ generation: -1, mappingGeneration: -1, rows: new Map() });
    const source_display_query_rows = useMemo(() => [...new Set([
        ...pending_rows.tailRemovals.map((removal) => removal.sourceRow),
        ...(deferred_pending_topology_selection_ref.current?.candidates.flatMap(
            (candidate) => candidate.identity.kind === 'source'
                ? [candidate.identity.sourceRow]
                : [],
        ) ?? []),
        ...(saved_row_focus !== null
            && saved_row_focus.sheetIndex === sheet_index
            && saved_row_focus.sourceRow < sheet_meta.sourceRowCount
            ? [saved_row_focus.sourceRow]
            : []),
        ...(cell_focus !== null
            && cell_focus.sheetIndex === sheet_index
            && cell_focus.row.kind === 'source'
            ? [cell_focus.row.sourceRow]
            : []),
    ])].sort((left, right) => left - right), [
        cell_focus,
        pending_rows.tailRemovals,
        saved_row_focus,
        sheet_index,
        sheet_meta.sourceRowCount,
    ]);
    useEffect(() => {
        const queried_source_rows = new Set(source_display_query_rows);
        set_resolved_source_display_rows((current) => ({
            generation,
            mappingGeneration: mapping_generation,
            rows: current.generation === generation
                && current.mappingGeneration === mapping_generation
                ? new Map([...current.rows].filter(([source_row]) =>
                    queried_source_rows.has(source_row)))
                : new Map(),
        }));
        if (source_display_query_rows.length === 0 || transform_pending) return;
        const request_id = [
            'source-display-rows',
            sheet_index,
            ++source_display_request_sequence_ref.current,
        ].join(':');
        const handler = (event: MessageEvent) => {
            const message = event.data as HostMessage;
            if (
                message?.type !== 'sourceDisplayRows'
                || message.requestId !== request_id
                || message.sheetIndex !== sheet_index
                || message.generation !== generation
                || message.mappingGeneration !== mapping_generation
                || message.sourceRows.length !== message.displayRows.length
            ) return;
            set_resolved_source_display_rows({
                generation,
                mappingGeneration: mapping_generation,
                rows: new Map(message.sourceRows.map(
                    (source_row, index) => [source_row, message.displayRows[index]],
                )),
            });
        };
        window.addEventListener('message', handler);
        host_bridge.postMessage({
            type: 'requestSourceDisplayRows',
            requestId: request_id,
            sheetIndex: sheet_index,
            sourceRows: source_display_query_rows,
            generation,
        });
        return () => window.removeEventListener('message', handler);
    }, [
        generation,
        mapping_generation,
        sheet_index,
        source_display_query_rows,
        transform_pending,
    ]);
    const authoritative_display_row_for_source = useCallback((source_row: number) => {
        const resident = get_display_row_for_source(source_row);
        if (resident !== undefined) return resident;
        if (
            resolved_source_display_rows.generation !== generation
            || resolved_source_display_rows.mappingGeneration !== mapping_generation
        ) return undefined;
        const resolved = resolved_source_display_rows.rows.get(source_row);
        return resolved === null ? undefined : resolved;
    }, [
        generation,
        get_display_row_for_source,
        mapping_generation,
        resolved_source_display_rows,
    ]);
    const projected_source_rows = transform_state.sort.length > 0
        || transform_state.filters.length > 0
        || (transform_state.hiddenRows?.length ?? 0) > 0
        || transform_state.onlyChangedRows === true;
    const removed_source_display_rows = useMemo(() => {
        const header = sheet_meta.excelFirstRowHeader;
        return pending_rows.tailRemovals.flatMap((removal) => {
            const loaded = authoritative_display_row_for_source(removal.sourceRow);
            if (loaded !== undefined) return [loaded];
            if (projected_source_rows) return [];
            if (header?.active === true) {
                const promoted = header.sourceRow ?? 0;
                if (removal.sourceRow === promoted) return [];
                return [removal.sourceRow < promoted
                    ? removal.sourceRow
                    : removal.sourceRow - 1];
            }
            return [removal.sourceRow];
        });
    }, [
        authoritative_display_row_for_source,
        pending_rows.tailRemovals,
        sheet_meta.excelFirstRowHeader,
        projected_source_rows,
        version,
    ]);
    const projected_tail_removal_ids = useMemo(() => projected_source_rows
        ? new Set(pending_rows.tailRemovals.flatMap((removal) =>
            authoritative_display_row_for_source(removal.sourceRow) !== undefined
            || resolved_source_display_rows.generation === generation
                && resolved_source_display_rows.mappingGeneration === mapping_generation
                && resolved_source_display_rows.rows.has(removal.sourceRow)
                ? [removal.appendHistoryId]
                : []))
        : undefined, [
        authoritative_display_row_for_source,
        generation,
        mapping_generation,
        pending_rows.tailRemovals,
        projected_source_rows,
        resolved_source_display_rows,
    ]);
    // Clipboard reads and row admission are asynchronous. A transformed suffix
    // removal can finish its inverse lookup during either await and turn an
    // appended row into a replacement, changing the row topology without a new
    // transform generation. DataEditor uses this signature to roll back its own
    // admitted rows before applying a paste against stale numeric coordinates.
    const tail_removal_projection_key = projected_tail_removal_ids === undefined
        ? 'natural'
        : JSON.stringify(pending_rows.tailRemovals.flatMap((removal) =>
            projected_tail_removal_ids.has(removal.appendHistoryId)
                ? [removal.appendHistoryId]
                : []));
    const pending_topology_key = pending_topology_signature(
        pending_rows,
        tail_removal_projection_key,
    );
    // Column identity keys, not source indexes: every Pending Column has no
    // source index, so two of them trading places must still change the key.
    const column_topology_key = projected_columns.map((column) => column.key).join(',');
    const paste_topology_key = [
        mapping_generation,
        column_topology_key,
        pending_topology_key,
    ].join(':');
    const pending_selection_topology_key = [
        mapping_generation,
        pending_topology_key,
    ].join(':');
    const paste_topology_key_ref = useRef(paste_topology_key);
    paste_topology_key_ref.current = paste_topology_key;
    const pending_tail_removal_source_rows = useMemo(() => new Set(
        pending_rows.tailRemovals.map((removal) => removal.sourceRow),
    ), [pending_rows.tailRemovals]);
    // First body source row, as the host computes it for layout validation.
    const body_start = header_body_start(sheet_meta.excelFirstRowHeader);
    // The layout mode needs the host's display to be the source order. Any
    // installed transform, or one still computing, keeps the band mode, where
    // Pending Row Removals stay in place too.
    const body_view_transformed = projected_source_rows || transform_pending;
    // The live Pending Row for an ID, from the latest store snapshot. Indexed
    // once per snapshot, so a lookup per painted row stays O(1).
    const live_pending_rows_index_ref = useRef<{
        readonly snapshot: PendingStructuralChanges;
        readonly rows: ReadonlyMap<string, PendingAppendedRow>;
    }>();
    const live_pending_row_by_id = useCallback((id: string): PendingAppendedRow | undefined => {
        const snapshot = pending_rows_ref.current;
        let index = live_pending_rows_index_ref.current;
        if (index?.snapshot !== snapshot) {
            index = {
                snapshot,
                rows: new Map(stored_pending_rows(snapshot).map((row) => [row.id, row])),
            };
            live_pending_rows_index_ref.current = index;
        }
        return index.rows.get(id);
    }, []);
    const pending_projection = useMemo(() => create_pending_row_projection({
        sourceDisplayRowCount: source_row_count,
        sourceRowAt: get_source_row,
        displayRowForSource: authoritative_display_row_for_source,
        sourceRowCount: sheet_meta.sourceRowCount,
        changes: pending_rows,
        appendedRowAt: (index) => appended_rows(pending_rows_ref.current)[index],
        pendingRowById: live_pending_row_by_id,
        removedSourceDisplayRows: removed_source_display_rows,
        projectedTailRemovalIds: projected_tail_removal_ids,
        bodyStart: body_start,
        bodyViewTransformed: body_view_transformed,
    }), [
        authoritative_display_row_for_source,
        body_start,
        body_view_transformed,
        get_source_row,
        pending_store,
        pending_topology_revision_ref.current,
        removed_source_display_rows,
        projected_tail_removal_ids,
        sheet_meta.sourceRowCount,
        source_row_count,
        version,
    ]);
    /**
     * Which row each grid index names, for an action that captured grid
     * indices and runs later (a menu's Copy and Auto-fit): the pending
     * topology, and also where rows removed at the end sit in a sorted view,
     * which a page arriving can settle without changing the topology.
     */
    const display_rows_key = [
        pending_selection_topology_key,
        pending_projection.layoutMode ? 'layout' : 'band',
        removed_source_display_rows.join(','),
    ].join('|');
    const display_rows_key_ref = useRef(display_rows_key);
    display_rows_key_ref.current = display_rows_key;
    const row_count = pending_projection.rowCount;
    pending_projection_ref.current = pending_projection;
    const source_row_for_projected_display = useCallback((display_row: number) => {
        const projected = pending_projection.row_at(display_row);
        return projected?.kind === 'source'
            ? get_source_row(projected.sourceDisplayRow)
            : undefined;
    }, [get_source_row, pending_projection]);
    const pending_display_row_by_physical = useMemo(() => {
        const rows = new Map<number, number>();
        for (
            let display_row = pending_projection.pendingBandStart;
            display_row < pending_projection.rowCount;
            display_row += 1
        ) {
            const projected = pending_projection.row_at(display_row);
            if (projected?.kind === 'pending' || projected?.kind === 'replacement') {
                rows.set(projected.intendedPhysicalRow, display_row);
            }
        }
        // Pending Inserted Rows, inline in layout mode.
        for (const display_row of pending_projection.inline_pending_display_rows(
            0,
            pending_projection.pendingBandStart - 1,
        )) {
            const projected = pending_projection.row_at(display_row);
            if (projected?.kind === 'pending') rows.set(projected.intendedPhysicalRow, display_row);
        }
        return rows;
    }, [pending_projection]);
    const pending_template_formats = useMemo(() => new Map(
        pending_rows.formatTemplates.map((template) => [template.id, template.format]),
    ), [pending_rows.formatTemplates]);
    const pending_render_cache_ref = useRef<{
        readonly store: PendingRowStore;
        readonly rows: Map<string, (RenderedCell | null)[]>;
    }>();
    const pending_rendered_rows = useMemo(() => {
        const change = pending_store_changes_ref.current;
        pending_store_changes_ref.current = { kind: 'rows', rows: [] };
        let cache = pending_render_cache_ref.current;
        if (cache === undefined || cache.store !== pending_store || change.kind === 'reset') {
            cache = { store: pending_store, rows: new Map() };
            pending_render_cache_ref.current = cache;
        }
        const changed_rows = change.kind === 'reset' ? stored_pending_rows(pending_rows) : change.rows;
        for (const row of changed_rows) {
            const format = pending_template_formats.get(row.formatTemplateId);
            if (format === undefined) {
                cache.rows.delete(row.id);
                continue;
            }
            const rendered: (RenderedCell | null)[] = [];
            for (const [column_text, cell] of Object.entries(row.cells)) {
                const column = Number(column_text);
                rendered[column] = pending_rendered_cell(cell, format, column);
            }
            cache.rows.set(row.id, rendered);
        }
        return cache.rows;
    }, [
        pending_payload_revision,
        pending_rows,
        pending_store,
        pending_template_formats,
    ]);
    const removal_rendered_rows = useMemo(() => {
        const rows = new Map<number, (RenderedCell | null)[]>();
        for (const removal of pending_rows.tailRemovals) {
            const rendered: (RenderedCell | null)[] = [];
            for (const [column_text, cell] of Object.entries(removal.savedRow.cells)) {
                const column = Number(column_text);
                rendered[column] = pending_rendered_cell(
                    cell,
                    removal.savedRow.format,
                    column,
                );
            }
            rows.set(removal.sourceRow, rendered);
        }
        return rows;
    }, [pending_rows.tailRemovals]);
    // Full identity, all three fields, on every recorded change: a workbook-wide
    // undo has to find its way back to the sheet an edit was made on, and a bare
    // index cannot survive a reorder between the edit and the undo.
    const history_capture = useMemo((): HistoryCaptureOptions | undefined => (
        history_store === undefined ? undefined : {
            worksheet: {
                sheetIndex: sheet_index,
                ...(sheet_meta.name === undefined ? {} : { sheetName: sheet_meta.name }),
                ...(sheet_meta.worksheetId === undefined
                    ? {}
                    : { worksheetId: sheet_meta.worksheetId }),
            },
            history: history_store,
        }
    ), [history_store, sheet_index, sheet_meta.name, sheet_meta.worksheetId]);
    const envelope_refusal_sequence_ref = useRef(0);
    const show_pending_size_warning = useCallback(() => {
        host_bridge.postMessage({
            type: 'showWarning',
            message: 'The edit is too large to keep as pending changes.',
        });
    }, []);
    const record_pending_row_gesture = useCallback((
        label: string,
        before: PendingStructuralChanges,
        after: PendingStructuralChanges,
    ): void => {
        if (history_capture === undefined) return;
        // Pending Column cells the gesture changed with its rows (a removed
        // row's cells and highlights), as the record's first arm: Redo clears
        // them while the row is still there, and Undo, replaying in reverse,
        // restores them once the row is back.
        const column_change = pending_column_cells_change(history_capture.worksheet, before, after);
        const changes = [
            ...(column_change === undefined ? [] : [column_change]),
            ...pending_row_history_changes(history_capture.worksheet, before, after),
        ];
        if (changes.length === 0) return;
        const record = history_capture.history.stage_record({ label, changes });
        commit_staged_transaction([record]);
    }, [history_capture]);
    /**
     * Give Pending Rows their heights (by Pending Row ID) together with the
     * saved rows' write that `post` makes, all or nothing.
     *
     * `post` is handed the commit of the Pending Rows half when there is one,
     * to call with the host's answer, and says whether it posted anything;
     * when it did not, the Pending Rows half commits at once. Pending Row
     * heights are view state, stored without a step in undo history.
     */
    const write_row_heights_with_pending_rows = useCallback((
        pending_heights: ReadonlyMap<string, number>,
        post: (on_result?: (applied: boolean) => void) => boolean,
    ): void => {
        if (pending_heights.size === 0) {
            post();
            return;
        }
        if (refuse_waiting_paste_rows(pending_heights.keys())) return;
        const before = pending_store.snapshot();
        const after: PendingStructuralChanges = {
            ...before,
            appendedRows: stored_pending_rows(before).map((row) => {
                const height = pending_heights.get(row.id);
                return height === undefined ? row : { ...row, viewerRowHeight: height };
            }),
        };
        // Stage first. This is both envelope preflight and the compare-and-swap
        // reservation that keeps a mixed source/pending resize all-or-nothing.
        const refusal_before = envelope_refusal_sequence_ref.current;
        const pending_stage = pending_store.stage_replace(edit_session_id, before, after);
        if (pending_stage === undefined) {
            if (envelope_refusal_sequence_ref.current !== refusal_before) {
                show_pending_size_warning();
            }
            return;
        }
        const finish = (applied: boolean): void => {
            if (!applied || !pending_stage.valid()) return;
            pending_stage.commit();
            pending_stage.notify();
        };
        if (!post(finish)) finish(true);
    }, [
        edit_session_id,
        pending_store,
        show_pending_size_warning,
    ]);
    const apply_row_resize = useCallback((
        intervals: readonly DisplayRowInterval[],
        height: number,
        source: 'gesture' | 'auto-grow',
    ) => {
        // A gesture asks App, which folds the open editor first, before
        // anything below is staged: a fold that commits a cell of a Pending
        // Row would otherwise invalidate the reservation, or be refused
        // against it, and the gesture would land half. The row an edit grows
        // is part of that edit's commit and asks the edit gate.
        if (source === 'gesture') {
            if (size_gesture_may_start !== undefined && !size_gesture_may_start()) return;
        } else if (gestures_admitted !== undefined && !gestures_admitted()) return;
        const gesture = source === 'gesture';
        const projection = pending_projection_ref.current;
        const compressed_source_intervals: DisplayRowInterval[] = [];
        const pending_ids = new Set<string>();
        for (const interval of intervals) {
            const source_end = Math.min(
                interval.end,
                projection.deletedBandStart - 1,
            );
            if (source_end >= interval.start) {
                compressed_source_intervals.push({ start: interval.start, end: source_end });
            }
            for (
                let row = Math.max(interval.start, projection.deletedBandStart);
                row <= interval.end;
                row += 1
            ) {
                const projected = projection.row_at(row);
                if (projected?.kind === 'pending' || projected?.kind === 'replacement') {
                    pending_ids.add(projected.row.id);
                }
            }
        }
        // In layout mode Pending Inserted Rows sit among the source rows,
        // before the band, where the source arm above skips them.
        for (const interval of intervals) {
            for (const row of projection.inline_pending_display_rows(interval.start, interval.end)) {
                const projected = projection.row_at(row);
                if (projected?.kind === 'pending') pending_ids.add(projected.row.id);
            }
        }
        const source_intervals = projection.source_display_intervals(
            compressed_source_intervals,
        );
        write_row_heights_with_pending_rows(
            new Map([...pending_ids].map((id) => [id, height])),
            (on_result) => {
                if (source_intervals.length === 0) return false;
                on_row_resize(source_intervals, height, {
                    gesture,
                    ...(on_result === undefined ? {} : { on_result }),
                });
                return true;
            },
        );
    }, [
        gestures_admitted,
        on_row_resize,
        size_gesture_may_start,
        write_row_heights_with_pending_rows,
    ]);
    const has_row_layout = pending_rows.rowLayout !== undefined;
    /**
     * Inserted and moved rows pin the display order to the layout's: sorting,
     * filtering, and hiding rows on this worksheet wait for Save or Discard.
     */
    const inserted_rows_lock = useMemo(
        () => has_inserted_or_moved_rows(pending_rows),
        [pending_rows],
    );
    /** Whether a source row is a Pending Row Removal: read-only, tinted, unnumbered. */
    const is_removed_source_row = useMemo(
        () => removed_source_row_test(pending_rows),
        [pending_rows.rowLayout],
    );
    const is_removed_source_row_ref = useRef(is_removed_source_row);
    is_removed_source_row_ref.current = is_removed_source_row;
    /** What the structure operations know about this worksheet besides its snapshot. */
    const structure_context = useMemo((): WorksheetStructureContext => ({
        worksheet: {
            sheetIndex: sheet_index,
            ...(sheet_meta.name === undefined ? {} : { sheetName: sheet_meta.name }),
            ...(sheet_meta.worksheetId === undefined
                ? {}
                : { worksheetId: sheet_meta.worksheetId }),
        },
        bodyStart: body_start,
        sourceRowCount: sheet_meta.sourceRowCount,
        sourceColumnCount: sheet_meta.columnCount,
        bodyViewTransformed: body_view_transformed,
        hasPendingCellMove: () => {
            for (const entry of store.snapshot().values()) {
                if (entry.movedFrom !== undefined) return true;
            }
            return false;
        },
        // Canonical merges for the action-time merge rules; the grid's own
        // `merges` prop is withheld under transforms and layout changes. An
        // `.xlsx` worksheet's come from the host's structural support scan,
        // the same reading of the file the save-time check uses.
        merges: structural_support?.merges === undefined
            ? sheet_meta.merges
            : merge_ranges_of(structural_support.merges),
        ...structure_auto_filter(structural_support?.autoFilter),
        ...(structural_support?.basis === undefined
            ? {}
            : { structuralBasis: structural_support.basis }),
        ...(Number.isFinite(append_row_ceiling)
            ? { maxProspectiveRows: append_row_ceiling }
            : {}),
    }), [
        append_row_ceiling,
        body_start,
        body_view_transformed,
        sheet_index,
        sheet_meta.columnCount,
        sheet_meta.merges,
        sheet_meta.name,
        sheet_meta.sourceRowCount,
        sheet_meta.worksheetId,
        store,
        structural_support?.basis,
        structural_support?.merges,
        structural_support?.autoFilter,
    ]);
    /**
     * The structure context for one action, with the Formula Anchor references
     * that keep discarded tombstones: one set built on the action's first
     * question, not a scan per tombstone.
     */
    const action_structure_context = useCallback((): WorksheetStructureContext => {
        if (formula_anchor_references === undefined) return structure_context;
        let referenced: ReferencedPendingIds | undefined;
        const ids = () => referenced ??= formula_anchor_references(structure_context.worksheet);
        return {
            ...structure_context,
            isRowReferenced: (id) => ids().rows.has(id),
            isColumnReferenced: (id) => ids().columns.has(id),
        };
    }, [formula_anchor_references, structure_context]);
    const row_marker_options = useMemo(() => {
        const physical_row_count = Math.max(
            sheet_meta.sourceRowCount,
            sheet_meta.sourceRowCount
                - pending_rows.tailRemovals.length
                + stored_pending_rows(pending_rows).length,
        );
        const promoted_source_row = sheet_meta.excelFirstRowHeader?.active
            ? sheet_meta.excelFirstRowHeader?.sourceRow ?? 0
            : undefined;
        const mapping_changes_rows = transform_state.sort.length > 0
            || transform_state.filters.length > 0
            || (transform_state.hiddenRows?.length ?? 0) > 0
            || transform_state.onlyChangedRows === true;
        const width = physical_row_count > 10_000
            ? 48
            : physical_row_count > 1_000
                ? 44
                : physical_row_count > 100 ? 36 : 32;
        return {
            kind: 'clickable-number' as const,
            width,
            getRowNumber: (display_row: number) => {
                // Row numbers are prospective once a worksheet has a row
                // layout: what the file will show after save. A Pending Row
                // Removal has none, so no two rows share a number.
                if (has_row_layout) {
                    const prospective = pending_projection.prospective_row(display_row);
                    return prospective === undefined ? undefined : prospective + 1;
                }
                const projected = pending_projection.row_at(display_row);
                if (projected?.kind === 'pending'
                    || projected?.kind === 'replacement'
                    || projected?.kind === 'removal') {
                    return projected.intendedPhysicalRow + 1;
                }
                const source_row = projected?.kind === 'source'
                    ? projected.identity?.sourceRow
                    : undefined;
                if (source_row !== undefined) return source_row + 1;
                if (mapping_changes_rows) return undefined;
                const projected_source_row = promoted_source_row !== undefined
                    && display_row >= promoted_source_row
                    ? display_row + 1
                    : display_row;
                return projected_source_row + 1;
            },
        };
    }, [
        has_row_layout,
        pending_projection,
        stored_pending_rows(pending_rows).length,
        pending_rows.tailRemovals.length,
        sheet_meta.excelFirstRowHeader,
        sheet_meta.sourceRowCount,
        transform_state.filters.length,
        transform_state.hiddenRows?.length,
        transform_state.onlyChangedRows,
        transform_state.sort.length,
    ]);
    // Values posted in the in-flight save; edit bases use these before reload.
    const saved_edits_ref = useRef<Record<string, string>>(
        restored_worksheet ? { ...restored_worksheet.edits } : {},
    );
    // The same save's entries: the runs it writes are part of that persisted side.
    const saved_dirty_ref = useRef<Readonly<Record<string, CsvDirtyEntry>>>(
        restored_worksheet ? { ...restored_worksheet.dirtyEdits } : {},
    );
    const save_operation_ref = useRef<CsvSaveOperation | undefined>(
        restored_save_operation,
    );
    const save_in_flight_ref = useRef(restored_save_operation !== undefined);
    // A fence belongs to one committed EDIT-ADMISSION activation, not merely one
    // host session. App owns this identity because only the parent sees committed
    // grants and session replacement. Deriving it here by mutating refs during
    // render leaked transitions from abandoned concurrent renders into the mounted
    // tree, reopening mutation paths before React committed the new activation.
    //
    // The ref closes mutation paths synchronously before App crosses an async host
    // boundary. State only requests the render that closes Glide's declarative
    // affordances (`allowOverlay`, paste, fill handle); both name the same parent
    // activation, so there is no independent boolean to forget to reset.
    const fenced_edit_activation_ref = useRef<number | null>(null);
    const [fenced_edit_activation, set_fenced_edit_activation] =
        useState<number | null>(null);
    const edit_admission_is_fenced = useCallback(
        () => fenced_edit_activation_ref.current === edit_activation_id,
        [edit_activation_id],
    );
    const close_barrier_active = fenced_edit_activation === edit_activation_id;
    // A close/reload barrier gets one privileged fold of the overlay that was
    // already open when the fence rose. Repeated flush requests in the same
    // activation must not turn that exception into a general mutation path.
    const close_barrier_folded_activation_ref = useRef<number | null>(null);

    // Read a cell's persisted raw text from the paged cache for the editing hook.
    // Stabilized against the loader's per-render callback identities; `version` in
    // the deps makes file-change observation re-run as freshly-loaded pages arrive.
    // `get_row_ref` is still the copy path's reader (display-keyed, by design).
    const get_row_ref = useRef(get_row);
    get_row_ref.current = get_row;
    const get_cell_raw_for_source_ref = useRef(get_cell_raw_for_source);
    get_cell_raw_for_source_ref.current = get_cell_raw_for_source;
    const get_cell_for_source_ref = useRef(get_cell_for_source);
    get_cell_for_source_ref.current = get_cell_for_source;
    // First parameter is a **canonical source row**, not a display row: durable
    // edit keys are source-keyed, and the store hands the row component of a key
    // straight to this reader (file-change observation / resolve_pending_bases).
    //
    // The `saved_edits_ref` lookup below is the subtle part. Those keys come from
    // the in-flight save operation's edits, which are source-keyed after this PR,
    // so the lookup lines up automatically — *but only because this row parameter
    // is now a source row too*. A display-keyed reader over a source-keyed store
    // would type-check, compile, and miss on every permuted row, silently
    // comparing conflicts against the wrong base.
    const get_cell_raw = useCallback(
        (source_row: number, c: number): string | undefined => {
            const saved = saved_edits_ref.current[`${source_row}:${c}`];
            if (saved !== undefined) return saved;
            // A formula's editable persisted value is its source, not the
            // numeric cache rendered in the grid. Dirty entries record that
            // source as their base, so conflict checks must read the same side
            // or every untouched formula looks externally modified.
            const cell = get_cell_for_source_ref.current(source_row, c);
            if (cell?.formula !== undefined) return cell.formula;
            // Source row not resident (evicted, not yet fetched, or filtered out of
            // the current view): undefined so conflict detection treats it as
            // unknown, never as a changed value.
            return get_cell_raw_for_source_ref.current(source_row, c);
        },
        [version],
    );

    const issue_value_edit_order = useCallback(
        () => next_value_edit_order(Math.max(
            value_edit_order_floor,
            latest_dirty_value_edit_order(store.snapshot()),
        )),
        [store, value_edit_order_floor],
    );

    // ---- Formula Anchors (row and column structure design) ----
    // Every formula this grid shows, opens in an editor, or copies renders
    // from its anchors for the workbook's current layouts, then through the
    // pending cell moves. Without a live layout change or stored anchors the
    // text is untouched. CSV and TSV never render or anchor.
    const formula_workbook = edit_syntax === 'markdown' ? formula_anchor_workbook : undefined;
    const formula_display_for = useCallback((
        text: string,
        anchors: FormulaAnchors | undefined,
        after_order?: number,
    ): FormulaDisplay => formula_display(
        text,
        anchors,
        formula_workbook,
        sheet_index,
        (value) => formula_move_retargeter?.(value, sheet_index, after_order) ?? value,
    ), [formula_move_retargeter, formula_workbook, sheet_index]);
    /** The formula text to show or copy; an unrenderable formula keeps its stored text. */
    const formula_text_for = useCallback((
        text: string,
        anchors: FormulaAnchors | undefined,
        after_order?: number,
    ): string => formula_display_for(text, anchors, after_order).text, [formula_display_for]);
    /** What a committed formula stores: anchors, else the append bases, or a refusal. */
    const commit_formula_fields = useCallback((
        text: string,
        writes_formula: boolean,
        additional_pending_rows?: number,
    ): CommittedFormulaFields => committed_formula_fields(
        text,
        writes_formula,
        formula_workbook,
        sheet_index,
        formula_reference_bases === undefined
            ? undefined
            : (bases_text) => formula_reference_bases(bases_text, additional_pending_rows),
    ), [formula_reference_bases, formula_workbook, sheet_index]);
    const refuse_formula = useCallback((reason: string) => {
        host_bridge.postMessage({ type: 'showWarning', message: reason });
    }, []);
    /** The key a source cell's calculation result is stored under; undefined for a removed row or column. */
    const formula_result_key_for = useCallback(
        (source_row: number, source_column: number): string | undefined => formula_result_key(
            formula_anchor_workbook?.worksheets[sheet_index],
            formula_results_prospective,
            source_row,
            source_column,
        ),
        [formula_anchor_workbook, formula_results_prospective, sheet_index],
    );
    /** Like `formula_result_key_for`, for a Pending Row cell at its prospective row. */
    const pending_formula_result_key_for = useCallback(
        (prospective_row: number, source_column: number): string | undefined => {
            const worksheet = formula_anchor_workbook?.worksheets[sheet_index];
            if (!formula_results_prospective || worksheet === undefined) {
                return `${prospective_row}:${source_column}`;
            }
            const column = prospective_column_of(worksheet, { kind: 'source', sourceColumn: source_column });
            return column === undefined ? undefined : `${prospective_row}:${column}`;
        },
        [formula_anchor_workbook, formula_results_prospective, sheet_index],
    );

    const {
        dirty_cells,
        conflicted_keys: derived_conflicted_keys,
        commit_edit,
        commit_edits,
        commit_edits_result,
        can_capture_edits,
        clear_dirty,
        replace_dirty,
        clear_dirty_keys,
        discard_conflicted,
        commit_hyperlinks,
    } = use_editing(get_cell_raw, generation, edit_session_id, store, {
        syntax: edit_syntax,
        capture: history_capture,
        gestures_admitted,
        formula_edit_text: (source_row, source_column, text, after_order) => {
            const entry = store.snapshot().get(`${source_row}:${source_column}`);
            const writes_formula = entry === undefined
                ? get_cell_for_source_ref.current(source_row, source_column)?.formula !== undefined
                : xlsx_edit_writes_formula(entry.value, entry.valueRuns?.runs);
            return writes_formula
                ? formula_text_for(text, entry?.formulaAnchors, after_order)
                : text;
        },
        formula_reference_bases,
        ...(formula_workbook === undefined ? {} : {
            anchor_formula: (value: string) =>
                anchor_formula(value, formula_anchor_context(formula_workbook, sheet_index)),
            on_formula_refused: refuse_formula,
            rendered_persisted_formula: (text: string) =>
                formula_display(text, undefined, formula_workbook, sheet_index).text,
        }),
        next_value_edit_order: issue_value_edit_order,
        // Same identity discipline as get_cell_raw: rebinds with `version` so
        // freshly-loaded pages refresh markdown edit text and bases.
        get_cell: useCallback(
            (source_row: number, col: number) => {
                const cell = get_cell_for_source_ref.current(source_row, col);
                // Until the reload, an in-flight save's value is the persisted
                // side (see get_cell_raw), and its runs are part of that side.
                // The loaded page still holds the cell as it was before the
                // save, so without them a reload observed before the save's
                // success records unformatted text the save never wrote.
                const key = `${source_row}:${col}`;
                const saved = saved_edits_ref.current[key];
                if (cell == null || saved === undefined) return cell;
                const runs = saved_dirty_ref.current[key]?.valueRuns;
                // A saved formula is persisted as its source, whatever font
                // the cell has; anything else is the saved text and its runs.
                const formula = edit_syntax === 'markdown' && xlsx_edit_writes_formula(
                    saved,
                    runs && runs.runs.length > 0 ? runs.runs : undefined,
                );
                return {
                    ...cell,
                    raw: saved,
                    richText: formula ? undefined : runs,
                    formula: formula ? saved : undefined,
                    // The link stays as loaded. The observation reads a link
                    // only for an entry with a pending link change, and until
                    // the reload the loaded link is that entry's own base link,
                    // so no link change is observed in the meantime.
                };
            },
            [version, edit_syntax],
        ),
    });
    // Paste can acquire an edit session and replace the idle empty map
    // with another empty map. No cell changed in that transition.
    const cut_source_cells = dirty_cells.size === 0 ? null : dirty_cells;
    const cut_validation_key = useMemo(() => Object.freeze({
        sourceCells: cut_source_cells,
        pendingPayloadRevision: pending_payload_revision,
    }), [cut_source_cells, pending_payload_revision]);
    const pending_cells_envelope_ref = useRef<{
        readonly snapshot: ReadonlyMap<string, DirtyEntry>;
        readonly cells: CsvDirtyMap;
        readonly encodedBytes: number;
    }>();
    useLayoutEffect(() => {
        const worksheet = {
            sheetIndex: sheet_index,
            sheetName: sheet_meta.name,
            ...(sheet_meta.worksheetId === undefined
                ? {}
                : { worksheetId: sheet_meta.worksheetId }),
        };
        const clear_pending = pending_store.set_envelope_context(
            worksheet,
            () => {
                const snapshot = store.snapshot();
                let cached = pending_cells_envelope_ref.current;
                if (cached === undefined || cached.snapshot !== snapshot) {
                    const cells = Object.fromEntries(snapshot);
                    cached = {
                        snapshot,
                        cells,
                        encodedBytes: new TextEncoder().encode(JSON.stringify(cells)).byteLength,
                    };
                    pending_cells_envelope_ref.current = cached;
                }
                return cached;
            },
            () => { envelope_refusal_sequence_ref.current += 1; },
        );
        const clear_cells = store.set_write_validator(
            (entries) => pending_store.envelope_fits(Object.fromEntries(entries)),
            () => { envelope_refusal_sequence_ref.current += 1; },
        );
        return () => {
            clear_cells();
            clear_pending();
        };
    }, [
        pending_store,
        sheet_index,
        sheet_meta.name,
        sheet_meta.worksheetId,
        store,
    ]);
    const header_source_row = sheet_meta.excelFirstRowHeader?.sourceRow ?? 0;
    /** The snapshot shortened this sheet's header names or edit texts: no
     *  rename here can be checked against, or based on, the full texts. */
    const header_texts_shortened = sheet_meta.columnNamesShortened === true
        || sheet_meta.columnHeaderEditTextsShortened === true;
    const effective_column_names = useMemo(() => sheet_meta.columnNames?.map(
        (name, column) => {
            if (sheet_meta.excelFirstRowHeader?.active !== true) return name;
            const dirty = dirty_cells.get(`${header_source_row}:${column}`);
            return dirty === undefined ? name : committed_column_name(dirty.value);
        },
    ), [
        dirty_cells,
        header_source_row,
        sheet_meta.columnNames,
        sheet_meta.excelFirstRowHeader?.active,
    ]);
    /** Saved Header Row names other columns gave up in unsaved renames. */
    const header_vacated_names = (except?: number): string[] =>
        sheet_meta.excelFirstRowHeader?.active === true
            && sheet_meta.columnNames !== undefined
            && effective_column_names !== undefined
            ? vacated_column_names(sheet_meta.columnNames, effective_column_names, except)
            : [];
    const [pending_column_width_drafts, set_pending_column_width_drafts] =
        useState<ReadonlyMap<string, number>>(() => new Map());
    /**
     * The column-width gesture in progress: a border press and what it has
     * resized so far, or a fit.
     *
     * A ref, read synchronously. Glide makes the last fanned-out resize calls
     * and the first end call in one event handler, before React has flushed
     * anything, so state would hand the end call the widths of the render
     * before. The drafts are drawn through the revision counter below.
     */
    interface ColumnResizeGesture {
        /**
         * The pressed border: its column and the width that column had.
         * Absent for a resize that arrives with no press open, which is a
         * fit (Glide makes one on a double-click, after the press has ended).
         */
        readonly press?: {
            readonly display_column: number;
            readonly start_width: number;
            /** Which press in the window this is: see `window_press_count_ref`. */
            readonly ordinal: number;
        };
        /** Whether the pressed column itself was resized to another width. */
        moved: boolean;
        /** Draft widths by source column. */
        readonly source: Map<number, number>;
        /** Draft widths by Pending Column ID. */
        readonly pending: Map<string, number>;
        /**
         * Which column stood at each display index when the gesture began.
         * Glide names a column by display index in every call of the gesture,
         * and the order can change while the border is held (a column move
         * undone from the keyboard), so an index is checked against this
         * before it is believed.
         */
        readonly keys: readonly string[];
        /** A call of this gesture named an index that holds another column now. */
        discarded: boolean;
    }
    const column_resize_ref = useRef<ColumnResizeGesture | null>(null);
    /**
     * The last two presses on a column border, newest first.
     *
     * Glide calls a mouse-up a double-click when it follows any other
     * mouse-up, anywhere, by under half a second, and on a column border it
     * then fits the column. So a click on a border soon after a click on a
     * cell would fit the column, and a drag released that soon would be
     * followed by a fit of the column just dragged. A fit is taken only from a
     * double-click on the border itself: see `border_was_double_clicked`.
     */
    const border_presses_ref = useRef<readonly BorderPress[]>([]);
    /**
     * How many presses the window has seen, anywhere in it: Glide's
     * double-click counts releases anywhere, so a press between two border
     * presses is what makes them not a double-click. Counted in the capture
     * phase, before Glide's own handler reports a border press.
     */
    const window_press_count_ref = useRef(0);
    useEffect(() => {
        const count = () => { window_press_count_ref.current += 1; };
        window.addEventListener('pointerdown', count, true);
        return () => window.removeEventListener('pointerdown', count, true);
    }, []);
    const [source_column_draft_revision, set_source_column_draft_revision] = useState(0);
    const shown_column_widths = useMemo(() => {
        const drafts = column_resize_ref.current?.source;
        if (drafts === undefined || drafts.size === 0) return column_widths;
        const out: Record<number, number> = { ...column_widths };
        for (const [column, width] of drafts) out[column] = width;
        return out;
        // The revision stands for the ref's contents.
    }, [column_widths, source_column_draft_revision]);
    const pending_columns_by_id = useMemo(
        () => new Map((pending_rows.pendingColumns ?? []).map((column) => [column.id, column])),
        [pending_rows.pendingColumns],
    );
    const pending_column_headers = useMemo(() => {
        if (pending_column_width_drafts.size === 0) return pending_columns_by_id;
        const out = new Map<string, { header: string; viewerWidth?: number }>(pending_columns_by_id);
        for (const [id, width] of pending_column_width_drafts) {
            const column = pending_columns_by_id.get(id);
            if (column !== undefined) out.set(id, { header: column.header, viewerWidth: width });
        }
        return out;
    }, [pending_column_width_drafts, pending_columns_by_id]);
    const pending_columns_by_id_ref = useRef(pending_columns_by_id);
    pending_columns_by_id_ref.current = pending_columns_by_id;
    /**
     * The Pending Column cell key a display row's cells use (`s:<row>`,
     * `p:<id>`, or `f:<row>` at or above the Header Row), and whether the row
     * is live: a Pending Row Removal's cells are read-only. Undefined for a
     * row with no identity yet, or a tail removal.
     */
    const pending_column_row_target = useCallback(
        (display_row: number): { readonly key: string; readonly live: boolean } | undefined => {
            const projected = pending_projection.row_at(display_row);
            if (projected === undefined || projected.kind === 'removal') return undefined;
            if (projected.kind !== 'source') {
                // A replacement row is a Pending Row too, keyed by its own
                // identity. (A live Pending Column cannot coexist with the tail
                // removal a replacement needs; this keeps the key uniform.)
                return projected.kind === 'pending' || projected.kind === 'replacement'
                    ? { key: row_identity_key(projected.identity), live: true }
                    : undefined;
            }
            const source_row = projected.identity?.sourceRow ?? get_source_row(projected.sourceDisplayRow);
            if (source_row === undefined) return undefined;
            if (source_row < body_start) return { key: `f:${source_row}`, live: true };
            return {
                key: row_identity_key({ kind: 'source', sourceRow: source_row }),
                live: !is_removed_source_row(source_row),
            };
        },
        [body_start, get_source_row, is_removed_source_row, pending_projection],
    );
    /**
     * The number format a Pending Column cell has once saved. Save gives each
     * cell the style of the same row's cell in the column it inherits from
     * (`restructure_worksheet`), so it shows that cell's number format; a
     * default column, or a row with no styled cell there, has none.
     */
    const pending_column_number_format = useCallback(
        (column: PendingColumn, row_key: string): XlsxNumberFormat | undefined => {
            if (column.format.kind !== 'source') return undefined;
            const { sourceColumn } = column.format;
            // `s:<row>` and `f:<row>` name a source row, `p:<id>` a Pending Row.
            if (row_key.startsWith('s:') || row_key.startsWith('f:')) {
                return get_cell_for_source_ref.current(Number(row_key.slice(2)), sourceColumn)?.numberFormat;
            }
            const row = row_key.startsWith('p:') ? live_pending_row_by_id(row_key.slice(2)) : undefined;
            const format = row === undefined ? undefined : pending_template_formats.get(row.formatTemplateId);
            return format?.kind === 'xlsx' ? format.cellNumberFormats?.[sourceColumn] ?? undefined : undefined;
        },
        [live_pending_row_by_id, pending_template_formats],
    );
    /** The Pending Column cell at a display cell: its column and live row key. */
    const pending_column_overlay_target = useCallback(
        (display_column: number, display_row: number):
        { readonly pendingColumnId: string; readonly rowKey: string } | undefined => {
            const identity = projected_columns[display_column]?.identity;
            if (identity?.kind !== 'pending') return undefined;
            const target = pending_column_row_target(display_row);
            return target === undefined || !target.live
                ? undefined
                : { pendingColumnId: identity.pendingColumnId, rowKey: target.key };
        },
        [pending_column_row_target, projected_columns],
    );
    const pending_column_overlay_target_ref = useRef(pending_column_overlay_target);
    pending_column_overlay_target_ref.current = pending_column_overlay_target;
    /**
     * A Pending Column cell's text as the grid shows and copies it: an `.xlsx`
     * formula rendered through its anchors, anything else as stored.
     */
    const pending_column_cell_text = useCallback((cell: PendingRowCell | undefined): string => {
        if (cell === undefined) return '';
        return edit_syntax === 'markdown' && xlsx_edit_writes_formula(cell.value, cell.valueRuns?.runs)
            ? formula_text_for(cell.value, cell.formulaAnchors, cell.valueEditOrder ?? 0)
            : cell.value;
    }, [edit_syntax, formula_text_for]);
    /**
     * The text a Pending Column cell's editor opens with: the rendered formula,
     * or the value in edit syntax, so a styled cell reopens with its markup
     * and an untouched commit keeps its runs.
     */
    const pending_column_cell_edit_text = useCallback((cell: PendingRowCell | undefined): string => {
        if (cell === undefined) return '';
        return edit_syntax === 'markdown' && xlsx_edit_writes_formula(cell.value, cell.valueRuns?.runs)
            ? pending_column_cell_text(cell)
            : dirty_value_edit_text(cell, edit_syntax);
    }, [edit_syntax, pending_column_cell_text]);
    const columns = useMemo<GridColumn[]>(
        () => {
            const built = build_layout_grid_columns(
                projected_columns,
                shown_column_widths,
                effective_column_names,
                pending_column_headers,
                (column) => {
                    const body = column_layout_index.body_index_of(column.identity);
                    return body === undefined ? undefined : body - 1;
                },
            );
            if (!compare_changed_column_names?.length) return built;
            const base_by_col = new Map(compare_changed_column_names
                .map(({ col, base }) => [col, base]));
            return built.map((column, display_index) => {
                const source_column = visible_source_columns[display_index];
                const base = source_column === undefined
                    ? undefined
                    : base_by_col.get(source_column);
                return base === undefined
                    ? column
                    : {
                        ...column,
                        title: compare_changed_column_names_too_long
                            ? `${column.title} (renamed; names too long to compare)`
                            : `${column.title} (was: ${base || 'blank'})`,
                    };
            });
        },
        [
            visible_source_columns,
            projected_columns,
            column_layout_index,
            pending_column_headers,
            shown_column_widths,
            effective_column_names,
            compare_changed_column_names,
            compare_changed_column_names_too_long,
        ],
    );
    // Whether App alone keeps the cells from taking an edit, for callbacks that
    // outlive their render (an open dialog's), so a commit refused for it says
    // why rather than nothing. Set from the committed tree, below.
    const edits_held_by_pause_ref = useRef(false);
    const on_edit_paused_gesture_ref = useRef(on_edit_paused_gesture);
    const say_edits_paused = useCallback((): void => {
        if (edits_held_by_pause_ref.current) on_edit_paused_gesture_ref.current?.();
    }, []);
    const [rename_column, set_rename_column] = useState<{
        sourceColumn: number;
        initial: string;
    } | null>(null);
    const apply_column_rename = useCallback((value: string): boolean => {
        // Opened before a snapshot shortened the names: refused, not based on a cut text.
        if (!rename_column || header_texts_shortened) return false;
        // Opened before App paused edits: refused, as App's admission would
        // refuse it, and told why.
        if (edits_held_by_pause_ref.current) {
            say_edits_paused();
            return false;
        }
        const source_column = rename_column.sourceColumn;
        return commit_edits([{
            source_row: header_source_row,
            source_col: source_column,
            value,
            openedValue: rename_column.initial,
            persistedCell: {
                raw: sheet_meta.columnHeaderEditTexts?.[source_column]
                    ?? rename_column.initial,
                bold: false,
                italic: false,
            },
        }], 'Rename column');
    }, [commit_edits, header_source_row, header_texts_shortened, rename_column, say_edits_paused, sheet_meta]);
    useEffect(() => {
        if (!host_observed_bases) return;
        store.observe_file_bases(
            edit_session_id,
            new Map(Object.entries(host_observed_bases)),
            // A Save conflict's: the host read these sides from the file.
            { read_by_host: true },
        );
    }, [edit_session_id, host_observed_bases, store]);
    // The paint callback deliberately stays stable across edits. It reads the
    // current recursive invalidation set through this mirror, while the repaint
    // effect below damages only formulas entering or leaving the set.
    const pending_formula_impact_ref = useRef(pending_formula_impact);
    pending_formula_impact_ref.current = pending_formula_impact;
    const formula_results_ref = useRef(formula_results);
    formula_results_ref.current = formula_results;
    const source_formula_results_ref = useRef(source_formula_results);
    source_formula_results_ref.current = source_formula_results;
    const calculated_formula_result_for_cell = useCallback((
        source_row: number,
        source_column: number,
        key: string,
        cell: RenderedCell | null | undefined,
        known_affected?: boolean,
    ): string | undefined => {
        const affected = known_affected ?? pending_formula_impact_ref.current
            ?.has(source_row, source_column) === true;
        // Prospective results are keyed where the cell lands after save.
        const result_key = formula_result_key_for(source_row, source_column);
        const raw_result = (result_key === undefined ? undefined : formula_results_ref.current?.get(result_key))
            ?? (affected ? undefined : source_formula_results_ref.current?.get(key));
        return calculated_formula_display(raw_result, show_formatting, cell);
    }, [formula_result_key_for, show_formatting]);
    /**
     * The `??` result of a formula that cannot render for the current layouts,
     * or undefined. A dirty formula renders from its stored anchors, a clean
     * source formula from its implicit ones.
     */
    const unrenderable_formula_for_cell = useCallback((
        cell: RenderedCell | null | undefined,
        dirty: DirtyEntry | undefined,
    ): Extract<FormulaDisplay, { kind: 'unrenderable' }> | undefined => {
        if (formula_workbook === undefined) return undefined;
        const display = dirty !== undefined && dirty_entry_value_dimension_present(dirty)
            ? xlsx_edit_writes_formula(dirty.value, dirty.valueRuns?.runs)
                ? formula_display_for(dirty.value, dirty.formulaAnchors, dirty.valueEditOrder ?? 0)
                : undefined
            : cell?.formula === undefined
                ? undefined
                : formula_display_for(cell.formula, undefined);
        return display?.kind === 'unrenderable' ? display : undefined;
    }, [formula_display_for, formula_workbook]);
    // Cells a cut took the formatting away from, read by the paint callback
    // through a ref as conflicts are: a cut also writes an entry at every
    // source, so the repaint that tints it repaints it plain.
    const moved_away = useMemo(
        () => edit_syntax === 'markdown' ? format_move_source_orders(dirty_cells) : new Map<string, number>(),
        [dirty_cells, edit_syntax],
    );
    const moved_away_ref = useRef(moved_away);
    moved_away_ref.current = moved_away;
    /**
     * What a paste of the app's own copy of a saved cell clones, resolved as
     * the copy is taken, as Excel's paste clones the copied cell: its style
     * and stored value, by the saved cells they are, and its value as the
     * grid holds it (see `ClonedCellOrigin`). An `.xlsx` cell only.
     */
    const copy_clone = (
        entries: ReadonlyMap<string, CsvDirtyEntry>,
        source_row: number,
        column: number,
    ): CopyClone | undefined => {
        const digest = source_digest_ref.current;
        if (edit_syntax !== 'markdown' || digest === undefined || column >= sheet_meta.columnCount) return undefined;
        const key = cell_key(source_row, column);
        const loaded = get_cell_for_source_ref.current(source_row, column);
        if (loaded === undefined) return undefined;
        const dirty = entries.get(key);
        const value_dirty = dirty !== undefined && dirty_entry_value_dimension_present(dirty) ? dirty : undefined;
        const formula = value_dirty === undefined
            ? loaded?.formula !== undefined
            : xlsx_edit_writes_formula(value_dirty.value, value_dirty.valueRuns?.runs);
        const { style, content, revisions } = resolve_copy_clone(entries, source_row, column, formula);
        // A copy of a pasted copy clones only in the file that one was copied
        // from: in another, it pastes as its text (`clone_fallback_entry`).
        const stale = revisions.find((revision) => revision !== digest);
        const format = moved_cell_format(
            moved_presentation_cell(loaded, dirty, moved_away_ref.current.get(key), digest) ?? null,
        );
        // The value as the grid holds it: a saved string as its editor base,
        // runs included; a number, date or boolean as its raw value, which
        // Formatting off shows. A formula pastes as its clipboard text.
        const string = value_dirty !== undefined
            ? value_dirty.valueKind === 't' || value_dirty.valueRuns !== undefined
            : loaded != null && (loaded.rawType === 'string' || (loaded.rawType === undefined && typeof loaded.raw === 'string'));
        const parsed = formula
            ? undefined
            : value_dirty !== undefined
                ? { text: value_dirty.value, ...(value_dirty.valueRuns === undefined ? {} : { rich: value_dirty.valueRuns }) }
                : loaded == null
                    ? { text: '' }
                    : string
                        ? cell_edit_base(loaded)
                        : { text: get_raw_cell_text(loaded.raw) };
        return {
            row: style?.row ?? source_row,
            col: style?.col ?? column,
            ...(style === null ? { plain: true as const } : {}),
            content,
            revision: stale ?? digest,
            format,
            // What the cell it clones showed, which Save writes again; a
            // string shows as its own text.
            ...((): { shown?: string } => {
                if (content === null) return {};
                if (value_dirty === undefined) {
                    return loaded == null || (string && loaded.formatted === parsed?.text) ? {} : { shown: loaded.formatted };
                }
                const cloned = value_dirty.clonedFrom;
                return cloned?.shown !== undefined && cloned.content?.row === content.row
                    && cloned.content.col === content.col ? { shown: cloned.shown } : {};
            })(),
            ...(parsed === undefined ? {} : { parsed }),
            ...(parsed !== undefined && string && parsed.text !== '' ? { text: true as const } : {}),
        };
    };
    const copy_clone_ref = useRef(copy_clone);
    copy_clone_ref.current = copy_clone;
    const value_overlay_for_cell = useCallback((
        source_row: number,
        source_column: number,
        key: string,
        cell: RenderedCell | null | undefined,
        dirty: DirtyEntry | undefined,
    ): Pick<
        CellEditOverlay,
        'dirty_value' | 'dirty_display' | 'dirty_rich' | 'diff_base'
            | 'formula_result_pending' | 'formula_result'
    > | undefined => {
        // A cut's value shows in the formatting the cut moved with it; a
        // pasted copy that no longer clones, as Save writes it.
        if (edit_syntax === 'markdown') {
            dirty = shown_entry(dirty, source_digest_ref.current);
            cell = moved_presentation_cell(cell, dirty, moved_away_ref.current.get(key), source_digest_ref.current);
        }
        const unrenderable = unrenderable_formula_for_cell(cell, dirty);
        const formula_is_affected = unrenderable !== undefined
            || pending_formula_impact_ref.current?.has(source_row, source_column) === true;
        const calculated_formula_result = unrenderable?.result ?? calculated_formula_result_for_cell(
            source_row,
            source_column,
            key,
            cell,
            formula_is_affected,
        );
        if (dirty) {
            const dirty_overlay = dirty_value_overlay_fields(
                dirty,
                diff_mode,
                show_formatting,
                cell,
                edit_syntax === 'markdown',
                calculated_formula_result,
            );
            if (dirty_overlay) return dirty_overlay;
        }
        // A follower has no formula or independent calculation result.
        // An explicit value edit above still takes precedence.
        if (formula_is_affected && cell?.formula === undefined
            && pending_formula_impact_ref.current?.follower?.(source_row, source_column)) {
            return { formula_result_pending: 'follower' };
        }
        // What-if anchors belong to the formula impact even without text.
        if (!formula_is_affected && (cell?.formula === undefined || calculated_formula_result === undefined)) {
            return undefined;
        }
        // Recalculated to what it already shows: not a change to display.
        if (
            calculated_formula_result !== undefined
            && formula_result_matches_persisted(cell, show_formatting, calculated_formula_result)
        ) return undefined;
        return calculated_formula_result === undefined
            ? { formula_result_pending: true }
            : { formula_result: calculated_formula_result };
    }, [
        calculated_formula_result_for_cell,
        diff_mode,
        edit_syntax,
        show_formatting,
        unrenderable_formula_for_cell,
    ]);

    // Tint set = what the webview can derive ∪ what the host named. The union is
    // what everything downstream consumes (the paint callback's ref, the targeted
    // repaint effect's diff, and the status reported to App), so a host-named cell
    // is marked and un-marked by exactly the same machinery as a derived one. Only
    // keys the store actually holds are included: a stale rejection naming an
    // already-discarded edit must not keep tinting, and `dirty_cells` is what
    // decides whether a cell is painted with an overlay at all.
    //
    // The legacy `conflicted` field reported up to App stays this union too. It now
    // means only "pending edits whose file side changed"; retaining the wire-shaped
    // name keeps this refactor local while the UI uses accurate language.
    const conflicted_keys = useMemo(() => {
        if (!host_rejected_keys || host_rejected_keys.length === 0) {
            return derived_conflicted_keys;
        }
        const union = new Set(derived_conflicted_keys);
        for (const key of host_rejected_keys) {
            if (dirty_cells.has(key)) union.add(key);
        }
        return union;
    }, [derived_conflicted_keys, host_rejected_keys, dirty_cells]);
    const applied_save_lifecycle_revision_ref = useRef(save_lifecycle.revision);
    const [save_in_flight, set_save_in_flight] = useState(
        restored_save_operation !== undefined,
    );
    // Host row admission temporarily withholds every editing affordance, but its
    // own answer still has to be installable while that busy render is committed.
    // Keep the underlying activation separate so the post-await fence can ignore
    // only this request's `append_in_flight` affordance, while still observing a
    // save, highlight, close barrier, or deactivated edit session.
    const append_admission_but_for_view = editing_session_held
        && csv_editable
        && !save_in_flight
        && !highlight_in_flight
        && !edits_paused
        && !close_barrier_active;
    const append_admission_active = append_admission_but_for_view && !view_request_in_flight;
    // Never while a Save's cells are shown. App holds no session then, so this
    // matters only for a commit that still carries the session App has just
    // released: no gesture may take a saved cell as its base there.
    const editable_cells = append_admission_active && !append_in_flight && !saved_cells_active();
    // Editable, with no session behind it yet. Cells accept the same gestures
    // they do under a session; each one asks App for the session first and runs
    // on the grant. Nothing else about the grid changes, so a file that is only
    // being read costs exactly what a read-only one does.
    const edit_armed_but_for_view = !editing_session_held
        && on_request_edit_session !== undefined
        && !preview_mode
        && !save_in_flight
        && !highlight_in_flight
        && !edits_paused
        && !close_barrier_active;
    const edit_armed = edit_armed_but_for_view && !view_request_in_flight;
    // Whether a cell answers an editing gesture at all, session or not.
    const cells_accept_edits = editable_cells || edit_armed;
    // What a menu lists while a view request of this window is in flight: the
    // editing items it lists once the request lands. Their being listed is
    // all these two decide; each item is enabled from `editable_cells`, which
    // the request holds false, and nothing acquires a session for them until
    // it lands.
    const menu_lists_editable_cells = editable_cells
        || (view_request_in_flight && append_admission_but_for_view && !append_in_flight);
    const menu_lists_edit_armed = edit_armed_but_for_view;
    // Cells would take edits but for `edits_paused`: an edit gesture is then
    // refused for App's reason, which App explains.
    const edits_held_by_pause = edits_paused
        && !save_in_flight
        && !highlight_in_flight
        && !view_request_in_flight
        && !close_barrier_active
        && (editing_session_held
            ? csv_editable && !append_in_flight
            : on_request_edit_session !== undefined && !preview_mode);
    // Stable row identities let cuts survive harmless sort/filter/projection
    // changes. Numeric fallback coordinates retain a separate generation guard.
    const clipboard_source = sheet_meta.worksheetId
        ?? `${sheet_index}:${sheet_meta.name}`;
    // Edit callbacks can outlive the render that supplied them. Read admission
    // through refs updated only by the committed tree: mutating them during render
    // would let an abandoned concurrent render change the mounted callbacks' view.
    const editable_cells_ref = useRef(editable_cells);
    const edit_armed_ref = useRef(edit_armed);
    const append_admission_active_ref = useRef(append_admission_active);
    const edit_session_id_ref = useRef(edit_session_id);
    const on_request_edit_session_ref = useRef(on_request_edit_session);
    const on_edit_session_idle_ref = useRef(on_edit_session_idle);
    const on_save_deferred_for_paste_ref = useRef(on_save_deferred_for_paste);
    /**
     * Settled by the commit that makes this grid editable. The grant itself is
     * App state, so the promise App returns resolves before React has rendered
     * it; a gesture replayed then would meet the very gates it waited to pass.
     */
    const editable_commit_ref = useRef<PendingSignal<boolean> | null>(null);
    // Saved cells are shown only while no editing session is held: every
    // write starts from a held session, so none can take a saved cell as its
    // base. App's grant restores first; this catches a session that becomes
    // held any other way, and runs before the effect below lets a gesture see
    // the grid editable. A becoming, not a state: App releases the Save's
    // session as it presents the saved cells, and this grid can still commit
    // once with the session it rendered before that release reached it.
    const session_held_at_commit_ref = useRef(editing_session_held);
    useLayoutEffect(() => {
        const was_held = session_held_at_commit_ref.current;
        session_held_at_commit_ref.current = editing_session_held;
        if (editing_session_held && !was_held) restore_saved();
    });
    useLayoutEffect(() => {
        editable_cells_ref.current = editable_cells;
        edit_armed_ref.current = edit_armed;
        append_admission_active_ref.current = append_admission_active;
        edit_session_id_ref.current = edit_session_id;
        on_request_edit_session_ref.current = on_request_edit_session;
        on_edit_session_idle_ref.current = on_edit_session_idle;
        on_save_deferred_for_paste_ref.current = on_save_deferred_for_paste;
        if (editable_cells) {
            const committed = editable_commit_ref.current;
            editable_commit_ref.current = null;
            committed?.settle(true);
        }
        return () => {
            // Async append admissions retain the callback that requested them.
            // Once this committed grid is replaced, that callback must not be
            // able to mutate its detached pending-row store.
            editable_cells_ref.current = false;
            edit_armed_ref.current = false;
            append_admission_active_ref.current = false;
            edit_session_id_ref.current = undefined;
        };
    }, [
        append_admission_active,
        edit_armed,
        editable_cells,
        edit_session_id,
        on_edit_session_idle,
        on_request_edit_session,
        on_save_deferred_for_paste,
    ]);
    // Declared above, with the dialogs that read them.
    useLayoutEffect(() => {
        edits_held_by_pause_ref.current = edits_held_by_pause;
        on_edit_paused_gesture_ref.current = on_edit_paused_gesture;
    }, [edits_held_by_pause, on_edit_paused_gesture]);
    /**
     * Settled by the commit that renders App's answer to a row admission,
     * with whether the grid takes edits again. The admission resolves before
     * React has rendered that answer, so the grid still refuses every edit.
     */
    const append_answered_ref = useRef<PendingSignal<boolean> | null>(null);
    const append_in_flight_ref = useRef(append_in_flight);
    useLayoutEffect(() => {
        append_in_flight_ref.current = append_in_flight;
        if (append_in_flight) return;
        const answered = append_answered_ref.current;
        append_answered_ref.current = null;
        answered?.settle(editable_cells);
    }, [append_in_flight, editable_cells]);
    /** Set when this grid goes away, for what was waiting on it. */
    const grid_unmounted_ref = useRef(false);
    useEffect(() => {
        grid_unmounted_ref.current = false;
        return () => {
            grid_unmounted_ref.current = true;
            // A gesture still waiting when this grid goes away is told no.
            const committed = editable_commit_ref.current;
            editable_commit_ref.current = null;
            committed?.settle(false);
            const answered = append_answered_ref.current;
            append_answered_ref.current = null;
            answered?.settle(false);
        };
    }, []);
    // Gestures waiting on the session. Counted so the session they are about
    // to use is not released as empty in the moment before they run.
    const session_requests_ref = useRef(0);
    // Row admissions this grid was asked for and has not finished: waiting in
    // its queue behind another, or out with the host. App sees only the one
    // that is out.
    const row_admissions_pending_ref = useRef(0);
    // A press of Undo or Redo that is waiting (see `history_press_held`), and
    // the ticket by which work made before it is still let through. In refs,
    // read when a gesture asks: none of the callbacks below is rebuilt for them.
    const history_press_held_ref = useRef(history_press_held);
    history_press_held_ref.current = history_press_held;
    const on_history_hold_gesture_ref = useRef(on_history_hold_gesture);
    on_history_hold_gesture_ref.current = on_history_hold_gesture;
    const gesture_ticket_ref = useRef(gesture_ticket);
    gesture_ticket_ref.current = gesture_ticket;
    const with_gesture_ticket_ref = useRef(with_gesture_ticket);
    with_gesture_ticket_ref.current = with_gesture_ticket;
    const on_held_typing_end_ref = useRef(on_held_typing_end);
    on_held_typing_end_ref.current = on_held_typing_end;
    const on_gesture_unrecorded_ref = useRef(on_gesture_unrecorded);
    on_gesture_unrecorded_ref.current = on_gesture_unrecorded;
    /** See `on_gesture_unrecorded`. */
    const gesture_unrecorded = useCallback((ticket: number | undefined) => {
        on_gesture_unrecorded_ref.current?.(ticket);
    }, []);
    /** The ticket of a gesture made now, for the continuation that will finish it. */
    const take_gesture_ticket = useCallback((): number | undefined => gesture_ticket_ref.current?.(), []);
    /**
     * Run the synchronous part of a continuation as the gesture that took
     * `ticket`. One that awaits again wraps again when it resumes.
     */
    const run_with_ticket = useCallback(<T,>(ticket: number | undefined, run: () => T): T => {
        const wrap = with_gesture_ticket_ref.current;
        return ticket === undefined || wrap === undefined ? run() : wrap(ticket, run);
    }, []);
    /**
     * Whether a gesture made now is refused because a press of Undo or Redo
     * is waiting. Says so through App when it is.
     */
    const refused_for_history_press = useCallback((): boolean => {
        if (history_press_held_ref.current?.() !== true) return false;
        on_history_hold_gesture_ref.current?.();
        return true;
    }, []);
    /** Keys held for an editor are no longer on their way to one. */
    const notify_held_typing_end = useCallback(() => {
        queueMicrotask(() => on_held_typing_end_ref.current?.());
    }, []);
    /**
     * The pastes Glide has been handed and has not finished, oldest first,
     * which is the order it runs them in: each with the ticket it took when
     * its event arrived. What Glide calls for the paste it is running is run
     * under the head's ticket, however many awaits lie between the event and
     * the call.
     */
    const paste_tickets_ref = useRef<{
        readonly ticket: number | undefined;
        edited: boolean;
        /** The paste's id from Glide: each of its callbacks names it. */
        readonly id?: PasteId;
        /** The rows it appended, once they are in (`append_rows_for_paste`). */
        appendedRowIds?: ReadonlySet<string>;
        /** Where its gesture aimed it (`capture_paste_destination`). */
        readonly destination?: PasteDestination;
        /** Row holds `loaded_paste_rows` took for the rows it vetted, released when the paste ends. */
        pins?: symbol[];
        /**
         * The stores as `loaded_paste_rows` admitted the paste against (the
         * pending rows as of after its own appended rows are installed). A
         * paste writes only over the cells it was admitted over: any other
         * change before its write stops it (`on_cells_edited_for_glide`).
         */
        admitted?: {
            readonly edits: ReadonlyMap<string, DirtyEntry>;
            pending: PendingStructuralChanges;
            changed: boolean;
        };
    }[]>([]);
    /**
     * A Save asked for while an admitted paste waited for the rows it
     * appends: run once that paste ends (`admit_paste`), not refused.
     */
    const save_after_paste_ref = useRef<{
        readonly session: string | undefined;
        readonly run: () => void;
    } | null>(null);
    /** Whether a Save asked for now waits for the pastes queued before it. */
    const save_waits_for_paste = useCallback(
        (): boolean => paste_tickets_ref.current.length > 0,
        [],
    );
    type PasteTicket = (typeof paste_tickets_ref.current)[number];
    /**
     * The paste a Glide callback is for, by the id it passes: never the
     * queue's head, which can be another grid's paste (a grid remounted while
     * a paste in its predecessor waits starts a queue of its own).
     */
    const paste_ticket_for = useCallback(
        (paste_id: PasteId | undefined): PasteTicket | undefined => (
            paste_id === undefined ? undefined : paste_tickets_ref.current.find((entry) => entry.id === paste_id)
        ),
        [],
    );
    /** The paste whose write `on_cells_edited` is running, if any. */
    const committing_paste_ref = useRef<PasteTicket | undefined>(undefined);
    const unpin_paste_rows_ref = useRef(unpin_rows);
    unpin_paste_rows_ref.current = unpin_rows;
    /**
     * The rows each waiting paste appended, by the paste (its ticket; none
     * for a paste the grid holds no ticket for), for its own write to record
     * in the same action and for every other gesture to leave alone. One per
     * paste, as a paste in a remounted grid can wait while its predecessor's
     * paste still does.
     */
    const paste_appends_ref = useRef(new Map<PasteTicket | undefined, {
        readonly before: PendingStructuralChanges;
        readonly rowIds: ReadonlySet<string>;
        /** Takes the rows back out (what Glide's rollback of the paste does). */
        rollback: () => void;
    }>());
    /**
     * The grid went away (every column hidden, say): the pastes it queued are
     * over. Each is stopped (its callbacks find no ticket), and the rows it
     * holds loaded are let go; one whose new rows are in rolls them back when
     * it next looks (Glide sees its grid remounted). A grid mounted next
     * queues its own.
     */
    const retire_grid_pastes = useCallback(() => {
        for (const entry of paste_tickets_ref.current) {
            for (const pin of entry.pins ?? []) unpin_paste_rows_ref.current(pin);
            entry.pins = [];
            // Its new rows go now, before a grid mounted next shows them.
            paste_appends_ref.current.get(entry)?.rollback();
        }
        paste_tickets_ref.current = [];
    }, []);
    // The grid is shown exactly while a column is.
    useLayoutEffect(() => {
        if (!has_visible_columns) retire_grid_pastes();
    }, [has_visible_columns, retire_grid_pastes]);
    /** The committing paste's appended rows, read for its own write only. */
    const paste_history_for = useCallback((source: CellEditSource) => (
        source === 'paste' ? paste_appends_ref.current.get(committing_paste_ref.current) ?? null : null
    ), []);
    /** The Pending Row a Pending Column cell's row key (`p:<id>`) names. */
    const pending_row_of_key = (row_key: string): string | undefined => (
        row_key.startsWith('p:') ? row_key.slice(2) : undefined
    );
    /**
     * Refuse, and say why, an edit to a row the waiting paste appended: the
     * paste rolls its rows back if it stops, which would take the edit with
     * them and leave its Undo entry over rows that are gone. The paste's own
     * write is not refused.
     */
    const refuse_waiting_paste_rows = useCallback((
        pending_row_ids: Iterable<string | undefined>,
    ): boolean => {
        // Every waiting paste's rows but the committing paste's own, which
        // its write records.
        const waiting: ReadonlySet<string>[] = [];
        for (const [owner, appended] of paste_appends_ref.current) {
            if (owner !== undefined && owner === committing_paste_ref.current) continue;
            waiting.push(appended.rowIds);
        }
        if (waiting.length === 0) return false;
        for (const id of pending_row_ids) {
            if (id === undefined || !waiting.some((rows) => rows.has(id))) continue;
            host_bridge.postMessage({ type: 'showWarning', message: PASTE_ROWS_BEING_ADDED_MESSAGE });
            return true;
        }
        return false;
    }, []);
    // What display coordinates currently mean. A gesture held for the session
    // is replayed only if this has not changed underneath it.
    const view_identity_ref = useRef('');
    view_identity_ref.current = `${generation}:${source_generation}:${mapping_generation}`;
    // An editor the grid was asked to open at `cell` before a session
    // existed, and the interval between asking Glide to open it and the editor
    // mounting. Keys typed while it waits are held in `typing` for the editor,
    // and for any edit an Enter or Tab among them leads on to; they are
    // replayed as the session is granted.
    const overlay_intent_ref = useRef<{ cell: Item; typing: HeldTyping } | null>(null);
    // Adds the row an Enter or Tab on the last row moves to; see
    // `append_holding_keys`.
    const append_holding_keys_ref = useRef<(
        navigation: EditorCommitNavigation,
        display_column: number,
        acquire_session?: boolean,
    ) => void>(() => undefined);
    // Commits the open editor; set while one is mounted.
    const open_editor_commit_ref = useRef<((navigation: EditorCommitNavigation) => void) | null>(null);
    // Keys for the editor that is mounting to apply as it opens.
    const opening_editor_keys_ref = useRef<readonly EditorKeyEvent[] | undefined>(undefined);
    // The cell the last editor to close selected as it closed, or null if it
    // selected none (an Escape, or an Enter that appends a row).
    const closed_editor_target_ref = useRef<Item | null>(null);
    const overlay_opening_ref = useRef(false);
    const overlay_mounted_ref = useRef(false);
    const session_surface_open_ref = useRef(false);
    const on_cells_edited_ref = useRef<(
        items: readonly EditListItem[],
        source: CellEditSource,
    ) => boolean | 'refused'>(() => 'refused');
    /**
     * Make this grid editable for a gesture, acquiring the session if there is
     * none. Resolves true once the grid that holds the session has committed,
     * so the caller may run the gesture through the ordinary gates; false when
     * the file is not editable or the host refused.
     */
    const ensure_edit_session = useCallback(async (quiet = false): Promise<boolean> => {
        if (editable_cells_ref.current) return true;
        const request = on_request_edit_session_ref.current;
        if (request === undefined || !edit_armed_ref.current) return false;
        session_requests_ref.current += 1;
        try {
            if (!await request(quiet)) return false;
            // A grid gone meanwhile has settled what was waiting on it, and a
            // signal made now would never be: the gesture is told no. (The
            // session the host granted stays App's, and is let go once a
            // grid is there to answer that it is idle; until then it is
            // held, as before.)
            if (grid_unmounted_ref.current) return false;
            if (editable_cells_ref.current) return true;
            const committed = editable_commit_ref.current ?? pending_signal<boolean>();
            editable_commit_ref.current = committed;
            return await committed.settled;
        } finally {
            session_requests_ref.current -= 1;
        }
    }, []);
    /**
     * Acquire the session for a gesture as `ensure_edit_session` does, and run
     * the gesture's continuation with the answer. The gesture counts as
     * pending (`gesture_pending`) until its continuation has run, not only
     * until the grant lands: a press of Undo or Redo is held across both.
     */
    const with_edit_session = useCallback(async <T,>(run: (granted: boolean) => T): Promise<T> => {
        session_requests_ref.current += 1;
        try {
            return run(await ensure_edit_session());
        } finally {
            session_requests_ref.current -= 1;
        }
    }, [ensure_edit_session]);
    // A row or column press that acquired the session for the drag it may
    // become. Held until the button comes up, so the drop meets the session.
    const drag_holds_session_ref = useRef(false);
    /** Tell App the grid has let go of the session, after the current work settles. */
    const notify_session_idle = useCallback(() => {
        queueMicrotask(() => on_edit_session_idle_ref.current?.());
    }, []);
    /**
     * Admit a paste. The session is held until the paste has run, not just
     * until it is granted: a paste that changes nothing, or is dropped, leaves
     * no store change to prompt App's idle check, so this asks for it.
     */
    /** Name, by identity, where a paste is aimed at its gesture (`PasteDestination`). */
    const capture_paste_destination = useCallback((target: Item): PasteDestination => {
        const projection = pending_projection_ref.current;
        const rows: RowIdentity[] = [];
        for (
            let row = target[1];
            row < projection.rowCount && rows.length < PASTE_DESTINATION_CAPTURED_ROWS;
            row++
        ) {
            // An unloaded row cannot be named; the rest are named later, if
            // the layout holds still until then.
            const identity = projection.row_at(row)?.identity;
            if (identity === undefined) break;
            rows.push(identity);
        }
        return {
            anchorRow: target[1],
            rowCount: projection.rowCount,
            topologyKey: paste_topology_key_ref.current,
            rows,
            columns: projected_columns.slice(Math.max(0, target[0])).map((column) => column.key),
            ahead: [...paste_tickets_ref.current],
        };
    }, [projected_columns]);
    const admit_paste = useCallback((pasted: Promise<void>, target?: Item, paste_id?: PasteId) => {
        session_requests_ref.current += 1;
        // Taken now, while the event that carries the person's intent is
        // live: the paste then crosses the session, the clipboard, and the
        // rows it needs added before it reaches the store. So is where it
        // was aimed.
        const queued: (typeof paste_tickets_ref.current)[number] = {
            ticket: take_gesture_ticket(),
            edited: false,
            ...(paste_id === undefined ? {} : { id: paste_id }),
            ...(target === undefined ? {} : { destination: capture_paste_destination(target) }),
        };
        paste_tickets_ref.current.push(queued);
        void pasted.then(() => {
            session_requests_ref.current -= 1;
            const at = paste_tickets_ref.current.indexOf(queued);
            if (at >= 0) paste_tickets_ref.current.splice(at, 1);
            for (const pin of queued.pins ?? []) unpin_rows(pin);
            // Finished with no edit taken for it: its session was refused,
            // its rows or its rectangle were refused, or its edit was (the
            // pending-changes limit, say). It recorded nothing.
            if (!queued.edited) gesture_unrecorded(queued.ticket);
            // A Save asked for while this paste waited for its rows runs now
            // that it has landed or stopped (`request_save`), unless pastes
            // made before it are still queued behind this one: it runs after
            // the last of them, as the person asked for them in that order.
            const save = save_after_paste_ref.current;
            if (save !== null && paste_tickets_ref.current.length === 0) {
                save_after_paste_ref.current = null;
                save.run();
            }
            notify_session_idle();
        });
        return ensure_edit_session();
    }, [
        capture_paste_destination, ensure_edit_session, gesture_unrecorded, notify_session_idle,
        take_gesture_ticket, unpin_rows,
    ]);
    const acquire_session_for_drag = useCallback(() => {
        if (drag_holds_session_ref.current) return;
        drag_holds_session_ref.current = true;
        // A click releases before the grant lands, when the request still
        // counts as busy: ask again once it settles.
        void ensure_edit_session(true).finally(notify_session_idle);
        // The button coming up ends the drag, and so does the window losing
        // focus: a release outside it may never deliver a mouseup.
        const release = () => {
            window.removeEventListener('mouseup', release, true);
            window.removeEventListener('blur', release);
            // After every listener for this event, the grid's drop among them.
            setTimeout(() => {
                drag_holds_session_ref.current = false;
                on_edit_session_idle_ref.current?.();
            }, 0);
        };
        window.addEventListener('mouseup', release, true);
        window.addEventListener('blur', release);
    }, [ensure_edit_session, notify_session_idle]);

    useEffect(() => {
        if (
            !save_operation
            || save_operation.editSessionId !== edit_session_id
            || csv_save_operations_equal(save_operation_ref.current, save_operation)
        ) return;
        const worksheet = worksheet_payload(save_operation);
        if (saved_presentation_proposal_ref.current?.save_request_id !== save_operation.saveRequestId) {
            saved_presentation_proposal_ref.current = {
                save_request_id: save_operation.saveRequestId,
                generation: loaded_generation_ref.current(),
            };
        }
        save_operation_ref.current = save_operation;
        saved_edits_ref.current = worksheet ? { ...worksheet.edits } : {};
        saved_dirty_ref.current = worksheet ? { ...worksheet.dirtyEdits } : {};
        save_in_flight_ref.current = true;
        set_save_in_flight(true);
    }, [edit_session_id, save_operation, worksheet_payload]);

    const apply_save_lifecycle = useCallback((lifecycle: CsvSaveLifecycle) => {
        if (!is_valid_csv_save_lifecycle(lifecycle)) return;
        if (lifecycle.revision <= applied_save_lifecycle_revision_ref.current) return;
        applied_save_lifecycle_revision_ref.current = lifecycle.revision;
        if (lifecycle.state === 'active') {
            const operation = lifecycle.operation;
            if (operation.editSessionId !== edit_session_id) return;
            const locked = save_operation_ref.current;
            if (locked && !csv_save_operations_equal(locked, operation)) return;
            const worksheet = worksheet_payload(operation);
            save_operation_ref.current = operation;
            saved_edits_ref.current = worksheet ? { ...worksheet.edits } : {};
            saved_dirty_ref.current = worksheet ? { ...worksheet.dirtyEdits } : {};
            if (worksheet) replace_dirty(worksheet.dirtyEdits);
            save_in_flight_ref.current = true;
            set_save_in_flight(true);
            return;
        }

        const operation = save_operation_ref.current;
        // Idle carries no proposal identity, so it cannot settle an operation that
        // may have been proposed after that idle projection was created.
        if (lifecycle.state === 'idle' || !operation) return;
        const correlation = save_lifecycle_correlation(lifecycle);
        if (!correlation || (
            lifecycle.state === 'failed'
                ? correlation.editSessionId !== edit_session_id
                : edit_session_id !== undefined
                    && correlation.editSessionId !== edit_session_id
        )) return;
        if (!terminal_csv_save_settles_operation(lifecycle, operation)) return;

        const pending = Object.fromEntries(store.snapshot());
        const worksheet = worksheet_payload(operation);
        const restore: CsvDirtyMap = worksheet === undefined
            ? pending
            : lifecycle.state === 'failed'
                ? worksheet.dirtyEdits
                : remove_operation_owned_pending_edits(pending, worksheet) ?? {};
        // Release the lock before publishing the recovered map. The hydration and
        // store boundaries make malformed proposals a safe no-op/fallback; keeping
        // the flags first also guarantees the next request is admissible as soon as
        // subscribers observe that recovery.
        save_operation_ref.current = undefined;
        saved_edits_ref.current = {};
        saved_dirty_ref.current = {};
        save_in_flight_ref.current = false;
        set_save_in_flight(false);
        replace_dirty(restore);
    }, [
        edit_session_id,
        replace_dirty,
        sheet_index,
        sheet_meta.name,
        sheet_meta.worksheetId,
        store,
        worksheet_payload,
    ]);

    useEffect(() => {
        apply_save_lifecycle(save_lifecycle);
    }, [apply_save_lifecycle, save_lifecycle]);

    useEffect(() => {
        const handler = (event: MessageEvent) => {
            const msg = event.data;
            if (
                msg?.type !== 'saveOperationStarted'
                && msg?.type !== 'saveResult'
                && msg?.type !== 'editSessionRevoked'
            ) return;
            apply_save_lifecycle(msg.lifecycle as CsvSaveLifecycle);
        };
        window.addEventListener('message', handler);
        return () => window.removeEventListener('message', handler);
    }, [apply_save_lifecycle]);

    // Observable mirror of the open overlay's dirtiness (true when an open editor
    // differs from its base). Declared here so the editing-status effect below can
    // depend on it; driven by the tracking editor wrapper further down.
    const [live_uncommitted, set_live_uncommitted] = useState(false);

    // Surface editing state to App (toolbar dot, pending-edit persistence,
    // conflict banner). Object.fromEntries snapshots the live Map per change.
    useEffect(() => {
        on_editing_change?.({
            is_dirty: dirty_cells.size > 0 || has_pending_structural_changes(pending_rows),
            has_live_uncommitted: live_uncommitted,
            save_in_flight,
            edits: Object.fromEntries(dirty_cells),
            conflicted: [...conflicted_keys],
        });
    }, [
        dirty_cells,
        conflicted_keys,
        live_uncommitted,
        on_editing_change,
        pending_rows,
        save_in_flight,
    ]);

    // Last payload actually posted, per session. Guards against re-posting a map
    // the host already holds — which is not merely wasted work, because the host
    // reads *any* pendingEditsChanged as "the user moved on from the failed save":
    // it clears `failedSaveTombstone` and retires the `failed` lifecycle. A failed
    // save re-installs the session store, and install force-notifies across the
    // hydration boundary, so the effect below re-runs with the failed operation's
    // *own* map. Echoing that back would satisfy the host's "unused shared state"
    // predicate with the cleanup obligation unmet, and the failed edits would
    // survive into the next edit session. Keying on the session id as well as the
    // payload keeps a freshly granted session from being stranded with a map the
    // host recorded under the previous one.
    const post_pending_edits = useCallback((
        edits: Record<string, DirtyEntry> | null,
        force = false,
    ): number => {
        if (!edit_session_id) return 0;
        if (edit_admission_is_fenced()) {
            return pending_changes_durability.snapshot(edit_session_id)
                .highestProducedSequence;
        }
        // This shell's own sheet, index and name both: the session is
        // workbook-scoped, so the post names the slot it is a complete map of,
        // and the name lets the host follow the sheet through a reorder that
        // lands while the write is queued.
        const changes: WorksheetPendingChanges = Object.freeze({
            sheetIndex: sheet_index,
            sheetName: sheet_meta.name,
            ...(sheet_meta.worksheetId === undefined
                ? {}
                : { worksheetId: sheet_meta.worksheetId }),
            cells: Object.freeze({ ...(edits ?? {}) }),
            ...pending_store.snapshot(),
        });
        return pending_changes_durability.publish(
            edit_session_id,
            changes,
            source_generation,
            force,
        );
    }, [
        edit_admission_is_fenced,
        edit_session_id,
        sheet_index,
        sheet_meta.name,
        sheet_meta.worksheetId,
        pending_store,
        source_generation,
    ]);

    // Persist a complete dirty map under a renderer-monotonic sequence. The host
    // acknowledges only after the corresponding state-store write resolves.
    useEffect(() => {
        if (!editing_session_held || !edit_session_id || save_in_flight_ref.current) return;
        post_pending_edits(
            dirty_cells.size > 0 ? Object.fromEntries(dirty_cells) : null,
        );
    }, [
        dirty_cells,
        editing_session_held,
        edit_session_id,
        pending_rows,
        post_pending_edits,
        save_in_flight,
    ]);

    // Mirror read imperatively by the save handle (which must stay stable so the
    // ref App holds doesn't churn): the current selection. The dirty map needs no
    // mirror — `store` is a stable handle whose reads are always current, so it
    // sits in a dep array without churning.
    // get_cell_content reads dirty/conflict state through `store` and the ref
    // below, never through the subscribed `dirty_cells`, so its identity stays
    // stable across edits — otherwise every commit would rebuild the closure and
    // invalidate Glide's whole per-cell cache. Targeted repaints (below) drive the
    // actual damage instead.
    // conflicted_keys still needs a mirror: it is derived (in the hook from
    // get_cell_raw, then unioned with the host's rejected keys above) rather than
    // stored, so there is nothing stable to read it from.
    const conflicted_keys_ref = useRef(conflicted_keys);
    conflicted_keys_ref.current = conflicted_keys;
    const pending_active_cell = useCallback(() => {
        const cell = grid_selection_ref.current.current?.cell;
        if (cell === undefined) return undefined;
        const projected = pending_projection.row_at(cell[1]);
        if (projected?.kind !== 'pending' && projected?.kind !== 'replacement') {
            return undefined;
        }
        const source_column = source_column_for_display(cell[0]);
        return source_column === undefined ? undefined : {
            pendingRowId: projected.row.id,
            sourceColumn: source_column,
        };
    }, [pending_projection, source_column_for_display]);
    const source_active_cell = useCallback(() => {
        const cell = grid_selection_ref.current.current?.cell;
        if (cell === undefined) return undefined;
        const projected = pending_projection.row_at(cell[1]);
        if (projected?.kind !== 'source') return undefined;
        const source_row = projected.identity?.sourceRow ?? get_source_row(projected.sourceDisplayRow);
        const source_column = source_column_for_display(cell[0]);
        return source_row === undefined || source_column === undefined
            ? undefined
            : { sourceRow: source_row, sourceColumn: source_column };
    }, [get_source_row, pending_projection, source_column_for_display]);
    useLayoutEffect(() => {
        if (!grid_focus_ref) return;
        const handle: GridFocusHandle = {
            generation,
            has_focus: () => grid_owns_focus(
                grid_root_ref.current,
                document.activeElement,
            ),
            focus: focus_grid,
            pending_active_cell,
            source_active_cell,
        };
        grid_focus_ref.current = handle;
        return () => {
            if (grid_focus_ref.current === handle) grid_focus_ref.current = null;
        };
    }, [focus_grid, generation, grid_focus_ref, pending_active_cell, source_active_cell]);
    // Populated once the truncated-cell tooltip helpers mount below; row menus
    // open from an earlier hook, so they clear via this ref rather than a TDZ.
    const hide_cell_tooltip_ref = useRef<() => void>(() => {});
    // Row Delete and Restore appear only where the file can be edited and the
    // host reports structural editing for this worksheet.
    const structure_items_offered = structural_support !== undefined
        && ((editing_session_held && csv_editable && edit_session_id !== undefined)
            // Before a session exists the items are offered all the same; the
            // menu, shortcut, or drag that reaches for one acquires it. While
            // a view request is in flight they stay offered and none of those
            // acts: each asks `editable_cells` or `edit_armed` first.
            || menu_lists_edit_armed);
    const promoted_header_row = sheet_meta.excelFirstRowHeader?.active === true
        ? sheet_meta.excelFirstRowHeader.sourceRow ?? 0
        : undefined;
    /**
     * How a gutter selection resolves to row identities, for the row menu, the
     * Move shortcuts, and a row drag alike.
     */
    const row_structure_selection_options = useMemo((): RowStructureSelectionOptions => ({
        bodyStart: body_start,
        isRemoved: is_removed_source_row,
        removedSourceRows: pending_rows.rowLayout?.removedSourceRows ?? [],
        // Untransformed, a source-display row maps to its source row
        // arithmetically (skipping a promoted header row), so an unloaded row
        // still resolves.
        ...(body_view_transformed ? {} : {
            sourceRowFor: (source_display_row: number) => {
                const source_row = promoted_header_row !== undefined
                    && source_display_row >= promoted_header_row
                    ? source_display_row + 1
                    : source_display_row;
                return source_row < sheet_meta.sourceRowCount
                    ? source_row
                    : undefined;
            },
            // The same mapping for a run: consecutive, except that it steps
            // over a promoted header row.
            sourceRowsFor: (source_display_start: number, count: number) => {
                const out: { start: number; count: number }[] = [];
                const push = (start: number, length: number) => {
                    const capped = Math.min(length, sheet_meta.sourceRowCount - start);
                    if (capped > 0) out.push({ start, count: capped });
                };
                const end = source_display_start + count;
                if (promoted_header_row === undefined || end <= promoted_header_row) {
                    push(source_display_start, count);
                } else if (source_display_start >= promoted_header_row) {
                    push(source_display_start + 1, count);
                } else {
                    push(source_display_start, promoted_header_row - source_display_start);
                    push(promoted_header_row + 1, end - promoted_header_row);
                }
                return out;
            },
        }),
    }), [
        body_start,
        body_view_transformed,
        is_removed_source_row,
        pending_rows.rowLayout,
        promoted_header_row,
        sheet_meta.sourceRowCount,
    ]);
    const row_structure_selection_options_ref = useRef(row_structure_selection_options);
    row_structure_selection_options_ref.current = row_structure_selection_options;
    const open_row_marker_menu = useCallback((request: {
        x: number;
        y: number;
        row: number;
        display_rows: DisplayRowInterval[];
    }) => {
        hide_cell_tooltip_ref.current();
        const source_intervals = pending_projection.source_display_intervals(
            request.display_rows,
        );
        const pending_ids = new Set<string>();
        const removal_rows = new Set<number>();
        for (const interval of request.display_rows) {
            for (
                let row = Math.max(interval.start, pending_projection.deletedBandStart);
                row <= interval.end;
                row += 1
            ) {
                const projected = pending_projection.row_at(row);
                if (
                    projected?.kind === 'removal'
                    || projected?.kind === 'replacement'
                ) removal_rows.add(projected.removal.sourceRow);
                if (projected?.kind === 'pending' || projected?.kind === 'replacement') {
                    pending_ids.add(projected.row.id);
                }
            }
            // Pending Inserted Rows, inline in layout mode.
            for (const row of pending_projection.inline_pending_display_rows(interval.start, interval.end)) {
                const projected = pending_projection.row_at(row);
                if (projected?.kind === 'pending') pending_ids.add(projected.row.id);
            }
        }
        set_context_menu({
            kind: 'row',
            x: request.x,
            y: request.y,
            row: request.row,
            row_number: typeof row_marker_options === 'string'
                ? request.row + 1
                : row_marker_options.getRowNumber(request.row) ?? request.row + 1,
            selected_row_count: request.display_rows.reduce(
                (total, interval) => total + interval.end - interval.start + 1,
                0,
            ),
            source_display_rows: source_intervals,
            display_rows: {
                rows: request.display_rows,
                topology_key: display_rows_key_ref.current,
            },
            can_fit_rows: on_row_fit !== undefined
                && !preview_mode
                && rows_hold_fit_target(pending_projection, request.display_rows),
            pending_row_ids: [...pending_ids],
            tail_removal_source_rows: [...removal_rows],
            ...(structure_items_offered
                ? {
                    structure: resolve_row_structure_selection(
                        pending_projection,
                        request.display_rows,
                        row_structure_selection_options,
                    ),
                }
                : {}),
        });
    }, [
        on_row_fit,
        pending_projection,
        preview_mode,
        row_marker_options,
        row_structure_selection_options,
        structure_items_offered,
    ]);
    const row_markers = use_row_marker_selection({
        row_count,
        selection_ref: grid_selection_ref,
        set_selection: (selection) => {
            deferred_pending_topology_selection_ref.current = null;
            grid_selection_ref.current = selection;
            set_grid_selection(selection);
        },
        on_open_menu: open_row_marker_menu,
    });
    /**
     * The cells a Highlight gesture would change: source columns go to the
     * host, and Pending Columns, which have no source column, are written
     * into the Pending Column itself.
     */
    const current_highlight_selection = useCallback(() => {
        const result = highlight_selection_from_grid(
            grid_selection_ref.current,
            row_count,
            column_projection,
            merges,
        );
        if (result === null) return null;
        const { selection } = result;
        const pending_column_ids = result.pendingDisplayColumns.flatMap((display_column) => {
            const identity = projected_columns[display_column]?.identity;
            return identity?.kind === 'pending' ? [identity.pendingColumnId] : [];
        });
        const has_highlightable_row = pending_column_ids.length > 0
            || (selection.sourceColumns.length > 0 && selection.displayRows.some((interval) => (
                interval.start < pending_projection.deletedBandStart
                || interval.end >= pending_projection.pendingBandStart
            )));
        return has_highlightable_row ? { selection, pendingColumnIds: pending_column_ids } : null;
    }, [column_projection, merges, pending_projection, projected_columns, row_count]);
    const mutate_highlight_selection = useCallback((mutation: CellHighlightMutation): boolean => {
        if (gestures_admitted !== undefined && !gestures_admitted()) {
            // Said while a press of Undo or Redo is waiting, or while App
            // pauses edits (a pending row's highlight is an edit of its store).
            if (!refused_for_history_press() && edits_held_by_pause) on_edit_paused_gesture?.();
            return false;
        }
        const target = current_highlight_selection();
        if (!target) return false;
        const { selection, pendingColumnIds: pending_column_ids } = target;
        const compressed_source_intervals: DisplayRowInterval[] = [];
        const pending_ids = new Set<string>();
        for (const interval of selection.displayRows) {
            const source_end = Math.min(
                interval.end,
                pending_projection.deletedBandStart - 1,
            );
            if (source_end >= interval.start) {
                compressed_source_intervals.push({ start: interval.start, end: source_end });
            }
            for (
                let row = Math.max(interval.start, pending_projection.pendingBandStart);
                row <= interval.end;
                row += 1
            ) {
                const projected = pending_projection.row_at(row);
                if (projected?.kind === 'pending' || projected?.kind === 'replacement') {
                    pending_ids.add(projected.row.id);
                }
            }
            // Pending Inserted Rows, inline in layout mode, where the source
            // arm above skips them.
            for (const row of pending_projection.inline_pending_display_rows(interval.start, interval.end)) {
                const projected = pending_projection.row_at(row);
                if (projected?.kind === 'pending') pending_ids.add(projected.row.id);
            }
        }
        const source_intervals = selection.sourceColumns.length === 0
            ? []
            : pending_projection.source_display_intervals(compressed_source_intervals);
        // Pending Column cells: every live row of the selection, keyed by row identity.
        const column_highlights: PendingColumnHighlightEdit[] = [];
        if (pending_column_ids.length > 0) {
            for (const interval of selection.displayRows) {
                for (let row = interval.start; row <= interval.end; row += 1) {
                    const row_target = pending_column_row_target(row);
                    if (row_target === undefined && pending_projection.row_at(row)?.kind === 'source') {
                        // A source row whose page is not resident has no
                        // identity to key its cell by. Skipping it would apply
                        // the highlight to part of the selection, uncounted.
                        host_bridge.postMessage({ type: 'showWarning', message: ROWS_NOT_LOADED_MESSAGE });
                        return false;
                    }
                    if (row_target === undefined || !row_target.live) continue;
                    for (const pendingColumnId of pending_column_ids) {
                        column_highlights.push({
                            pendingColumnId,
                            rowKey: row_target.key,
                            color: mutation.type === 'set' ? mutation.color : undefined,
                        });
                    }
                    if (column_highlights.length > MAX_PENDING_COLUMN_HIGHLIGHTS) {
                        host_bridge.postMessage({
                            type: 'showWarning',
                            message: TOO_MANY_PENDING_COLUMN_HIGHLIGHTS_MESSAGE,
                        });
                        return false;
                    }
                }
            }
        }
        if (refuse_waiting_paste_rows([
            ...pending_ids,
            ...column_highlights.map((highlight) => pending_row_of_key(highlight.rowKey)),
        ])) return false;
        if (pending_ids.size === 0 && column_highlights.length === 0) {
            if (source_intervals.length > 0) {
                on_highlight_selection({
                    ...selection,
                    displayRows: source_intervals,
                }, mutation);
            }
            return source_intervals.length > 0;
        }
        const before = pending_store.snapshot();
        const row_highlighted: PendingStructuralChanges = {
            ...before,
            appendedRows: stored_pending_rows(before).map((row) => {
                if (!pending_ids.has(row.id)) return row;
                const highlights: Record<string, CellHighlightColor> = {
                    ...(row.highlights ?? {}),
                };
                for (const column of selection.sourceColumns) {
                    if (mutation.type === 'set') highlights[column] = mutation.color;
                    else delete highlights[column];
                }
                return {
                    ...row,
                    ...(Object.keys(highlights).length === 0
                        ? { highlights: undefined }
                        : { highlights }),
                };
            }),
        };
        const column_plan = plan_pending_column_highlights(
            row_highlighted,
            structure_context.worksheet,
            column_highlights,
        );
        const after = column_plan?.next ?? row_highlighted;
        const column_changes = column_plan === undefined ? [] : [column_plan.change];
        const refusal_before = envelope_refusal_sequence_ref.current;
        const pending_stage = pending_store.stage_replace(edit_session_id, before, after);
        if (pending_stage === undefined) {
            if (envelope_refusal_sequence_ref.current !== refusal_before) {
                show_pending_size_warning();
            }
            return false;
        }
        const label = mutation.type === 'set' ? 'Highlight cells' : 'Clear highlights';
        if (source_intervals.length === 0) {
            const changes = pending_row_history_changes(
                history_capture?.worksheet ?? {
                    sheetIndex: sheet_index,
                    ...(sheet_meta.name === undefined ? {} : { sheetName: sheet_meta.name }),
                    ...(sheet_meta.worksheetId === undefined
                        ? {}
                        : { worksheetId: sheet_meta.worksheetId }),
                },
                before,
                after,
                undefined,
                column_changes,
            );
            const participants: StagedMutation[] = [pending_stage];
            if (history_capture !== undefined && changes.length > 0) {
                participants.push(history_capture.history.stage_record({ label, changes }));
            }
            return commit_staged_transaction(participants);
        }
        const pending_changes = pending_row_history_changes(
            history_capture?.worksheet ?? {
                sheetIndex: sheet_index,
                ...(sheet_meta.name === undefined ? {} : { sheetName: sheet_meta.name }),
                ...(sheet_meta.worksheetId === undefined
                    ? {}
                    : { worksheetId: sheet_meta.worksheetId }),
            },
            before,
            after,
            undefined,
            column_changes,
        );
        const pending_gesture: PendingHostGesture = {
            commit: (source_changes, gesture_label) => {
                const participants: StagedMutation[] = [pending_stage];
                if (history_capture !== undefined) {
                    participants.push(history_capture.history.stage_record({
                        label: gesture_label,
                        changes: [...source_changes, ...pending_changes],
                    }));
                }
                return commit_staged_transaction(participants);
            },
            cancel: () => {},
        };
        on_highlight_selection({
            ...selection,
            displayRows: source_intervals,
        }, mutation, pending_gesture);
        return true;
    }, [
        current_highlight_selection,
        edit_session_id,
        edits_held_by_pause,
        gestures_admitted,
        history_capture,
        on_edit_paused_gesture,
        on_highlight_selection,
        pending_column_row_target,
        pending_projection,
        pending_store,
        sheet_index,
        sheet_meta.name,
        sheet_meta.worksheetId,
        show_pending_size_warning,
        structure_context.worksheet,
    ]);
    useLayoutEffect(() => {
        if (!highlight_ref) return;
        const handle: HighlightSelectionHandle = {
            apply: (color) => mutate_highlight_selection({ type: 'set', color }),
            clear: () => mutate_highlight_selection({ type: 'clear' }),
        };
        highlight_ref.current = handle;
        return () => {
            if (highlight_ref.current === handle) highlight_ref.current = null;
        };
    }, [highlight_ref, mutate_highlight_selection]);
    const highlight_selection_available = current_highlight_selection() !== null;
    useEffect(() => {
        on_highlight_selection_available_change?.(highlight_selection_available);
    }, [highlight_selection_available, on_highlight_selection_available_change]);
    // The row the selection is on (its current cell, else its first selected
    // row), offered to the Header Row button only when it is a file row and
    // the gutter numbers it as that file row, so "row N" means what it shows.
    // `rows` is read defensively: tests hand GridShell stand-in selections.
    const selected_display_row = grid_selection.current?.cell[1]
        ?? (typeof grid_selection.rows?.first === 'function' ? grid_selection.rows.first() : undefined);
    const header_row_choice = useMemo((): HeaderRowChoice | undefined => {
        if (selected_display_row === undefined) return undefined;
        const projected = pending_projection.row_at(selected_display_row);
        if (projected?.kind !== 'source' || projected.identity === undefined) return undefined;
        const source_row = projected.identity.sourceRow;
        const row_number = typeof row_marker_options === 'string'
            ? undefined
            : row_marker_options.getRowNumber(selected_display_row);
        if (row_number !== source_row + 1) return undefined;
        // Host display space, as the row menu's "Use row as header" posts it.
        const display_row = pending_projection.source_display_intervals([
            { start: selected_display_row, end: selected_display_row },
        ])[0]?.start;
        return display_row === undefined ? undefined : { display_row, source_row };
    }, [pending_projection, row_marker_options, selected_display_row]);
    const header_choice_display_row = header_row_choice?.display_row;
    const header_choice_source_row = header_row_choice?.source_row;
    useEffect(() => {
        on_header_row_choice_change?.(
            header_choice_display_row === undefined || header_choice_source_row === undefined
                ? undefined
                : { display_row: header_choice_display_row, source_row: header_choice_source_row },
        );
    }, [header_choice_display_row, header_choice_source_row, on_header_row_choice_change]);
    useEffect(() => () => on_header_row_choice_change?.(undefined), [on_header_row_choice_change]);
    const focused_source_column_ref = useRef<number | undefined>(
        visible_source_columns[0],
    );
    const write_grid_selection = useCallback((
        selection: GridSelection,
        preserve_deferred_topology = false,
    ) => {
        if (!preserve_deferred_topology) {
            deferred_pending_topology_selection_ref.current = null;
        }
        if (selection.current) {
            focused_source_column_ref.current = source_column_for_display(
                selection.current.cell[0],
            );
        }
        grid_selection_ref.current = selection;
        set_grid_selection(selection);
    }, [source_column_for_display]);
    useLayoutEffect(() => {
        const previous = committed_pending_projection_ref.current;
        const previous_key = committed_pending_projection_key_ref.current;
        let captured = pending_topology_selection_ref.current;
        pending_topology_selection_ref.current = null;
        committed_pending_projection_ref.current = pending_projection;
        committed_pending_projection_key_ref.current = pending_selection_topology_key;
        const topology_changed = previous_key !== pending_selection_topology_key;
        // Menu callbacks capture numeric display coordinates. Any pending-row
        // topology change can put a different identity at that coordinate, so
        // close before the user can invoke an action against the replacement.
        if (topology_changed) set_context_menu(null);
        const deferred = deferred_pending_topology_selection_ref.current;
        if (
            deferred !== null
            && deferred.activeCandidateSourceRows.size === 0
            && deferred.topologyKey === pending_selection_topology_key
        ) {
            deferred_pending_topology_selection_ref.current = null;
            write_grid_selection(deferred.selection, true);
            return;
        }
        let restored_deferred = false;
        if (deferred !== null && deferred.candidates.every((candidate) => (
            pending_projection.display_row_for_identity(candidate.identity) !== undefined
            || candidate.identity.kind === 'source'
                && resolved_source_display_rows.generation === generation
                && resolved_source_display_rows.mappingGeneration === mapping_generation
                && resolved_source_display_rows.rows.has(candidate.identity.sourceRow)
        ))) {
            captured = capture_pending_topology_selection(
                deferred.selection,
                deferred.projection,
                deferred.candidates.map(({ identity }) => {
                    const old_display_row = identity.kind === 'source'
                        ? authoritative_display_row_for_source(identity.sourceRow)
                        : undefined;
                    return {
                        identity,
                        ...(old_display_row === undefined ? {} : { oldDisplayRow: old_display_row }),
                    };
                }),
            );
            deferred_pending_topology_selection_ref.current = null;
            restored_deferred = true;
        }
        if (!topology_changed && !restored_deferred) return;
        if (captured === null && previous !== null && previous !== pending_projection) {
            // Projection-only topology changes (notably a transformed removal's
            // inverse lookup resolving) have no store notification from which to
            // capture. The last committed projection still owns the current
            // numeric selection, so take the same identity snapshot here.
            captured = capture_pending_topology_selection(
                grid_selection_ref.current,
                previous,
                pending_rows.tailRemovals.map((removal) => {
                    const resolved = resolved_source_display_rows.generation === generation
                        && resolved_source_display_rows.mappingGeneration === mapping_generation
                        ? resolved_source_display_rows.rows.get(removal.sourceRow)
                        : undefined;
                    return {
                        identity: {
                            kind: 'source' as const,
                            sourceRow: removal.sourceRow,
                        },
                        ...(typeof resolved === 'number'
                            ? { oldDisplayRow: resolved }
                            : {}),
                    };
                }),
            );
        }
        if (captured === null) return;
        write_grid_selection(remap_pending_topology_selection(
            captured,
            pending_projection,
        ), true);
    }, [
        authoritative_display_row_for_source,
        pending_selection_topology_key,
        pending_projection,
        write_grid_selection,
    ]);
    // A page that settles where a removed row sits moves the rows after it
    // without changing the topology: a menu holding grid indices closes, as
    // it does for a topology change.
    const committed_display_rows_key_ref = useRef(display_rows_key);
    useLayoutEffect(() => {
        if (committed_display_rows_key_ref.current === display_rows_key) return;
        committed_display_rows_key_ref.current = display_rows_key;
        // Only a row or cell menu names rows; a column menu stays.
        if (context_menu?.kind !== 'row' && context_menu?.kind !== 'cell') return;
        // Closed from here, not by the menu: give the grid the focus the
        // menu held, as the menu does when it is dismissed.
        const active = document.activeElement;
        const menu_held_focus = active instanceof Element && active.closest('[role="menu"]') !== null;
        set_context_menu(null);
        if (menu_held_focus) grid_ref.current?.focus();
    }, [context_menu, display_rows_key]);
    const select_active_display_cell = useCallback((target: Item) => {
        // Merge snapping is required here: the vendored grid's canonicalization
        // chokepoint (setGridSelection) covers selections *it* originates —
        // mouse, keyboard, a11y — not controlled writes, which render as
        // handed. It also keeps grid_selection_ref correct synchronously (the
        // context menu and highlight paths read it before any grid
        // round-trip).
        const { cell, range } = expand_glide_selection(
            target,
            { x: target[0], y: target[1], width: 1, height: 1 },
            merges,
        );
        const selection: GridSelection = {
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: { cell, range, rangeStack: [] },
        };
        write_grid_selection(selection);
        grid_ref.current?.scrollTo(cell[0], cell[1]);
    }, [merges, write_grid_selection]);
    // ---- Find (docs/superpowers/specs/2026-11-12-find-in-cells-design.md) ----
    // Any input that decides a cell's text or a display coordinate bumps the
    // epoch; a scan checks it after every await and stops once it is stale.
    // `paste_topology_key` stands in for the projection: `pending_projection`
    // itself is rebuilt whenever a page lands, which the scan's own loads cause.
    const find_epoch_ref = useRef(0);
    useEffect(() => {
        find_epoch_ref.current += 1;
    }, [
        diff_mode,
        dirty_cells,
        formula_results,
        generation,
        paste_topology_key,
        pending_formula_impact,
        // Pending Row cell edits mutate `pending_rendered_rows` in place.
        pending_payload_revision,
        pending_rendered_rows,
        removal_rendered_rows,
        show_formatting,
        source_formula_results,
    ]);
    useEffect(() => () => {
        find_epoch_ref.current += 1;
    }, []);
    const find_in_flight_ref = useRef<Promise<unknown>>(Promise.resolve());
    /**
     * The text a Pending Column cell paints, by its row key: a formula's
     * calculated result once known (its rendered text until then), or the
     * value, each through the number format the cell has once saved. Find and
     * auto-fit both read it, so neither can disagree with the paint.
     */
    const pending_column_cell_painted_text = useCallback((column: PendingColumn, row_key: string): string => {
        const cell = column.cells[row_key];
        if (cell === undefined) return '';
        const text = pending_column_cell_text(cell);
        const number_format = show_formatting ? pending_column_number_format(column, row_key) : undefined;
        if (edit_syntax !== 'markdown' || !xlsx_edit_writes_formula(cell.value, cell.valueRuns?.runs)) {
            return pending_column_value_display(cell, text, number_format, show_formatting && edit_syntax === 'markdown');
        }
        const display = formula_display_for(cell.value, cell.formulaAnchors, cell.valueEditOrder ?? 0);
        if (display.kind === 'unrenderable') return display.result;
        const key = pending_column_result_key(
            formula_anchor_workbook?.worksheets[sheet_index],
            column.id,
            row_key,
        );
        return calculated_formula_display(
            key === undefined ? undefined : formula_results_ref.current?.get(key),
            show_formatting,
            { numberFormat: number_format },
        ) ?? text;
    }, [
        edit_syntax,
        formula_anchor_workbook,
        formula_display_for,
        pending_column_cell_text,
        pending_column_number_format,
        sheet_index,
        show_formatting,
    ]);
    /** The text a Pending Column cell paints, by its display position. */
    const pending_column_painted_text = useCallback((display_column: number, row: number): string => {
        const identity = projected_columns[display_column]?.identity;
        if (identity?.kind !== 'pending') return '';
        const column = pending_columns_by_id.get(identity.pendingColumnId);
        const target = pending_column_row_target(row);
        return column === undefined || target === undefined ? '' : pending_column_cell_painted_text(column, target.key);
    }, [
        pending_column_cell_painted_text,
        pending_column_row_target,
        pending_columns_by_id,
        projected_columns,
    ]);
    /**
     * A formula in a Pending Row cell, or a tail removal's, as painted: its
     * text for the current layouts and its calculated result once known (an
     * unrenderable formula's error). Undefined for a cell with no formula.
     */
    const pending_row_formula = useCallback((
        rendered_cell: RenderedCell | null | undefined,
        pending_cell: PendingRowCell | undefined,
        prospective_row: number,
        source_column: number,
    ): { readonly display: FormulaDisplay; readonly result: string | undefined } | undefined => {
        if (rendered_cell?.formula === undefined) return undefined;
        const display = formula_display_for(
            rendered_cell.formula,
            pending_cell?.formulaAnchors,
            pending_cell?.valueEditOrder ?? 0,
        );
        if (display.kind === 'unrenderable') return { display, result: display.result };
        const key = pending_formula_result_key_for(prospective_row, source_column);
        return {
            display,
            result: calculated_formula_display(
                key === undefined ? undefined : formula_results_ref.current?.get(key),
                show_formatting,
                rendered_cell,
            ),
        };
    }, [formula_display_for, pending_formula_result_key_for, show_formatting]);
    /**
     * The text a Pending Row cell, or a tail removal's, paints. Find and
     * auto-fit both read it, so neither can disagree with the paint.
     */
    const pending_row_painted_text = useCallback((
        rendered_cell: RenderedCell | null | undefined,
        pending_cell: PendingRowCell | undefined,
        prospective_row: number,
        source_column: number,
    ): string => {
        const formula = pending_row_formula(rendered_cell, pending_cell, prospective_row, source_column);
        return displayed_text(
            rendered_cell,
            show_formatting,
            formula === undefined
                ? undefined
                : formula.result === undefined
                    ? { editable: false, formula_result_pending: true }
                    : { editable: false, formula_result: formula.result },
        );
    }, [pending_row_formula, show_formatting]);
    /** The text a cell paints, from the same inputs `get_cell_content` uses. */
    /** Whether a display row shows the blank stand-in for a row too heavy to post. */
    const display_row_withheld = useCallback((row: number): boolean => {
        const projected = pending_projection_ref.current.row_at(row);
        if (projected !== undefined && projected.kind !== 'source') return false;
        return is_row_withheld(projected?.kind === 'source' ? projected.sourceDisplayRow : row);
    }, [is_row_withheld]);
    const find_text_at = useCallback((position: FindPosition): string => {
        const source_column = visible_source_columns[position.column];
        if (source_column === undefined) return pending_column_painted_text(position.column, position.row);
        const projected_row = pending_projection_ref.current.row_at(position.row);
        if (projected_row !== undefined && projected_row.kind !== 'source') {
            return projected_row.kind === 'removal'
                ? pending_row_painted_text(
                    removal_rendered_rows.get(projected_row.removal.sourceRow)?.[source_column],
                    undefined,
                    projected_row.intendedPhysicalRow,
                    source_column,
                )
                : pending_row_painted_text(
                    pending_rendered_rows.get(projected_row.row.id)?.[source_column],
                    projected_row.row.cells[source_column],
                    projected_row.intendedPhysicalRow,
                    source_column,
                );
        }
        const source_display_row = projected_row?.kind === 'source'
            ? projected_row.sourceDisplayRow
            : position.row;
        const source_row = projected_row?.kind === 'source'
            ? projected_row.identity?.sourceRow ?? get_source_row(source_display_row)
            : get_source_row(source_display_row);
        const loaded_cell = get_row(source_display_row)?.[source_column];
        if (source_row === undefined) return displayed_text(loaded_cell, show_formatting, undefined);
        const key = cell_key(source_row, source_column);
        const overlay = value_overlay_for_cell(
            source_row,
            source_column,
            key,
            loaded_cell,
            store.get(key),
        );
        return displayed_text(
            loaded_cell,
            show_formatting,
            overlay === undefined ? undefined : { editable: false, ...overlay },
        );
    }, [
        get_row,
        get_source_row,
        pending_column_painted_text,
        pending_rendered_rows,
        pending_row_painted_text,
        removal_rendered_rows,
        show_formatting,
        store,
        value_overlay_for_cell,
        visible_source_columns,
    ]);
    /**
     * Grid rows from `row` in `direction` whose loader rows touch at most
     * FIND_CHUNK_PAGES distinct pages. Rows that are not source-backed need no
     * page; FIND_CHUNK_MAX_ROWS bounds the planning walk over long runs of them.
     */
    const plan_find_chunk = useCallback((
        row: number,
        direction: FindDirection,
        max_pages = FIND_CHUNK_PAGES,
    ): FindChunk => {
        const projection = pending_projection_ref.current;
        const page_size = get_page_size();
        const pages = new Set<number>();
        let start = row;
        let end = row;
        for (
            let next = row, walked = 0;
            next >= 0 && next < projection.rowCount && walked < FIND_CHUNK_MAX_ROWS;
            next += direction, walked += 1
        ) {
            const projected = projection.row_at(next);
            const source_display_row = projected === undefined
                ? next
                : projected.kind === 'source' ? projected.sourceDisplayRow : undefined;
            if (source_display_row !== undefined) {
                const page = Math.floor(source_display_row / page_size);
                if (!pages.has(page) && pages.size === max_pages) break;
                pages.add(page);
            }
            if (direction === 1) end = next;
            else start = next;
        }
        return { start, end };
    }, [get_page_size]);
    /**
     * Tell the user that the operation whose rows did not load stopped because
     * the file changed on disk (the host loads it again without a word: a
     * scroll over the change needs none). Once per stopped operation.
     */
    const report_rows_unavailable = useCallback((): boolean => {
        if (!rows_unavailable()) return false;
        host_bridge.postMessage({ type: 'showWarning', message: FILE_CHANGED_WHILE_LOADING_MESSAGE });
        return true;
    }, [rows_unavailable]);
    /** Pin and load each page the chunk's source-backed rows sit on. */
    const load_find_chunk = useCallback(async (
        chunk: FindChunk,
    ): Promise<(() => void) | false | 'repaged'> => {
        const revision = repage_count();
        const projection = pending_projection_ref.current;
        const page_size = get_page_size();
        const pages = new Set<number>();
        for (let row = chunk.start; row <= chunk.end; row += 1) {
            const projected = projection.row_at(row);
            const source_display_row = projected === undefined
                ? row
                : projected.kind === 'source' ? projected.sourceDisplayRow : undefined;
            if (source_display_row !== undefined && source_display_row < source_row_count) {
                pages.add(Math.floor(source_display_row / page_size));
            }
        }
        const ranges = [...pages].map((page) => ({
            start: page * page_size,
            end: Math.min(source_row_count, (page + 1) * page_size) - 1,
        }));
        const pins = ranges.map((range) => pin_rows(range.start, range.end));
        const release = () => {
            for (const pin of pins) unpin_rows(pin);
            trim_rows();
        };
        try {
            // A chunk is planned by page size: when the pages shrink mid-load
            // its rows can be many smaller pages, so it is planned again.
            const loaded = await Promise.all(
                ranges.map((range) => ensure_rows_loaded(range.start, range.end, 'abandon')),
            );
            if (loaded.every(Boolean)) return release;
        } catch (error) {
            console.error('Find could not load rows', error);
        }
        release();
        return repage_count() !== revision ? 'repaged' : false;
    }, [ensure_rows_loaded, get_page_size, pin_rows, repage_count, source_row_count, trim_rows, unpin_rows]);
    /**
     * Select a match and bring it into view. Not `select_active_display_cell`:
     * Glide already scrolls a cell that arrives through a controlled selection
     * change into view, and a second, imperative scroll issued in the same tick
     * measures against the visible region Glide has not yet updated, landing
     * the target's offset twice (a far match ends up at the bottom of the
     * sheet). So scroll here only when the selection does not change, which
     * Glide does not react to.
     */
    const select_find_match = useCallback((target: Item) => {
        const { cell, range } = expand_glide_selection(
            target,
            { x: target[0], y: target[1], width: 1, height: 1 },
            merges,
        );
        const previous = grid_selection_ref.current.current?.cell;
        write_grid_selection({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: { cell, range, rangeStack: [] },
        });
        if (previous?.[0] === cell[0] && previous[1] === cell[1]) {
            grid_ref.current?.scrollTo(cell[0], cell[1]);
        }
    }, [merges, write_grid_selection]);
    const find = useCallback((
        query: string,
        direction: FindDirection,
        inclusive: boolean,
    ): Promise<FindScanResult> => {
        const epoch = ++find_epoch_ref.current;
        const is_stale = () => find_epoch_ref.current !== epoch;
        const matches = find_matcher(query);
        // One scan at a time: wait for the previous scan's in-flight load (which
        // cannot be cancelled) to settle before loading anything. A search
        // superseded while it waits never starts.
        const previous = find_in_flight_ref.current;
        const run = (async (): Promise<FindScanResult> => {
            await previous.catch(() => undefined);
            if (is_stale()) return { kind: 'stopped' };
            if (matches === undefined) return { kind: 'none' };
            const active = grid_selection_ref.current.current?.cell;
            // A withheld row reads as empty: a pass that saw one says so
            // rather than report a plain no-match.
            let skipped = false;
            const result = await scan_for_match({
                start: active === undefined ? undefined : { column: active[0], row: active[1] },
                direction,
                inclusive,
                row_count: pending_projection_ref.current.rowCount,
                column_count: visible_source_columns.length,
                matches,
                plan_chunk: plan_find_chunk,
                load_chunk: load_find_chunk,
                paging_revision: repage_count,
                text_at: (position) => {
                    const text = find_text_at(position);
                    if (text === '' && !skipped && display_row_withheld(position.row)) skipped = true;
                    return text;
                },
                is_stale,
                is_unavailable: rows_unavailable,
                yield_to_ui: () => new Promise((resolve) => setTimeout(resolve, 0)),
            });
            // Said once, at the search's end; not for one cancelled or superseded.
            if (result.kind === 'stopped' && !is_stale()) report_rows_unavailable();
            if (result.kind === 'match') {
                if (is_stale()) return { kind: 'stopped' };
                select_find_match([result.position.column, result.position.row]);
            }
            return result.kind === 'none' && skipped ? { kind: 'none', skipped: true } : result;
        })();
        find_in_flight_ref.current = run;
        return run;
    }, [
        display_row_withheld,
        find_text_at,
        load_find_chunk,
        plan_find_chunk,
        repage_count,
        report_rows_unavailable,
        rows_unavailable,
        select_find_match,
        visible_source_columns.length,
    ]);
    const cancel_find = useCallback(() => {
        find_epoch_ref.current += 1;
    }, []);
    const reveal_pending_row = useCallback((pending_row_id: string): boolean => {
        const display_row = pending_projection.display_row_for_identity({
            kind: 'pending',
            pendingRowId: pending_row_id,
        });
        if (display_row === undefined || display_column_count === 0) return false;
        select_active_display_cell([0, display_row]);
        focus_grid();
        return true;
    }, [display_column_count, focus_grid, pending_projection, select_active_display_cell]);
    const remove_pending_rows = useCallback((
        pending_row_ids: readonly string[],
        /** Undo label for the removed count; the Delete item names its own. */
        label_for: (count: number) => string = (count) =>
            count === 1 ? 'Remove pending row' : 'Remove pending rows',
    ): boolean => {
        if (edit_admission_is_fenced() || save_in_flight_ref.current
            || (gestures_admitted !== undefined && !gestures_admitted())) return false;
        const ids = new Set(pending_row_ids);
        if (ids.size === 0) return false;
        if (refuse_waiting_paste_rows(ids)) return false;
        const before = pending_store.snapshot();
        const removed = pending_store.remove_rows(edit_session_id, ids);
        if (removed === undefined || removed.length === 0) return false;
        record_pending_row_gesture(
            label_for(removed.length),
            before,
            pending_store.snapshot(),
        );
        write_grid_selection({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
        });
        focus_grid();
        return true;
    }, [
        edit_admission_is_fenced,
        edit_session_id,
        focus_grid,
        gestures_admitted,
        pending_store,
        record_pending_row_gesture,
        save_in_flight_ref,
        write_grid_selection,
    ]);
    const reveal_tail_removal = useCallback((append_history_id: string): boolean => {
        const display_row = pending_projection.display_row_for_tail_removal_id(
            append_history_id,
        );
        if (display_row === undefined || display_column_count === 0) return false;
        select_active_display_cell([0, display_row]);
        focus_grid();
        return true;
    }, [display_column_count, focus_grid, pending_projection, select_active_display_cell]);
    const cancel_tail_removals = useCallback((append_history_ids: readonly string[]): boolean => {
        if (edit_admission_is_fenced() || save_in_flight_ref.current
            || (gestures_admitted !== undefined && !gestures_admitted())) return false;
        const ids = new Set(append_history_ids);
        if (ids.size === 0) return false;
        const before = pending_store.snapshot();
        const next = tail_removals_after_cancellation(before.tailRemovals, ids);
        if (next === undefined) return false;
        if (next.length === before.tailRemovals.length) return false;
        const changed = pending_store.replace_tail_removals(edit_session_id, next);
        if (!changed) return false;
        record_pending_row_gesture(
            next.length + 1 === before.tailRemovals.length
                ? 'Cancel row removal'
                : 'Cancel row removals',
            before,
            pending_store.snapshot(),
        );
        write_grid_selection({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
        });
        focus_grid();
        return true;
    }, [
        edit_admission_is_fenced,
        edit_session_id,
        focus_grid,
        gestures_admitted,
        pending_store,
        record_pending_row_gesture,
        save_in_flight_ref,
        write_grid_selection,
    ]);
    /**
     * After a Delete, move the caret to the nearest live row. Polls the
     * projection the grid renders until it shows the delete (a deleted source
     * row reports `removed`, a deleted Pending Row is gone), never a fixed
     * delay, then selects the first live row from where the first deleted
     * row was (see `nearest_live_row`).
     */
    const focus_after_row_delete = useCallback((
        deleted: readonly RowIdentity[],
        from_row: number,
        display_column: number,
    ): void => {
        const probe = deleted[0];
        if (probe === undefined) return;
        let attempts = 0;
        const poll = () => {
            const projection = pending_projection_ref.current;
            const display_row = projection.display_row_for_identity(probe);
            const landed = probe.kind === 'pending'
                ? display_row === undefined
                : display_row !== undefined && is_removed_source_row_ref.current(probe.sourceRow);
            if (!landed) {
                attempts += 1;
                if (attempts < 120) window.requestAnimationFrame(poll);
                return;
            }
            // Removed runs are skipped whole, so a large delete costs its runs.
            const target = projection.nearest_live_display_row(display_row ?? from_row);
            if (target !== undefined && display_column_count > 0) {
                select_active_display_cell([
                    Math.min(Math.max(0, display_column), display_column_count - 1),
                    target,
                ]);
            }
            focus_grid();
        };
        poll();
    }, [display_column_count, focus_grid, select_active_display_cell]);
    /**
     * Commit one planned row structure gesture as one history action: the
     * structural store's layout, the discard of the source cell edits it
     * names, and the recording, staged and committed together.
     */
    const commit_row_structure_plan = useCallback((plan: RowStructurePlan): boolean => {
        const staged: StagedMutation[] = [];
        if (plan.discardedCellKeys.length > 0) {
            const source_staging = store.stage_writes(
                edit_session_id,
                plan.discardedCellKeys.map((key) => ({ key, entry: undefined })),
            );
            if (source_staging === undefined) return false;
            staged.push(source_staging);
        }
        const refusal_before = envelope_refusal_sequence_ref.current;
        const pending_staging = pending_store.stage_replace(
            edit_session_id,
            plan.outcome.before,
            plan.outcome.next,
        );
        if (pending_staging === undefined) {
            if (envelope_refusal_sequence_ref.current !== refusal_before) {
                show_pending_size_warning();
            }
            return false;
        }
        staged.push(pending_staging);
        if (history_capture !== undefined) {
            staged.push(history_capture.history.stage_record({
                label: plan.label,
                changes: plan.changes,
            }));
        }
        return commit_staged_transaction(staged);
    }, [edit_session_id, history_capture, pending_store, show_pending_size_warning, store]);
    /** The gates on a structural gesture other than the grid being editable. */
    const structure_admission_open = useCallback((): boolean => (
        !edit_admission_is_fenced()
        && !save_in_flight_ref.current
        && (gestures_admitted === undefined || gestures_admitted())
    ), [edit_admission_is_fenced, gestures_admitted, save_in_flight_ref]);
    const structure_gesture_admitted = useCallback((): boolean => (
        editable_cells_ref.current && structure_admission_open()
    ), [structure_admission_open]);
    const delete_rows_gesture = useCallback((runs: readonly RowSelectionRun[]): boolean => {
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        if (refuse_waiting_paste_rows(runs.map((run) => (
            run.kind === 'pending' ? run.identity.pendingRowId : undefined
        )))) return false;
        const display_column = grid_selection_ref.current.current?.cell[0] ?? 0;
        const before = pending_store.snapshot();
        // Where the first deleted row was, for focus once a deleted Pending
        // Row has left the grid: the row after the deleted block lands there.
        const first = runs[0];
        const from_row = (first === undefined ? undefined : pending_projection_ref.current.display_row_for_identity(
            first.kind === 'source' ? { kind: 'source', sourceRow: first.start } : first.identity,
        )) ?? 0;
        // Pending Appended Rows alone leave the layout as it is: the existing
        // removal, under the Delete item's name.
        if (only_appended_runs(before, runs)) {
            const identities = runs.flatMap((run) => run.kind === 'pending' ? [run.identity] : []);
            if (!remove_pending_rows(
                identities.map((identity) => identity.pendingRowId),
                (count) => row_structure_label('Delete', count),
            )) return false;
            focus_after_row_delete(identities, from_row, display_column);
            return true;
        }
        const plan = plan_row_delete_runs(before, action_structure_context(), runs, store.snapshot());
        if (!plan.ok) {
            host_bridge.postMessage({ type: 'showWarning', message: plan.message });
            return false;
        }
        // Poll on a row this delete changed: one already removed would show
        // `removed` before the grid renders this delete.
        const newly_removed = plan.outcome.removedSourceRows[0];
        const affected: RowIdentity[] = newly_removed !== undefined
            ? [{ kind: 'source', sourceRow: newly_removed.start }]
            : runs.flatMap((run) => run.kind === 'pending' ? [run.identity] : []).slice(0, 1);
        if (!commit_row_structure_plan(plan)) return false;
        focus_after_row_delete(affected, from_row, display_column);
        return true;
    }, [
        refuse_waiting_paste_rows,
        action_structure_context,
        commit_row_structure_plan,
        focus_after_row_delete,
        pending_store,
        remove_pending_rows,
        store,
        structure_gesture_admitted,
    ]);
    const restore_rows_gesture = useCallback((source_rows: readonly SourceInterval[]): boolean => {
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        const plan = plan_row_restore_runs(pending_store.snapshot(), action_structure_context(), source_rows);
        if (!plan.ok) {
            host_bridge.postMessage({ type: 'showWarning', message: plan.message });
            return false;
        }
        if (!commit_row_structure_plan(plan)) return false;
        focus_grid();
        return true;
    }, [
        action_structure_context,
        commit_row_structure_plan,
        focus_grid,
        pending_store,
        structure_gesture_admitted,
    ]);
    const rows_are_projected = transform_state.sort.length > 0
        || transform_state.filters.length > 0
        || (transform_state.hiddenRows?.length ?? 0) > 0
        || transform_state.onlyChangedRows === true;
    const unloaded_display_row_for_source = useCallback((source_row: number) => {
        if (rows_are_projected || source_row < 0) return undefined;
        const header = sheet_meta.excelFirstRowHeader;
        if (header?.active === true) {
            const promoted = header.sourceRow ?? 0;
            if (source_row === promoted) return undefined;
            const display_row = source_row < promoted ? source_row : source_row - 1;
            return display_row < row_count ? display_row : undefined;
        }
        return source_row < row_count ? source_row : undefined;
    }, [row_count, rows_are_projected, sheet_meta.excelFirstRowHeader]);
    const can_reveal_source_cell = useCallback((
        source_row: number,
        source_column: number,
    ): boolean => {
        if (display_column_for_source(source_column) === undefined) return false;
        return pending_projection.display_row_for_identity({
            kind: 'source',
            sourceRow: source_row,
        }) !== undefined
            || unloaded_display_row_for_source(source_row) !== undefined;
    }, [
        display_column_for_source,
        pending_projection,
        unloaded_display_row_for_source,
    ]);
    /**
     * Select a cell on a source row, loading the row's page first if it is
     * not resident. `display_column` is the column, or a resolver read after
     * the load, for a column that can move while the page loads.
     */
    const reveal_source_row_cell = useCallback(async (
        source_row: number,
        display_column: number | (() => number | undefined),
        is_current?: () => boolean,
        restore_focus = true,
    ): Promise<boolean> => {
        if (is_current?.() === false) return false;
        let display_row = pending_projection.display_row_for_identity({
            kind: 'source',
            sourceRow: source_row,
        });
        if (display_row === undefined) {
            const loader_row = authoritative_display_row_for_source(source_row)
                ?? unloaded_display_row_for_source(source_row);
            if (loader_row === undefined) return false;
            const loaded = await ensure_rows_loaded(loader_row, loader_row);
            if (!loaded) {
                report_rows_unavailable();
                return false;
            }
            if (is_current?.() === false) return false;
            display_row = pending_projection.display_row_for_identity({
                kind: 'source',
                sourceRow: source_row,
            });
        }
        if (display_row === undefined) return false;
        if (is_current?.() === false) return false;
        const column = typeof display_column === 'function' ? display_column() : display_column;
        if (column === undefined) return false;
        // A row already loaded skips the load above, which says when the
        // file changed on disk: its row is outdated too, so stop as Go to does.
        if (report_rows_unavailable()) return false;
        select_active_display_cell([column, display_row]);
        if (restore_focus) focus_grid();
        return true;
    }, [
        authoritative_display_row_for_source,
        ensure_rows_loaded,
        focus_grid,
        pending_projection,
        report_rows_unavailable,
        select_active_display_cell,
        unloaded_display_row_for_source,
    ]);
    const reveal_source_cell = useCallback(async (
        source_row: number,
        source_column: number,
        is_current?: () => boolean,
        restore_focus = true,
    ): Promise<boolean> => {
        if (is_current?.() === false) return false;
        const display_column = display_column_for_source(source_column);
        if (display_column === undefined) return false;
        return reveal_source_row_cell(source_row, display_column, is_current, restore_focus);
    }, [display_column_for_source, reveal_source_row_cell]);
    const applied_saved_row_focus_ref = useRef<number | null>(null);
    const saved_row_focus_attempt_ref = useRef<string | null>(null);
    const saved_row_focus_retries_ref = useRef({ sequence: -1, count: 0 });
    const [saved_row_focus_retry_revision, set_saved_row_focus_retry_revision] = useState(0);
    useEffect(() => () => {
        saved_row_focus_attempt_ref.current = null;
    }, []);
    useLayoutEffect(() => {
        if (saved_row_focus === null || saved_row_focus.sheetIndex !== sheet_index) return;
        if (applied_saved_row_focus_ref.current === saved_row_focus.sequence) return;
        // SaveResult precedes the post-save source snapshot. Keep the request alive
        // until the source extent proves the newly materialized row exists.
        if (saved_row_focus.sourceRow >= sheet_meta.sourceRowCount) return;
        if (transform_pending) return;
        if (
            rows_are_projected
            && get_display_row_for_source(saved_row_focus.sourceRow) === undefined
            && (
                resolved_source_display_rows.generation !== generation
                || resolved_source_display_rows.mappingGeneration !== mapping_generation
                || !resolved_source_display_rows.rows.has(saved_row_focus.sourceRow)
            )
        ) return;
        const attempt = [
            saved_row_focus.sequence,
            generation,
            source_generation,
            mapping_generation,
            pending_payload_revision,
            saved_row_focus_retry_revision,
        ].join(':');
        if (saved_row_focus_attempt_ref.current === attempt) return;
        saved_row_focus_attempt_ref.current = attempt;
        if (!can_reveal_source_cell(
            saved_row_focus.sourceRow,
            saved_row_focus.sourceColumn,
        )) {
            applied_saved_row_focus_ref.current = saved_row_focus.sequence;
            if (saved_row_focus.restoreFocus) focus_grid();
            on_saved_row_focus_applied(
                saved_row_focus.sequence,
                false,
            );
            return;
        }
        void reveal_source_cell(
            saved_row_focus.sourceRow,
            saved_row_focus.sourceColumn,
            () => saved_row_focus_attempt_ref.current === attempt
                && applied_saved_row_focus_ref.current !== saved_row_focus.sequence,
            saved_row_focus.restoreFocus,
        ).then((visible) => {
            if (saved_row_focus_attempt_ref.current !== attempt) return;
            if (!visible) {
                // A source refresh can invalidate an in-flight page load. Keep
                // the focus request alive and retry from the latest loader.
                saved_row_focus_attempt_ref.current = null;
                const retries = saved_row_focus_retries_ref.current;
                const count = retries.sequence === saved_row_focus.sequence
                    ? retries.count
                    : 0;
                if (count < 3) {
                    saved_row_focus_retries_ref.current = {
                        sequence: saved_row_focus.sequence,
                        count: count + 1,
                    };
                    set_saved_row_focus_retry_revision((revision) => revision + 1);
                    return;
                }
                applied_saved_row_focus_ref.current = saved_row_focus.sequence;
                if (saved_row_focus.restoreFocus) focus_grid();
                on_saved_row_focus_applied(
                    saved_row_focus.sequence,
                    null,
                );
                return;
            }
            saved_row_focus_retries_ref.current = {
                sequence: saved_row_focus.sequence,
                count: 0,
            };
            applied_saved_row_focus_ref.current = saved_row_focus.sequence;
            on_saved_row_focus_applied(
                saved_row_focus.sequence,
                true,
            );
        });
    }, [
        on_saved_row_focus_applied,
        can_reveal_source_cell,
        focus_grid,
        generation,
        get_display_row_for_source,
        mapping_generation,
        pending_payload_revision,
        reveal_source_cell,
        resolved_source_display_rows,
        rows_are_projected,
        saved_row_focus,
        saved_row_focus_retry_revision,
        sheet_index,
        sheet_meta.sourceRowCount,
        source_generation,
        transform_pending,
    ]);
    const applied_cell_focus_ref = useRef<number | null>(null);
    /** The request and the view it is being placed in; `null` while it waits. */
    const cell_focus_attempt_ref = useRef<string | null>(null);
    const cell_focus_mounted_ref = useRef(true);
    useEffect(() => {
        cell_focus_mounted_ref.current = true;
        return () => { cell_focus_mounted_ref.current = false; };
    }, []);
    useLayoutEffect(() => {
        if (cell_focus === null || cell_focus.sheetIndex !== sheet_index) return;
        if (applied_cell_focus_ref.current === cell_focus.sequence) return;
        const sequence = cell_focus.sequence;
        const { row, column } = cell_focus;
        // A request often arrives with this grid: Go to cell on another sheet
        // switches to it. It waits until the grid can place the cell, so it
        // says the cell isn't there only when it isn't. While a sort, filter,
        // or hidden-row change is applied, rows are about to change places;
        // under one, only the host knows where an unloaded row went
        // (`source_display_query_rows` asks it).
        const waiting = transform_pending || (
            row.kind === 'source'
            && rows_are_projected
            && get_display_row_for_source(row.sourceRow) === undefined
            && (
                resolved_source_display_rows.generation !== generation
                || resolved_source_display_rows.mappingGeneration !== mapping_generation
                || !resolved_source_display_rows.rows.has(row.sourceRow)
            )
        );
        if (waiting) {
            cell_focus_attempt_ref.current = null;
            return;
        }
        // A new view (a refresh, a sort landing) empties the loader under a
        // page load in flight; the attempt in the new view replaces it.
        const attempt = [sequence, generation, mapping_generation, source_generation].join(':');
        if (cell_focus_attempt_ref.current === attempt) return;
        cell_focus_attempt_ref.current = attempt;
        const settle = (visible: boolean) => {
            applied_cell_focus_ref.current = sequence;
            on_cell_focus_applied(sequence, visible);
        };
        const display_column = projected_columns.findIndex((projected) =>
            column_identities_equal(projected.identity, column));
        // A source row may be on a page not loaded yet: the source path loads
        // it, for a source or a Pending Column cell. A newer request or view,
        // or the shell unmounting, retires this attempt, so a late load cannot
        // move the caret off the newer cell.
        if (row.kind === 'source' && (column.kind === 'source' || display_column >= 0)) {
            const is_current = () => cell_focus_mounted_ref.current
                && cell_focus_attempt_ref.current === attempt;
            // A Pending Column is found again by identity after the load: it
            // may have moved, or gone, while the page loaded.
            const pending_column_now = () => {
                const index = projected_columns_ref.current.findIndex((projected) =>
                    column_identities_equal(projected.identity, column));
                return index < 0 ? undefined : index;
            };
            const revealed = column.kind === 'source'
                ? reveal_source_cell(row.sourceRow, column.sourceColumn, is_current)
                : reveal_source_row_cell(row.sourceRow, pending_column_now, is_current);
            void revealed.then((visible) => {
                if (is_current()) settle(visible);
            });
            return;
        }
        const display_row = pending_projection.display_row_for_identity(row);
        if (display_row === undefined || display_column < 0) {
            focus_grid();
            settle(false);
            return;
        }
        select_active_display_cell([display_column, display_row]);
        focus_grid();
        settle(true);
    }, [
        cell_focus,
        focus_grid,
        generation,
        get_display_row_for_source,
        mapping_generation,
        on_cell_focus_applied,
        pending_projection,
        projected_columns,
        resolved_source_display_rows,
        reveal_source_cell,
        reveal_source_row_cell,
        rows_are_projected,
        select_active_display_cell,
        sheet_index,
        source_generation,
        transform_pending,
    ]);
    const applied_pending_row_focus_ref = useRef<number | null>(null);
    useLayoutEffect(() => {
        if (pending_row_focus === null || pending_row_focus.sheetIndex !== sheet_index) return;
        if (applied_pending_row_focus_ref.current === pending_row_focus.sequence) return;
        const display_row = pending_projection.display_row_for_identity({
            kind: 'pending',
            pendingRowId: pending_row_focus.pendingRowId,
        });
        const display_column = display_column_for_source(pending_row_focus.sourceColumn);
        applied_pending_row_focus_ref.current = pending_row_focus.sequence;
        if (display_row === undefined || display_column === undefined) {
            if (pending_row_focus.restoreFocus) focus_grid();
            on_pending_row_focus_applied(pending_row_focus.sequence, false);
            return;
        }
        select_active_display_cell([display_column, display_row]);
        if (pending_row_focus.restoreFocus) focus_grid();
        on_pending_row_focus_applied(pending_row_focus.sequence, true);
    }, [
        display_column_for_source,
        focus_grid,
        on_pending_row_focus_applied,
        pending_projection,
        pending_row_focus,
        select_active_display_cell,
        sheet_index,
    ]);
    // The flash lives in a ref, not state: `get_cell_content` reads it during
    // paint, and a re-render is neither needed nor wanted — the visible cells are
    // damaged explicitly, twice, on entry and at the deadline.
    const history_flash_ref = useRef<HistoryFlash | null>(null);
    const history_flash_timer_ref = useRef<number | null>(null);
    const applied_history_sequence_ref = useRef<number | null>(null);

    /**
     * Repaint the cells a flash covers, whatever `history_flash_ref` now holds.
     *
     * Both callers pass the same flash and want the same cells; what differs is
     * only when they run relative to installing or clearing it. Bounded by the
     * viewport, which is what keeps a select-all-sized replay from enumerating a
     * million cells — `history_flash_damage` intersects with the visible rect.
     */
    const repaint_history_flash = useCallback((flash: HistoryFlash) => {
        const cells = history_flash_damage(flash, visible_ref.current)
            .map(({ cell }) => ({ cell: cell as Item }));
        if (cells.length > 0) grid_ref.current?.updateCells(cells);
    }, []);

    const clear_history_flash = useCallback(() => {
        if (history_flash_timer_ref.current !== null) {
            window.clearTimeout(history_flash_timer_ref.current);
            history_flash_timer_ref.current = null;
        }
        const flash = history_flash_ref.current;
        history_flash_ref.current = null;
        if (flash === null) return;
        // Repainted AFTER clearing, so it reads the cleared state and the cells
        // come back with whatever persistent tint they actually have — conflict,
        // dirty, or a cell highlight.
        repaint_history_flash(flash);
    }, [repaint_history_flash]);

    useEffect(() => clear_history_flash, [clear_history_flash]);

    /**
     * Move the cursor to what an undo or redo changed, and flash it.
     *
     * A layout effect so the selection is written before the browser paints: a
     * cross-sheet replay arrives with this grid freshly mounted, and a visible
     * frame at the old cursor before it jumps reads as a glitch.
     */
    useLayoutEffect(() => {
        if (history_focus === null) return;
        if (applied_history_sequence_ref.current === history_focus.sequence) return;
        // Before resolving, not after: a request for another sheet is not this
        // grid's to answer OR to refuse — App is mid-switch and the grid that can
        // honour it has yet to mount — so there is nothing to resolve.
        if (history_focus.sheetIndex !== sheet_index) return;
        const outcome = resolve_history_focus(history_focus, {
            rowCount: row_count,
            mappingGeneration: mapping_generation,
            columnProjection: column_projection,
        });
        applied_history_sequence_ref.current = history_focus.sequence;
        if (outcome.kind !== 'applied') {
            on_history_focus_applied(history_focus.sequence, outcome);
            return;
        }
        // Merge snapping, for the reason `select_active_display_cell` documents:
        // controlled writes bypass the grid's own canonicalization, so a region
        // overlapping a merge would render as a partial block.
        const { cell, range } = expand_glide_selection(outcome.cell, outcome.range, merges);
        write_grid_selection({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: { cell, range, rangeStack: [] },
        });
        // A replay should lead the eye to the start of an oversized cell. Glide's
        // default nearest-edge reveal can otherwise show its right edge and leave
        // the value offscreen; fitting cells retain ordinary nearest-edge behavior.
        grid_ref.current?.scrollTo(cell[0], cell[1], 'both', 0, 0, {
            hAlign: 'start-if-oversized',
        });
        focus_grid();

        clear_history_flash();
        const flash = begin_history_flash(range, Date.now());
        history_flash_ref.current = flash;
        repaint_history_flash(flash);
        // No same-flash guard in the callback: a newer replay reaches
        // `clear_history_flash` above before installing its own flash, and that
        // cancels this timer — so if this ever runs, the flash it was armed for is
        // still the installed one.
        history_flash_timer_ref.current = window.setTimeout(
            clear_history_flash,
            HISTORY_FLASH_DURATION_MS,
        );
        on_history_focus_applied(history_focus.sequence, outcome);
    }, [
        clear_history_flash,
        column_projection,
        display_column_count,
        focus_grid,
        history_focus,
        mapping_generation,
        merges,
        on_history_focus_applied,
        row_count,
        sheet_index,
        write_grid_selection,
    ]);

    const select_active_display_cell_ref = useRef(select_active_display_cell);
    const focus_grid_ref = useRef(focus_grid);
    const row_count_ref = useRef(row_count);
    const display_column_count_ref = useRef(display_column_count);
    const merge_index_ref = useRef(merge_index);
    useLayoutEffect(() => {
        select_active_display_cell_ref.current = select_active_display_cell;
        focus_grid_ref.current = focus_grid;
        row_count_ref.current = row_count;
        display_column_count_ref.current = display_column_count;
        merge_index_ref.current = merge_index;
    }, [
        select_active_display_cell,
        focus_grid,
        row_count,
        display_column_count,
        merge_index,
    ]);
    const previous_projection_ref = useRef(column_projection);
    useLayoutEffect(() => {
        if (column_projections_equal(previous_projection_ref.current, column_projection)) {
            previous_projection_ref.current = column_projection;
            return;
        }
        previous_projection_ref.current = column_projection;
        // A controlled selection reset and a new provideEditor callback do not
        // reliably close an overlay Glide already mounted. App folds its live
        // value before changing a projection; explicitly terminate the old
        // display-coordinate lifetime before display columns acquire new
        // meanings.
        grid_ref.current?.dismissOverlay();
        const focused_source = focused_source_column_ref.current;
        focused_source_column_ref.current = focused_source !== undefined
            && visible_source_columns.includes(focused_source)
            ? focused_source
            : visible_source_columns[0];
        write_grid_selection({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
        });
        set_context_menu(null);
        row_resize_ref.current?.set_target(null);
        const grid = grid_ref.current;
        const visible = visible_ref.current;
        if (grid && visible.width > 0 && visible.height > 0) {
            const cells: { cell: Item }[] = [];
            const end_column = Math.min(
                visible.x + visible.width,
                display_column_count,
            );
            for (let row = visible.y; row < visible.y + visible.height; row++) {
                for (let col = visible.x; col < end_column; col++) {
                    cells.push({ cell: [col, row] });
                }
            }
            if (cells.length > 0) grid.updateCells(cells);
        }
    }, [column_projection, display_column_count, visible_source_columns, write_grid_selection]);

    const cancel_pending_preview_restore = useCallback(() => {
        preview_restore_token_ref.current += 1;
        if (preview_restore_timer_ref.current !== null) {
            window.clearTimeout(preview_restore_timer_ref.current);
            preview_restore_timer_ref.current = null;
        }
    }, []);

    const restore_pending_preview_row = useCallback((): boolean => {
        const pending = pending_preview_scroll;
        const grid = grid_ref.current;
        if (
            !preview_mode
            || !pending
            || applied_preview_sequence_ref.current === pending.sequence
            || Date.now() < preview_restore_not_before_ref.current
            || !grid
            || display_column_count <= 0
            || row_count <= 0
        ) {
            return false;
        }
        const column = Math.min(
            Math.max(0, visible_ref.current.x),
            display_column_count - 1,
        );
        const row = Math.min(Math.max(0, pending.row), row_count - 1);
        const bounds = grid.getBounds(column, row);
        if (!bounds || bounds.width <= 0 || bounds.height <= 0) return false;
        cancel_pending_preview_restore();
        applied_preview_sequence_ref.current = pending.sequence;
        // Consume Glide's matching visible-region callback locally. Programmatic
        // editor/meta restores must not echo the restored row back to the host.
        last_preview_row.current = row;
        scroll_preview_to_row(grid, row);
        on_preview_visible_row_change(row);
        on_preview_scroll_applied(pending.sequence);
        return true;
    }, [
        cancel_pending_preview_restore,
        display_column_count,
        on_preview_scroll_applied,
        on_preview_visible_row_change,
        pending_preview_scroll,
        preview_mode,
        row_count,
    ]);

    const can_request_append_rows = editable_cells
        && on_append_rows !== undefined
        && edit_session_id !== undefined
        && sheet_meta.columnCount > 0
        && has_visible_columns;
    const may_append_rows = can_request_append_rows
        && stored_pending_rows(pending_rows).length < MAX_PENDING_APPENDED_ROWS
        && sheet_meta.sourceRowCount
            - pending_rows.tailRemovals.length
            + stored_pending_rows(pending_rows).length < append_row_ceiling;
    const append_capacity = useCallback((count: number) => {
        const current = pending_store.snapshot();
        return Number.isSafeInteger(count)
            && count > 0
            && stored_pending_rows(current).length + count <= MAX_PENDING_APPENDED_ROWS
            && sheet_meta.sourceRowCount
                - current.tailRemovals.length
                + stored_pending_rows(current).length
                + count <= append_row_ceiling;
    }, [append_row_ceiling, pending_store, sheet_meta.sourceRowCount]);
    /**
     * How many more rows this gesture may stage right now — the smaller of the
     * two capacities the dock clamps its count control against. Read from
     * rendered pending state rather than the store snapshot, because it drives
     * what the user sees; `append_capacity` re-checks the live snapshot at
     * admission time.
     */
    const remaining_append_capacity = Math.max(0, Math.min(
        MAX_PENDING_APPENDED_ROWS - stored_pending_rows(pending_rows).length,
        append_row_ceiling
            - sheet_meta.sourceRowCount
            + pending_rows.tailRemovals.length
            - stored_pending_rows(pending_rows).length,
    ));
    /**
     * Whether the append dock is offered at all. Deliberately not
     * `may_append_rows`: that folds in `append_in_flight`, which is the fence
     * for the request the dock itself issued. Unmounting the dock under its own
     * request would replace the busy state with a disappearing control, so the
     * dock stays mounted across the round trip and renders `busy` instead.
     */
    const may_offer_append_dock = append_admission_active
        && on_append_rows !== undefined
        && edit_session_id !== undefined
        && sheet_meta.columnCount > 0
        && has_visible_columns
        && remaining_append_capacity > 0;
    const get_row_accessibility_label = useCallback((row: number) => {
        const projected = pending_projection.row_at(row);
        if (projected?.kind === 'pending' && is_inserted_row(projected.row)) {
            return `Row ${projected.intendedPhysicalRow + 1}, inserted`;
        }
        if (projected?.kind === 'pending') {
            const label = `Pending appended row ${projected.intendedPhysicalRow + 1}`;
            return row === pending_projection.pendingBandStart
                ? `Pending rows divider. ${label}`
                : label;
        }
        if (projected?.kind === 'replacement') {
            const label = `Pending replacement row ${projected.intendedPhysicalRow + 1}`;
            return row === pending_projection.pendingBandStart
                ? `Pending rows divider. ${label}`
                : label;
        }
        if (projected?.kind === 'removal') {
            return `Pending tail removal row ${projected.intendedPhysicalRow + 1}`;
        }
        if (
            projected?.kind === 'source'
            && projected.identity !== undefined
            && is_removed_source_row(projected.identity.sourceRow)
        ) {
            return `Row removed, was row ${projected.identity.sourceRow + 1}`;
        }
        // Labels follow the moved tint, which marks the fewest rows that
        // explain the new order, so they can name a row the user did not drag.
        if (
            projected?.kind === 'source'
            && projected.identity !== undefined
            && pending_projection.row_state(row) === 'moved'
        ) {
            const prospective = pending_projection.prospective_row(row);
            return prospective === undefined
                ? undefined
                : `Row ${prospective + 1}, moved from row ${projected.identity.sourceRow + 1}`;
        }
        return undefined;
    }, [is_removed_source_row, pending_projection]);
    /**
     * A banded column's state in its header's accessibility label: "Column C,
     * inserted", "Column removed, was Price", "Column D, moved from column B".
     * Labels follow the moved tint, so they can name a column the user did
     * not drag.
     */
    const get_column_accessibility_label = useCallback((display_column: number): string | undefined => {
        const column = projected_columns[display_column];
        if (column === undefined || column.state === 'source') return undefined;
        const prospective = column_layout_index.body_index_of(column.identity);
        if (column.state === 'inserted') {
            return prospective === undefined ? undefined : `Column ${column_letter(prospective - 1)}, inserted`;
        }
        if (column.identity.kind !== 'source') return undefined;
        const source_column = column.identity.sourceColumn;
        if (column.state === 'removed') {
            return `Column removed, was ${effective_column_names?.[source_column] || column_letter(source_column)}`;
        }
        return prospective === undefined
            ? undefined
            : `Column ${column_letter(prospective - 1)}, moved from column ${column_letter(source_column)}`;
    }, [column_layout_index, effective_column_names, projected_columns]);
    const draw_pending_divider = useCallback<
        NonNullable<React.ComponentProps<typeof DataEditor>['drawCell']>
    >((args, draw_content) => {
        draw_content();
        if (
            appended_rows(pending_rows).length === 0
            || args.row !== pending_projection.pendingBandStart
        ) return;
        args.ctx.save();
        args.ctx.fillStyle = args.theme.accentColor;
        // Keep the visual divider on the row boundary. A previous in-cell badge
        // covered the first pending cell's text and click target.
        args.ctx.fillRect(args.rect.x, args.rect.y, args.rect.width, 2);
        args.ctx.restore();
    }, [pending_projection.pendingBandStart, appended_rows(pending_rows).length]);
    const append_admission_tail_ref = useRef<Promise<void>>(Promise.resolve());
    const admit_pending_rows = useCallback((
        count: number,
        record_history = true,
        still_current: () => boolean = () => true,
        /**
         * Values the rows carry from birth, one entry per row, keyed by source
         * column. Seeding them into the append keeps the gesture to a single
         * store mutation, so the host sees one structural payload rather than a
         * blank row followed by a filled one.
         */
        seed_cells?: readonly Readonly<Record<number, PendingRowCell>>[]
            | ((row_ids: readonly string[]) => readonly Readonly<Record<number, PendingRowCell>>[]),
        /** Pending Column cells the rows carry from birth, by row: Pending Column ID to cell. */
        seed_column_cells?: (row_ids: readonly string[]) => readonly Readonly<Record<string, PendingRowCell>>[],
        /**
         * The ticket of the gesture these rows are for, where it was made
         * earlier than this call: a paste's, taken when its event arrived.
         */
        gesture?: { readonly ticket: number | undefined },
    ) => {
        // The host request is not made in this call: it waits its turn behind
        // the admissions before it, and by then nothing says this one was
        // asked for before a press of Undo or Redo that came in between. So
        // the ticket is taken now and kept with the queued request.
        const ticket = gesture === undefined ? take_gesture_ticket() : gesture.ticket;
        // Counted from here until `execute` has returned, so a press held
        // behind it is not attempted between two queued admissions.
        row_admissions_pending_ref.current += 1;
        // Capture the activation before joining the serialization tail. The
        // first request's busy affordance may render while a second gesture is
        // queued; that affordance must not retroactively cancel the gesture.
        const activation_admitted = may_append_rows
            && on_append_rows !== undefined
            && append_admission_active_ref.current
            && edit_session_id_ref.current === edit_session_id
            && pending_store.identity()?.session_id === edit_session_id
            && append_capacity(count);
        const run = async () => {
            if (
                !activation_admitted
                || on_append_rows === undefined
                || !append_admission_active_ref.current
                || edit_session_id_ref.current !== edit_session_id
                || pending_store.identity()?.session_id !== edit_session_id
                || !append_capacity(count)
                || !still_current()
            ) {
                if (can_request_append_rows) {
                    const current = pending_store.snapshot();
                    host_bridge.postMessage({
                        type: 'showWarning',
                        message: stored_pending_rows(current).length + count
                            > MAX_PENDING_APPENDED_ROWS
                            ? `A worksheet may keep at most ${MAX_PENDING_APPENDED_ROWS.toLocaleString('en-US')} pending rows.`
                            : 'Appending another row would exceed the worksheet row limit.',
                    });
                }
                gesture_unrecorded(ticket);
                return undefined;
            }
            const admitted = await run_with_ticket(ticket, () => on_append_rows(count));
            if (admitted === undefined) return undefined;
            return run_with_ticket(ticket, () => install(admitted));
        };
        const install = (admitted: AppendRowsAdmission) => {
            if (admitted.rowIds.length !== count) {
                admitted.settle(false);
                return undefined;
            }
            if (
                edit_admission_is_fenced()
                || save_in_flight_ref.current
                || !append_admission_active_ref.current
                || edit_session_id_ref.current !== edit_session_id
                || pending_store.identity()?.session_id !== edit_session_id
                || !append_capacity(count)
                || !still_current()
            ) {
                admitted.settle(false);
                return undefined;
            }
            const before = pending_store.snapshot();
            const refusal_before = envelope_refusal_sequence_ref.current;
            // The rows are this install's until it hands them on: what throws
            // before then (a store subscriber told of them, App settling them)
            // takes them back out, and an admission not yet settled is
            // released, so neither a blank row nor the host's reservation is
            // left behind.
            let settled = false;
            try {
                const added = pending_store.append_rows(
                    edit_session_id,
                    admitted.rowIds,
                    admitted.formatTemplate,
                    // Past every Pending Row's order: rows "Keep new rows at the
                    // end" converted may sit above the edit-value clock.
                    insert_created_order(before, issue_value_edit_order()),
                    admitted.appendBasis,
                    typeof seed_cells === 'function' ? seed_cells(admitted.rowIds) : seed_cells,
                    seed_column_cells?.(admitted.rowIds),
                );
                if (!added) {
                    settled = true;
                    admitted.settle(false);
                    if (envelope_refusal_sequence_ref.current !== refusal_before) {
                        show_pending_size_warning();
                    } else {
                        host_bridge.postMessage({
                            type: 'showWarning',
                            message: 'The row could not be added because the pending worksheet changed.',
                        });
                    }
                    return undefined;
                }
                settled = true;
                admitted.settle(true);
                if (record_history) {
                    record_pending_row_gesture(
                        count === 1 ? 'Append row' : `Append ${count} rows`,
                        before,
                        pending_store.snapshot(),
                    );
                }
            } catch (error) {
                const ids = new Set(admitted.rowIds);
                try {
                    if ([...ids].some((id) => pending_store.row_index(id) !== undefined)) {
                        pending_store.remove_rows(edit_session_id, ids);
                    }
                } catch {
                    // Told of the removal, a subscriber threw again: the rows
                    // are out all the same, and the first error is the one.
                } finally {
                    // Released whatever taking the rows out did.
                    if (!settled) admitted.settle(false);
                }
                throw error;
            }
            return { rowIds: admitted.rowIds, before };
        };
        const execute = async () => {
            try {
                return await run();
            } finally {
                row_admissions_pending_ref.current -= 1;
                // What a press held behind this admission is woken by.
                notify_session_idle();
            }
        };
        const result = append_admission_tail_ref.current.then(execute, execute);
        append_admission_tail_ref.current = result.then(() => undefined, () => undefined);
        return result;
    }, [
        edit_session_id,
        edit_admission_is_fenced,
        append_capacity,
        can_request_append_rows,
        issue_value_edit_order,
        may_append_rows,
        on_append_rows,
        stored_pending_rows(pending_rows).length,
        pending_store,
        record_pending_row_gesture,
        show_pending_size_warning,
        notify_session_idle,
        run_with_ticket,
        take_gesture_ticket,
    ]);
    const pending_display_row = useCallback((pending_row_id: string): Promise<
        number | undefined
    > => new Promise((resolve) => {
        let attempts = 0;
        const poll = () => {
            const display_row = pending_projection_ref.current.display_row_for_identity({
                kind: 'pending',
                pendingRowId: pending_row_id,
            });
            if (display_row !== undefined) {
                resolve(display_row);
                return;
            }
            attempts += 1;
            if (attempts >= 120) {
                resolve(undefined);
                return;
            }
            window.requestAnimationFrame(poll);
        };
        poll();
    }), []);
    /** The live region that announces structure gestures, such as a canceled insert. */
    const [structure_announcement, set_structure_announcement] = useState<{
        readonly sequence: number;
        readonly message: string;
    } | null>(null);
    const announce_structure = useCallback((message: string) => {
        set_structure_announcement((previous) => ({
            sequence: (previous?.sequence ?? 0) + 1,
            message,
        }));
    }, []);
    const structure_context_ref = useRef(structure_context);
    structure_context_ref.current = structure_context;
    // Read at plan time, after the host's admission round trip: the Formula
    // Anchor references then are the ones the insert must keep tombstones for.
    const action_structure_context_ref = useRef(action_structure_context);
    action_structure_context_ref.current = action_structure_context;
    /**
     * After an Insert (or the append "Insert below" makes on the band's last
     * row), put the caret on the first new row, in the column that was
     * focused. Polls the grid's reported rows until the new row is there,
     * never a fixed delay.
     */
    const focus_new_row = useCallback(async (
        pending_row_id: string,
        display_column: number,
    ): Promise<void> => {
        const display_row = await pending_display_row(pending_row_id);
        if (display_row === undefined || display_column_count <= 0) return;
        select_active_display_cell([
            Math.min(Math.max(0, display_column), display_column_count - 1),
            display_row,
        ]);
        focus_grid();
    }, [display_column_count, focus_grid, pending_display_row, select_active_display_cell]);
    /**
     * Insert `count` blank rows beside the live row `anchor`: ask the host to
     * admit them (it mints the IDs), then, if the anchor is still live and
     * nothing fenced editing meanwhile, install them as one history action
     * and settle the admission as installed. Anything else settles it as
     * released; a removed anchor also announces the cancellation.
     */
    const insert_rows_gesture = useCallback(async (
        anchor: RowIdentity,
        side: 'before' | 'after',
        count: number,
    ): Promise<boolean> => {
        if (on_insert_rows === undefined) return false;
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        if (refuse_waiting_paste_rows([anchor.kind === 'pending' ? anchor.pendingRowId : undefined])) return false;
        // The menu was built before this click: re-check that no sort,
        // filter, or hide was installed or started since.
        if (structure_context_ref.current.bodyViewTransformed) {
            host_bridge.postMessage({ type: 'showWarning', message: STRUCTURE_TRANSFORMED_MESSAGE });
            return false;
        }
        const session_id = edit_session_id;
        const display_column = grid_selection_ref.current.current?.cell[0] ?? 0;
        // The insert was asked for now. Its install, after the host has
        // admitted it, shows this at the gate: a press of Undo or Redo made
        // meanwhile waits for the insert and must not refuse it.
        const ticket = take_gesture_ticket();
        const admitted = await on_insert_rows({ anchor, side, count });
        if (admitted === undefined) return false;
        return run_with_ticket(ticket, (): boolean => {
            const current = () => edit_session_id_ref.current === session_id
                && pending_store.identity()?.session_id === session_id;
            if (
                admitted.rowIds.length !== count
                || !current()
                || edit_admission_is_fenced()
                || save_in_flight_ref.current
                || (gestures_admitted !== undefined && !gestures_admitted())
            ) {
                admitted.settle(false);
                return false;
            }
            const before = pending_store.snapshot();
            // With the Formula Anchor references, so the insert keeps the
            // discarded tombstones a stored anchor names, as delete and restore do.
            const context = action_structure_context_ref.current();
            if (!insert_anchor_is_live(before, context, anchor)) {
                admitted.settle(false);
                announce_structure(INSERT_CANCELED_MESSAGE);
                return false;
            }
            const refusal_before = envelope_refusal_sequence_ref.current;
            const plan = plan_row_insert(
                before,
                { ...context, structuralBasis: admitted.structuralBasis },
                anchor,
                side,
                admitted.rowIds,
                admitted.formatTemplate,
                insert_created_order(before, issue_value_edit_order()),
                admitted.appendBasis,
            );
            if (!plan.ok) {
                admitted.settle(false);
                host_bridge.postMessage({ type: 'showWarning', message: plan.message });
                return false;
            }
            if (!commit_row_structure_plan(plan)) {
                admitted.settle(false);
                if (envelope_refusal_sequence_ref.current === refusal_before) {
                    host_bridge.postMessage({
                        type: 'showWarning',
                        message: 'The rows could not be inserted because the pending worksheet changed.',
                    });
                }
                return false;
            }
            // Committed with its Undo entry, as one step: kept if App's
            // settling throws (removing it would strand the entry), and the
            // error reported apart, as a paste that landed before a throw is.
            try {
                admitted.settle(true);
            } catch (error) {
                queueMicrotask(() => { throw error; });
            }
            void focus_new_row(admitted.rowIds[0]!, display_column);
            return true;
        });
    }, [
        announce_structure,
        commit_row_structure_plan,
        edit_admission_is_fenced,
        edit_session_id,
        focus_new_row,
        gestures_admitted,
        issue_value_edit_order,
        on_insert_rows,
        pending_store,
        run_with_ticket,
        save_in_flight_ref,
        structure_gesture_admitted,
        take_gesture_ticket,
    ]);
    /** "Insert below" on the band's last row: append instead, then focus the first new row. */
    const append_rows_gesture = useCallback(async (count: number): Promise<boolean> => {
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        const display_column = grid_selection_ref.current.current?.cell[0] ?? 0;
        const appended = await admit_pending_rows(count);
        if (appended === undefined) return false;
        void focus_new_row(appended.rowIds[0]!, display_column);
        return true;
    }, [admit_pending_rows, focus_new_row, structure_gesture_admitted]);
    /**
     * After a Move, select the moved block where it now is, scroll its
     * leading row into view, and focus the grid. Polls the projection the grid
     * renders until it is a newer one that shows every moved row, never a
     * fixed delay.
     */
    const focus_after_row_move = useCallback((
        moved: readonly RowIdentity[],
        direction: 'up' | 'down',
        before_projection: PendingRowProjection,
    ): void => {
        let attempts = 0;
        const poll = () => {
            const projection = pending_projection_ref.current;
            const block = projection === before_projection
                ? undefined
                : moved_block_display_rows(projection, moved);
            if (block === undefined) {
                attempts += 1;
                if (attempts < 120) window.requestAnimationFrame(poll);
                return;
            }
            write_grid_selection({
                columns: CompactSelection.empty(),
                rows: CompactSelection.fromSingleSelection([block.start, block.end + 1]),
            });
            grid_ref.current?.scrollTo(0, direction === 'up' ? block.start : block.end, 'vertical');
            focus_grid();
        };
        poll();
    }, [focus_grid, write_grid_selection]);
    /**
     * Move the live rows of `identities` (each with its glued tombstones) to
     * just before `before`: one history action, announced through the live
     * region, with the selection following the moved rows. A move that
     * changes nothing does nothing.
     */
    const move_rows_gesture = useCallback((
        identities: readonly RowIdentity[],
        before: RowIdentity | 'end',
    ): boolean => {
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        if (refuse_waiting_paste_rows([...identities, ...(before === 'end' ? [] : [before])].map((identity) => (
            identity.kind === 'pending' ? identity.pendingRowId : undefined
        )))) return false;
        // The menu or drag was set up before this gesture: re-check that no
        // sort, filter, or hide was installed or started since.
        if (structure_context_ref.current.bodyViewTransformed) {
            host_bridge.postMessage({ type: 'showWarning', message: STRUCTURE_TRANSFORMED_MESSAGE });
            return false;
        }
        const plan = plan_row_move(
            pending_store.snapshot(),
            action_structure_context_ref.current(),
            identities,
            before,
        );
        if (!plan.ok) {
            if (plan.unchanged !== true) host_bridge.postMessage({ type: 'showWarning', message: plan.message });
            return false;
        }
        const before_projection = pending_projection_ref.current;
        if (!commit_row_structure_plan(plan)) return false;
        announce_structure(row_move_announcement(plan.movedRows, plan.direction));
        focus_after_row_move(plan.movedIdentities, plan.direction, before_projection);
        return true;
    }, [
        announce_structure,
        commit_row_structure_plan,
        focus_after_row_move,
        pending_store,
        structure_gesture_admitted,
    ]);
    /** Row moves are offered (by menu, shortcut, and drag) only where Insert and Delete are. */
    const row_moves_offered = structure_items_offered && structural_support !== undefined;
    /** A drag's block, resolved once per block rather than once per drop target. */
    const row_drag_selection_ref = useRef<{
        readonly start: number;
        readonly end: number;
        readonly projection: PendingRowProjection;
        readonly selection: RowStructureSelection;
    } | null>(null);
    const row_drag_selection = useCallback((rows: { start: number; end: number }): RowStructureSelection => {
        const projection = pending_projection_ref.current;
        const cached = row_drag_selection_ref.current;
        if (cached !== null && cached.start === rows.start && cached.end === rows.end
            && cached.projection === projection) return cached.selection;
        const selection = resolve_row_structure_selection(
            projection,
            [{ start: rows.start, end: rows.end }],
            row_structure_selection_options_ref.current,
        );
        row_drag_selection_ref.current = { ...rows, projection, selection };
        return selection;
    }, []);
    const can_drag_rows = useCallback((rows: { start: number; end: number }): boolean => {
        if (structural_support === undefined) return false;
        if (!editable_cells_ref.current && edit_armed_ref.current) {
            // The press that may become a drag acquires the session; the drop
            // target and the drop itself are judged against it once it is held.
            acquire_session_for_drag();
            return true;
        }
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        return row_move_block_refusal({
            support: structural_support.rows,
            ready: true,
            selection: row_drag_selection(rows),
            changes: pending_store.snapshot(),
            context: structure_context_ref.current,
        }) === undefined;
    }, [
        ensure_edit_session,
        notify_session_idle,
        pending_store,
        row_drag_selection,
        structural_support,
        structure_gesture_admitted,
    ]);
    /**
     * Where a drag dropping before display row `before` lands, or undefined
     * when it may not drop there. Asked at every drop target the pointer
     * crosses, so it plans by the block's runs; a drop that changes nothing
     * may still land (and does nothing).
     */
    const row_drop_target = useCallback((
        rows: { start: number; end: number },
        before: number,
    ): { selection: RowStructureSelection; before: RowIdentity | 'end' } | undefined => {
        const selection = row_drag_selection(rows);
        if (selection.runs === undefined) return undefined;
        const target = resolve_row_move_drop(
            pending_projection_ref.current,
            before,
            row_structure_selection_options_ref.current,
        );
        if (!target.ok) return undefined;
        const probe = probe_row_move_runs(
            pending_store.snapshot(),
            structure_context_ref.current,
            selection.runs,
            target.before,
        );
        return probe.ok || probe.refusal.reason === 'unchanged'
            ? { selection, before: target.before }
            : undefined;
    }, [pending_store, row_drag_selection]);
    const propose_row_move = useCallback((rows: { start: number; end: number }, before: number): boolean =>
        row_drop_target(rows, before) !== undefined, [row_drop_target]);
    const on_row_moved = useCallback((rows: { start: number; end: number }, before: number): void => {
        const target = row_drop_target(rows, before);
        row_drag_selection_ref.current = null;
        // The block's rows are listed only now, for the move itself.
        if (target !== undefined) move_rows_gesture(target.selection.identities ?? [], target.before);
    }, [move_rows_gesture, row_drop_target]);
    /** `Alt+Shift+↑`/`↓`: move the selected whole rows one step, or announce why not. */
    const move_rows_by_keyboard_ref = useRef<(direction: 'backward' | 'forward') => boolean>(() => false);
    const move_rows_by_keyboard = useCallback((direction: 'backward' | 'forward'): boolean => {
        if (!row_moves_offered || structural_support === undefined) return false;
        const display_rows = selected_display_row_intervals(grid_selection_ref.current, row_count);
        if (display_rows === null || display_rows.length === 0
            || grid_selection_ref.current.rows.length === 0) return false;
        if (!editable_cells_ref.current && edit_armed_ref.current) {
            // No session yet: acquire one, then make the same move against it.
            const ticket = take_gesture_ticket();
            void with_edit_session((granted) => {
                // Whether the move recorded its step (it does so in the call):
                // the shortcut answers "handled" for a refusal it announced too.
                const before = history_store?.snapshot();
                if (granted) run_with_ticket(ticket, () => move_rows_by_keyboard_ref.current(direction));
                if (!granted || history_store?.snapshot() === before) gesture_unrecorded(ticket);
                notify_session_idle();
            });
            return true;
        }
        const selection = resolve_row_structure_selection(
            pending_projection_ref.current,
            display_rows,
            row_structure_selection_options_ref.current,
        );
        const model = row_move_item_model({
            support: structural_support.rows,
            ready: editable_cells_ref.current && structure_gesture_admitted(),
            selection,
            changes: pending_store.snapshot(),
            context: structure_context_ref.current,
        }, direction);
        if (!model.enabled || model.before === undefined) {
            if (model.reason !== undefined) announce_structure(model.reason);
            return true;
        }
        move_rows_gesture(selection.identities ?? [], model.before);
        return true;
    }, [
        announce_structure,
        move_rows_gesture,
        notify_session_idle,
        pending_store,
        row_count,
        row_moves_offered,
        structural_support,
        structure_gesture_admitted,
        with_edit_session,
    ]);
    move_rows_by_keyboard_ref.current = move_rows_by_keyboard;

    // --- Columns ----------------------------------------------------------
    const projected_columns_ref = useRef(projected_columns);
    projected_columns_ref.current = projected_columns;
    /** Column moves and inserts are offered where row structure items are. */
    const column_structure_offered = structure_items_offered && structural_support !== undefined;
    /** Whether the worksheet has an active Header Row, so new columns get default names. */
    const has_header_row = sheet_meta.excelFirstRowHeader === undefined
        ? sheet_meta.columnNames !== undefined
        : sheet_meta.excelFirstRowHeader.active === true;
    /** Prospective column names: every live column's, source and pending. */
    const prospective_column_names = useCallback((): string[] => {
        const index = column_layout_index;
        const names: string[] = [];
        for (let source_column = 0; source_column < sheet_meta.columnCount; source_column++) {
            if (index.status_of({ kind: 'source', sourceColumn: source_column }) !== 'live') continue;
            const name = effective_column_names?.[source_column];
            if (name !== undefined && name !== '') names.push(name);
        }
        for (const column of pending_rows_ref.current.pendingColumns ?? []) {
            if (column.header !== '') names.push(column.header);
        }
        return names;
    }, [column_layout_index, effective_column_names, sheet_meta.columnCount]);
    /** The display name a column's header shows, for rename checks and announcements. */
    const column_display_name = useCallback((column: ProjectedColumn): string =>
        column.identity.kind === 'pending'
            ? pending_columns_by_id_ref.current.get(column.identity.pendingColumnId)?.header ?? ''
            : effective_column_names?.[column.identity.sourceColumn] ?? '',
    [effective_column_names]);
    /** Wait (by polling, never a fixed delay) for the grid to show a column, then act. */
    const when_columns_show = useCallback((
        ready: (columns: readonly ProjectedColumn[]) => boolean,
        then: (columns: readonly ProjectedColumn[]) => void,
    ): void => {
        let attempts = 0;
        const poll = () => {
            const current = projected_columns_ref.current;
            if (!ready(current)) {
                attempts += 1;
                if (attempts < 120) window.requestAnimationFrame(poll);
                return;
            }
            then(current);
        };
        poll();
    }, []);
    const focus_column_cell = useCallback((display_column: number, row: number | undefined) => {
        const target_row = row ?? grid_selection_ref.current.current?.cell[1] ?? 0;
        if (row_count > 0) {
            select_active_display_cell([display_column, Math.min(Math.max(0, target_row), row_count - 1)]);
        }
        focus_grid();
    }, [focus_grid, row_count, select_active_display_cell]);
    /**
     * Insert `count` blank Pending Columns beside the live column `anchor`:
     * the host mints the IDs; if the anchor is still live when they arrive,
     * install them as one history action and settle the admission as
     * installed, then focus the first new cell in the row that was focused.
     * Anything else settles it as released; a removed anchor also announces
     * the cancellation.
     */
    const insert_columns_gesture = useCallback(async (
        anchor: ColumnIdentity,
        side: 'before' | 'after',
        count: number,
    ): Promise<boolean> => {
        if (on_insert_columns === undefined) return false;
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        const session_id = edit_session_id;
        const focused_row = grid_selection_ref.current.current?.cell[1];
        // As a row insert: asked for now, installed under its ticket.
        const ticket = take_gesture_ticket();
        const admitted = await on_insert_columns({ anchor, side, count });
        if (admitted === undefined) return false;
        return run_with_ticket(ticket, (): boolean => {
            const current = () => edit_session_id_ref.current === session_id
                && pending_store.identity()?.session_id === session_id;
            if (
                admitted.columnIds.length !== count
                || !current()
                || edit_admission_is_fenced()
                || save_in_flight_ref.current
                || (gestures_admitted !== undefined && !gestures_admitted())
            ) {
                admitted.settle(false);
                return false;
            }
            const before = pending_store.snapshot();
            const context = action_structure_context_ref.current();
            if (!column_insert_anchor_is_live(before, context, anchor)) {
                admitted.settle(false);
                announce_structure(INSERT_COLUMN_CANCELED_MESSAGE);
                return false;
            }
            const names = has_header_row
                ? default_pending_column_names(prospective_column_names(), count)
                : Array.from({ length: count }, () => '');
            const format = pending_column_format(before, context, anchor, side, edit_syntax !== 'markdown');
            const first_order = column_insert_created_order(before, issue_value_edit_order());
            const new_columns = admitted.columnIds.map((id, index): PendingColumn => ({
                id,
                header: names[index] ?? '',
                cells: {},
                format,
                createdOrder: first_order + index,
            }));
            const refusal_before = envelope_refusal_sequence_ref.current;
            const plan = plan_column_insert(
                before,
                { ...context, structuralBasis: admitted.structuralBasis },
                anchor,
                side,
                new_columns,
            );
            if (!plan.ok) {
                admitted.settle(false);
                host_bridge.postMessage({ type: 'showWarning', message: plan.message });
                return false;
            }
            if (!commit_row_structure_plan(plan)) {
                admitted.settle(false);
                if (envelope_refusal_sequence_ref.current === refusal_before) {
                    host_bridge.postMessage({
                        type: 'showWarning',
                        message: 'The columns could not be inserted because the pending worksheet changed.',
                    });
                }
                return false;
            }
            // Committed with its Undo entry, as one step: kept if App's
            // settling throws (removing it would strand the entry), and the
            // error reported apart, as a paste that landed before a throw is.
            try {
                admitted.settle(true);
            } catch (error) {
                queueMicrotask(() => { throw error; });
            }
            const key = `p:${admitted.columnIds[0]!}`;
            when_columns_show(
                (columns) => columns.some((column) => column.key === key),
                (columns) => focus_column_cell(columns.findIndex((column) => column.key === key), focused_row),
            );
            return true;
        });
    }, [
        announce_structure,
        commit_row_structure_plan,
        edit_admission_is_fenced,
        edit_session_id,
        edit_syntax,
        focus_column_cell,
        gestures_admitted,
        has_header_row,
        issue_value_edit_order,
        on_insert_columns,
        pending_store,
        prospective_column_names,
        run_with_ticket,
        save_in_flight_ref,
        structure_gesture_admitted,
        take_gesture_ticket,
        when_columns_show,
    ]);
    /**
     * Delete columns: one history action. Focus moves to the nearest live
     * column at or after the first deleted one, as a row Delete's does.
     */
    const delete_columns_gesture = useCallback((identities: readonly ColumnIdentity[]): boolean => {
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        const plan = plan_column_delete(
            pending_store.snapshot(),
            action_structure_context_ref.current(),
            identities,
            store.snapshot(),
        );
        if (!plan.ok) {
            host_bridge.postMessage({ type: 'showWarning', message: plan.message });
            return false;
        }
        const focused_row = grid_selection_ref.current.current?.cell[1];
        const before_columns = projected_columns_ref.current;
        const deleted_keys = new Set(identities.map(column_identity_key));
        const from_display_column = Math.max(0, before_columns.findIndex((column) => deleted_keys.has(column.key)));
        if (!commit_row_structure_plan(plan)) return false;
        when_columns_show(
            (columns) => columns !== before_columns,
            (columns) => {
                const target = nearest_live_column(columns, from_display_column);
                if (target !== undefined) focus_column_cell(target, focused_row);
            },
        );
        return true;
    }, [commit_row_structure_plan, focus_column_cell, pending_store, store, structure_gesture_admitted, when_columns_show]);
    const restore_columns_gesture = useCallback((source_columns: readonly number[]): boolean => {
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        const plan = plan_column_restore(pending_store.snapshot(), action_structure_context_ref.current(), source_columns);
        if (!plan.ok) {
            host_bridge.postMessage({ type: 'showWarning', message: plan.message });
            return false;
        }
        if (!commit_row_structure_plan(plan)) return false;
        focus_grid();
        return true;
    }, [commit_row_structure_plan, focus_grid, pending_store, structure_gesture_admitted]);
    /**
     * Move the live columns of `identities` (each with its glued tombstones)
     * to just before `before`: one history action, announced through the live
     * region, with the column selection following the moved columns.
     */
    const move_columns_gesture = useCallback((
        identities: readonly ColumnIdentity[],
        before: ColumnIdentity | 'end',
    ): boolean => {
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        const plan = plan_column_move(
            pending_store.snapshot(),
            action_structure_context_ref.current(),
            identities,
            before,
        );
        if (!plan.ok) {
            if (plan.unchanged !== true) host_bridge.postMessage({ type: 'showWarning', message: plan.message });
            return false;
        }
        const before_columns = projected_columns_ref.current;
        if (!commit_row_structure_plan(plan)) return false;
        announce_structure(column_move_announcement(plan.movedColumns, plan.direction));
        when_columns_show(
            (columns) => columns !== before_columns
                && moved_block_display_columns(columns, plan.movedIdentities) !== undefined,
            (columns) => {
                const block = moved_block_display_columns(columns, plan.movedIdentities)!;
                write_grid_selection({
                    columns: CompactSelection.fromSingleSelection([block.start, block.end + 1]),
                    rows: CompactSelection.empty(),
                });
                grid_ref.current?.scrollTo(
                    plan.direction === 'left' ? block.start : block.end,
                    0,
                    'horizontal',
                );
                focus_grid();
            },
        );
        return true;
    }, [
        announce_structure,
        commit_row_structure_plan,
        focus_grid,
        pending_store,
        structure_gesture_admitted,
        when_columns_show,
        write_grid_selection,
    ]);
    /** `Alt+Shift+←`/`→`: move the selected whole columns one step, or announce why not. */
    const move_columns_by_keyboard_ref = useRef<(direction: 'backward' | 'forward') => boolean>(() => false);
    const move_columns_by_keyboard = useCallback((direction: 'backward' | 'forward'): boolean => {
        if (!column_structure_offered || structural_support === undefined) return false;
        const selected = grid_selection_ref.current.columns;
        if (selected.length === 0) return false;
        if (!editable_cells_ref.current && edit_armed_ref.current) {
            const ticket = take_gesture_ticket();
            void with_edit_session((granted) => {
                // Whether the move recorded its step (it does so in the call):
                // the shortcut answers "handled" for a refusal it announced too.
                const before = history_store?.snapshot();
                if (granted) run_with_ticket(ticket, () => move_columns_by_keyboard_ref.current(direction));
                if (!granted || history_store?.snapshot() === before) gesture_unrecorded(ticket);
                notify_session_idle();
            });
            return true;
        }
        const selection = resolve_column_structure_selection(projected_columns_ref.current, selected);
        const model = column_move_item_model({
            support: structural_support.columns,
            ready: editable_cells_ref.current && structure_gesture_admitted(),
            selection,
            changes: pending_store.snapshot(),
            context: structure_context_ref.current,
            columns: projected_columns_ref.current,
        }, direction);
        if (!model.enabled || model.before === undefined) {
            if (model.reason !== undefined) announce_structure(model.reason);
            return true;
        }
        move_columns_gesture(selection.identities, model.before);
        return true;
    }, [
        announce_structure,
        column_structure_offered,
        move_columns_gesture,
        notify_session_idle,
        pending_store,
        structural_support,
        structure_gesture_admitted,
        with_edit_session,
    ]);
    move_columns_by_keyboard_ref.current = move_columns_by_keyboard;
    /** A drag's block, resolved once per block rather than once per drop target. */
    const column_drag_selection_ref = useRef<{
        readonly start: number;
        readonly end: number;
        readonly columns: readonly ProjectedColumn[];
        readonly selection: ColumnStructureSelection;
    } | null>(null);
    const column_drag_selection = useCallback((block: { start: number; end: number }): ColumnStructureSelection => {
        const columns = projected_columns_ref.current;
        const cached = column_drag_selection_ref.current;
        if (cached !== null && cached.start === block.start && cached.end === block.end
            && cached.columns === columns) return cached.selection;
        const selection = resolve_column_structure_selection(
            columns,
            Array.from({ length: block.end - block.start + 1 }, (_, offset) => block.start + offset),
        );
        column_drag_selection_ref.current = { ...block, columns, selection };
        return selection;
    }, []);
    const can_drag_columns = useCallback((block: { start: number; end: number }): boolean => {
        if (!column_structure_offered || structural_support === undefined) return false;
        if (!editable_cells_ref.current && edit_armed_ref.current) {
            acquire_session_for_drag();
            return true;
        }
        if (!structure_gesture_admitted()) {
            // Said only while a press of Undo or Redo is waiting.
            refused_for_history_press();
            return false;
        }
        return column_move_block_refusal({
            support: structural_support.columns,
            ready: true,
            selection: column_drag_selection(block),
            changes: pending_store.snapshot(),
            context: structure_context_ref.current,
        }) === undefined;
    }, [
        column_drag_selection,
        column_structure_offered,
        ensure_edit_session,
        notify_session_idle,
        pending_store,
        structural_support,
        structure_gesture_admitted,
    ]);
    /** Where a column drag dropping before display column `before` lands, or undefined when it may not. */
    const column_drop_target = useCallback((
        block: { start: number; end: number },
        before: number,
    ): { identities: readonly ColumnIdentity[]; before: ColumnIdentity | 'end' } | undefined => {
        const selection = column_drag_selection(block);
        const target = resolve_column_move_drop(projected_columns_ref.current, before);
        if (target === undefined) return undefined;
        const plan = plan_column_move(
            pending_store.snapshot(),
            structure_context_ref.current,
            selection.identities,
            target,
        );
        return plan.ok || plan.unchanged === true
            ? { identities: selection.identities, before: target }
            : undefined;
    }, [column_drag_selection, pending_store]);
    const propose_column_move = useCallback((block: { start: number; end: number }, before: number): boolean =>
        column_drop_target(block, before) !== undefined, [column_drop_target]);
    const on_columns_moved = useCallback((block: { start: number; end: number }, before: number): void => {
        const target = column_drop_target(block, before);
        column_drag_selection_ref.current = null;
        if (target !== undefined) move_columns_gesture(target.identities, target.before);
    }, [column_drop_target, move_columns_gesture]);
    /** Rename a Pending Column: one history action, "Rename column". */
    const [rename_pending_column, set_rename_pending_column] = useState<{
        readonly pendingColumnId: string;
        readonly initial: string;
        readonly names: readonly string[];
        readonly self: number;
        readonly removed: readonly string[];
    } | null>(null);
    const open_pending_column_rename = useCallback((display_column: number) => {
        const column = projected_columns[display_column];
        if (column?.identity.kind !== 'pending' || header_texts_shortened) return;
        // Every column of the layout, hidden ones included: a hidden column's
        // name is still taken, and a hidden removal's is still refused.
        const names = pending_column_rename_names(
            create_layout_column_projection(sheet_meta.columnCount, column_layout).columns,
            column_display_name,
        );
        set_rename_pending_column({
            pendingColumnId: column.identity.pendingColumnId,
            initial: column_display_name(column),
            names: names.live.map((entry) => entry.name),
            self: names.live.findIndex((entry) => entry.key === column.key),
            removed: names.removed,
        });
    }, [column_display_name, column_layout, header_texts_shortened, projected_columns, sheet_meta.columnCount]);
    const apply_pending_column_rename = useCallback((value: string): boolean => {
        const target = rename_pending_column;
        if (target === null || header_texts_shortened) return false;
        // Opened before App paused edits: told why.
        if (edits_held_by_pause_ref.current) {
            say_edits_paused();
            return false;
        }
        if (!structure_gesture_admitted()) return false;
        const before = pending_store.snapshot();
        const plan = plan_pending_column_update(
            before,
            structure_context.worksheet,
            target.pendingColumnId,
            (column) => ({ ...column, header: value }),
        );
        if (plan === undefined) return true;
        const staged = pending_store.stage_replace(edit_session_id, before, plan.next);
        if (staged === undefined) {
            show_pending_size_warning();
            return false;
        }
        const transaction: StagedMutation[] = [staged];
        if (history_capture !== undefined) {
            transaction.push(history_capture.history.stage_record({ label: 'Rename column', changes: [plan.change] }));
        }
        return commit_staged_transaction(transaction);
    }, [
        edit_session_id,
        header_texts_shortened,
        history_capture,
        pending_store,
        rename_pending_column,
        say_edits_paused,
        show_pending_size_warning,
        structure_context.worksheet,
        structure_gesture_admitted,
    ]);
    const append_rows_for_paste = useCallback(async (
        count: number,
        expected_topology_key: unknown,
        paste_id?: PasteId,
    ): Promise<
        false | { readonly topologyKey: unknown; readonly rollback: () => void }
    > => {
        const running = paste_ticket_for(paste_id);
        paste_appends_ref.current.delete(running);
        const appended = await admit_pending_rows(
            count,
            false,
            () => paste_topology_key_ref.current === expected_topology_key,
            undefined,
            undefined,
            // The rows are for this paste.
            { ticket: running?.ticket },
        );
        if (appended === undefined) {
            // Refused because the layout moved while the host admitted them
            // (a column moved, say): said here, once, as Glide takes a
            // refused admission as already explained.
            if (paste_topology_key_ref.current !== expected_topology_key) {
                host_bridge.postMessage({ type: 'showWarning', message: NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE });
            }
            return false;
        }
        // The paste's own rows are not a change to its cells; anything the
        // pending rows took before them is.
        const admitted = running?.admitted;
        if (admitted !== undefined) {
            if (appended.before !== admitted.pending) admitted.changed = true;
            admitted.pending = pending_store.snapshot();
        }
        const admitted_ids = new Set(appended.rowIds);
        const own_appends = {
            before: appended.before,
            rowIds: admitted_ids,
            rollback: () => {
                if (paste_appends_ref.current.get(running) === own_appends) paste_appends_ref.current.delete(running);
                pending_store.remove_rows(edit_session_id, admitted_ids);
            },
        };
        paste_appends_ref.current.set(running, own_appends);
        if (running !== undefined) running.appendedRowIds = admitted_ids;
        const admitted_pending_topology_key = pending_topology_signature_for_rows(
            [
                ...topology_row_keys(stored_pending_rows(appended.before)),
                ...appended.rowIds,
            ],
            appended.before.tailRemovals,
            tail_removal_projection_key,
            appended.before.rowLayout,
        );
        const admitted_topology_key = [
            mapping_generation,
            column_topology_key,
            admitted_pending_topology_key,
        ].join(':');
        return new Promise((resolve) => {
            let attempts = 0;
            const rollback = () => own_appends.rollback();
            const poll = () => {
                // Only the rows admitted by this paste may distinguish the
                // post-admission topology from the topology DataEditor vetted.
                // Building this token from a later live snapshot would bless an
                // unrelated removal/cancellation that happened while React was
                // projecting the newly appended rows.
                const store_topology_key = pending_topology_signature(
                    pending_store.snapshot(),
                    tail_removal_projection_key,
                );
                const rendered_topology_key = paste_topology_key_ref.current;
                if (
                    store_topology_key !== admitted_pending_topology_key
                    || (
                        rendered_topology_key !== expected_topology_key
                        && rendered_topology_key !== admitted_topology_key
                    )
                ) {
                    // Said here: Glide takes a refused admission as explained.
                    host_bridge.postMessage({ type: 'showWarning', message: NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE });
                    rollback();
                    resolve(false);
                    return;
                }
                if (
                    rendered_topology_key === admitted_topology_key
                    && appended.rowIds.every((pendingRowId) =>
                        pending_projection_ref.current.display_row_for_identity({
                            kind: 'pending',
                            pendingRowId,
                        }) !== undefined)) {
                    let rolled_back = false;
                    const admission = {
                        topologyKey: admitted_topology_key,
                        rollback: () => {
                            if (rolled_back) return;
                            rolled_back = true;
                            rollback();
                        },
                    };
                    // The rows can be rendered before App's answer to their
                    // request is, and until it is the grid takes no edit:
                    // the paste would be refused as busy. Wait for that
                    // commit; whatever it leaves closed refuses the paste
                    // there, and Glide rolls the rows back and says so. A
                    // grid that went away meanwhile (another sheet, the
                    // session over) ends the paste with it, quietly.
                    if (append_in_flight_ref.current) {
                        const answered = append_answered_ref.current ?? pending_signal<boolean>();
                        append_answered_ref.current = answered;
                        void answered.settled.then((open) => {
                            if (!open && grid_unmounted_ref.current) {
                                admission.rollback();
                                resolve(false);
                                return;
                            }
                            resolve(admission);
                        });
                        return;
                    }
                    resolve(admission);
                    return;
                }
                attempts += 1;
                if (attempts >= 120) {
                    host_bridge.postMessage({ type: 'showWarning', message: NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE });
                    rollback();
                    resolve(false);
                    return;
                }
                window.requestAnimationFrame(poll);
            };
            poll();
        });
    }, [
        admit_pending_rows,
        column_topology_key,
        edit_session_id,
        mapping_generation,
        paste_ticket_for,
        pending_store,
        tail_removal_projection_key,
    ]);
    /**
     * Stage `count` blank rows as one gesture, then put the caret in the first
     * editable cell of the first of them. Selecting the cell is what scrolls
     * the pending band into view — `select_active_display_cell` calls
     * `scrollTo` — so quick add and the in-grid append paths land the user in
     * the same place.
     */
    const append_and_focus_rows = useCallback(async (
        count: number,
        display_column: number,
    ): Promise<boolean> => {
        const appended = await admit_pending_rows(count);
        if (appended === undefined) return false;
        const pending_id = appended.rowIds[0];
        const display_row = await pending_display_row(pending_id);
        if (display_row === undefined) return false;
        select_active_display_cell_ref.current([display_column, display_row]);
        focus_grid_ref.current();
        return true;
    }, [admit_pending_rows, pending_display_row]);
    const append_and_focus = useCallback(
        (display_column: number): Promise<boolean> =>
            append_and_focus_rows(1, display_column),
        [append_and_focus_rows],
    );
    /**
     * Quick add. The first editable cell of a new row is display column 0 —
     * appended rows carry no per-cell editability of their own, and column 0 is
     * the leftmost visible column under whatever projection is installed.
     */
    const add_rows_from_dock = useCallback(
        (count: number): Promise<boolean> => append_and_focus_rows(count, 0),
        [append_and_focus_rows],
    );
    /**
     * The composer's staging path — quick add's sibling, with cell values.
     *
     * It appends through the same `admit_pending_rows` (there is exactly one
     * append path) with history suppressed, seeds the composed values, and
     * records a single gesture spanning both. Suppressing and re-recording is
     * what keeps one staging gesture at one history entry: an append entry
     * followed by an edit entry would take two undos to unwind what the user
     * did once.
     *
     * Values are built the way `commit_pending_live_edit` builds them, so a
     * field starting with `=` stages exactly as that text typed into a cell —
     * there is no formula path of the composer's own.
     */
    const stage_composed_rows = useCallback(async (
        rows: AppendComposerDraft,
    ): Promise<boolean> => {
        if (rows.length === 0) return false;
        // Built before admission so the rows can be appended already carrying
        // their values. Writing them afterwards was two store mutations and so
        // two structural publications: the row reached the host blank, then
        // again filled, which the grid showed as a flicker and which left the
        // second payload outstanding.
        let gesture_order: number | undefined;
        let formula_refusal: string | undefined;
        // Values for Pending Columns, by composed row, keyed by Pending
        // Column ID: seeded into the same store write as the rows.
        const column_seed = rows.map((values) => {
            const cells: Record<string, PendingRowCell> = {};
            for (const column of projected_columns) {
                if (column.identity.kind !== 'pending') continue;
                const raw = values[`p:${column.identity.pendingColumnId}`];
                if (raw === undefined) continue;
                const parsed = parse_cell_edit(raw, edit_syntax);
                if (parsed.text === '' && parsed.rich === undefined) continue;
                const formula_fields = commit_formula_fields(
                    parsed.text,
                    edit_syntax === 'markdown' && xlsx_edit_writes_formula(parsed.text, parsed.rich?.runs),
                    rows.length,
                );
                if (formula_fields.kind === 'refused') {
                    formula_refusal ??= formula_fields.reason;
                    continue;
                }
                cells[column.identity.pendingColumnId] = {
                    value: parsed.text,
                    ...(parsed.rich === undefined ? {} : { valueRuns: parsed.rich }),
                    valueEditOrder: gesture_order ??= issue_value_edit_order(),
                    ...committed_formula_cell_fields(formula_fields),
                };
            }
            return cells;
        });
        const seed_cells = rows.map((values) => {
            const cells: Record<number, PendingRowCell> = {};
            // Only the columns on screen: a draft keeps values for columns that
            // have since been hidden, and staging one the user cannot see would
            // write a column they did not choose. A deleted column takes no
            // value, and a Pending Column has no source column to key one by.
            projected_columns.forEach((column) => {
                if (column.identity.kind !== 'source' || column.state === 'removed') return;
                const source_column = column.identity.sourceColumn;
                const raw = values[source_column];
                if (raw === undefined) return;
                const parsed = parse_cell_edit(raw, edit_syntax);
                // A blank field is not an edit: appended rows start empty, so
                // writing one would only churn the envelope.
                if (parsed.text === '' && parsed.rich === undefined) return;
                const formula_fields = commit_formula_fields(
                    parsed.text,
                    edit_syntax === 'markdown' && xlsx_edit_writes_formula(parsed.text, parsed.rich?.runs),
                    rows.length,
                );
                if (formula_fields.kind === 'refused') {
                    formula_refusal ??= formula_fields.reason;
                    return;
                }
                cells[source_column] = {
                    value: parsed.text,
                    ...(parsed.rich === undefined ? {} : { valueRuns: parsed.rich }),
                    valueEditOrder: gesture_order ??= issue_value_edit_order(),
                    ...committed_formula_cell_fields(formula_fields),
                };
            });
            return cells;
        });
        if (formula_refusal !== undefined) {
            refuse_formula(formula_refusal);
            return false;
        }
        // A formula in the batch may name a row of the batch, which only has an
        // identity once admitted: anchor again against the band that holds it.
        const anchored_seed_cells = (row_ids: readonly string[]) => {
            if (formula_workbook === undefined) return seed_cells;
            return reanchored(row_ids, seed_cells) as Record<number, PendingRowCell>[];
        };
        const anchored_column_cells = (row_ids: readonly string[]) => {
            if (formula_workbook === undefined) return column_seed;
            return reanchored(row_ids, column_seed);
        };
        /** Anchor each seeded formula again against the band that now holds the batch. */
        function reanchored(
            row_ids: readonly string[],
            seeds: readonly Readonly<Record<string, PendingRowCell>>[],
        ): Record<string, PendingRowCell>[] {
            if (formula_workbook === undefined) return seeds.map((cells) => ({ ...cells }));
            const extended = formula_workbook_with_appended_rows(
                formula_workbook,
                sheet_index,
                sheet_meta,
                pending_store.snapshot(),
                row_ids,
            );
            return seeds.map((cells) => {
                const next: Record<string, PendingRowCell> = {};
                for (const [column, cell] of Object.entries(cells)) {
                    const fields = xlsx_edit_writes_formula(cell.value, cell.valueRuns?.runs)
                        ? committed_formula_fields(
                            cell.value,
                            true,
                            extended,
                            sheet_index,
                            formula_reference_bases === undefined
                                ? undefined
                                : (bases_text) => formula_reference_bases(bases_text, rows.length),
                        )
                        : undefined;
                    if (fields?.kind !== 'fields') {
                        next[column] = cell;
                        continue;
                    }
                    const {
                        formulaAnchors: _anchors,
                        formulaReferenceBases: _bases,
                        ...rest
                    } = cell;
                    next[column] = { ...rest, ...committed_formula_cell_fields(fields) };
                }
                return next;
            });
        };
        const appended = await admit_pending_rows(
            rows.length,
            false,
            () => true,
            anchored_seed_cells,
            anchored_column_cells,
        );
        // An envelope too large to hold the composed values now refuses the
        // whole gesture rather than staging blank rows beside a warning.
        if (appended === undefined) return false;
        // The Pending Column cells the admission seeded, as the gesture's column arm.
        const column_change = pending_column_cells_change(
            structure_context.worksheet,
            appended.before,
            pending_store.snapshot(),
        );
        if (history_capture !== undefined) {
            const changes = pending_row_history_changes(
                history_capture.worksheet,
                appended.before,
                pending_store.snapshot(),
                undefined,
                column_change === undefined ? [] : [column_change],
            );
            if (changes.length > 0) {
                commit_staged_transaction([history_capture.history.stage_record({
                    label: rows.length === 1 ? 'Compose row' : `Compose ${rows.length} rows`,
                    changes,
                })]);
            }
        }
        const display_row = await pending_display_row(appended.rowIds[0]);
        if (display_row === undefined) return true;
        select_active_display_cell_ref.current([0, display_row]);
        focus_grid_ref.current();
        return true;
    }, [
        admit_pending_rows,
        commit_formula_fields,
        edit_session_id,
        edit_syntax,
        formula_reference_bases,
        formula_workbook,
        issue_value_edit_order,
        refuse_formula,
        sheet_index,
        sheet_meta,
        history_capture,
        pending_display_row,
        pending_store,
        projected_columns,
        structure_context.worksheet,
    ]);
    const [local_composer_draft, set_local_composer_draft] = useState<AppendComposerDraft>(
        EMPTY_APPEND_COMPOSER_DRAFT,
    );
    const composer_draft = append_composer_draft ?? local_composer_draft;
    const set_composer_draft = on_append_composer_draft_change
        ?? set_local_composer_draft;
    // Which append surface is showing. The shell owns it because the dock has
    // to stand its quick-add controls down while the composer is up.
    const [append_dock_open, set_append_dock_open] = useState(false);
    const [composer_open, set_composer_open] = useState(false);
    const previous_append_session_ref = useRef(edit_session_id);
    // The session the dock was opened for, when opening it is what acquired one.
    const dock_opened_for_session_ref = useRef<string>();
    useEffect(() => {
        if (previous_append_session_ref.current === edit_session_id) return;
        previous_append_session_ref.current = edit_session_id;
        // A dock opened as the gesture that acquired this session belongs to it.
        if (edit_session_id !== undefined && dock_opened_for_session_ref.current === edit_session_id) return;
        set_append_dock_open(false);
        set_composer_open(false);
        if (on_append_composer_draft_change === undefined) {
            set_local_composer_draft(EMPTY_APPEND_COMPOSER_DRAFT);
        }
    }, [edit_session_id, on_append_composer_draft_change]);

    useEffect(() => {
        if (may_offer_append_dock) return;
        set_append_dock_open(false);
        set_composer_open(false);
    }, [may_offer_append_dock]);
    /**
     * The launcher is offered before a session exists, so adding a row needs no
     * other edit first. Opening it is the gesture that acquires the session.
     */
    const may_offer_armed_dock = edit_armed
        && on_append_rows !== undefined
        && sheet_meta.columnCount > 0
        && has_visible_columns
        && remaining_append_capacity > 0;
    const open_armed_dock = useCallback((open: boolean) => {
        if (!open) return;
        void with_edit_session((granted) => {
            if (granted) {
                dock_opened_for_session_ref.current = edit_session_id_ref.current;
                // Marked open here, not only by the render that shows it: until
                // that render commits, nothing else says the session just acquired
                // is in use, and an empty session is released on sight.
                session_surface_open_ref.current = true;
                set_append_dock_open(true);
            }
            // As every gesture that waited for the session: App is told it has
            // run, so a press of Undo or Redo held behind the claim asks again.
            notify_session_idle();
        });
    }, [notify_session_idle, with_edit_session]);
    /**
     * Labels for the composer's fields — the same titles the grid header
     * paints, so a field is identifiable by the column the user can see.
     */
    // The composer stages Pending Row cells, keyed by source column, and
    // Pending Column cells, keyed by `p:<id>`: it offers every live column.
    const composer_columns = useMemo(
        () => projected_columns.flatMap((column, display): { source: ComposerColumnKey; title: string }[] => {
            if (column.state === 'removed') return [];
            const title = columns[display]?.title ?? '';
            return column.identity.kind === 'source'
                ? [{ source: column.identity.sourceColumn, title }]
                : [{ source: `p:${column.identity.pendingColumnId}`, title }];
        }),
        [columns, projected_columns],
    );
    const composer_column_labels = useMemo(
        () => composer_columns.map((column) => column.title),
        [composer_columns],
    );
    const composer_source_columns = useMemo(
        () => composer_columns.map((column) => column.source),
        [composer_columns],
    );
    /**
     * The worksheet row number the first composed row will take, 1-based — the
     * rows already in the source, less pending tail removals, plus rows already
     * staged, plus one. The composer labels its rows with this rather than
     * counting from one, so a legend names the row the values will actually
     * land on.
     */
    // Under a row layout, removed rows leave and the band follows the layout's live rows.
    const composer_first_row_number = pending_rows.rowLayout === undefined
        ? sheet_meta.sourceRowCount
            - pending_rows.tailRemovals.length
            + stored_pending_rows(pending_rows).length
            + 1
        : body_start + index_row_layout(pending_rows.rowLayout).liveCount + appended_rows(pending_rows).length + 1;
    const may_append_rows_ref = useRef(may_append_rows);
    may_append_rows_ref.current = may_append_rows;
    // Whether a row could be added once the session is acquired.
    const may_append_rows_armed_ref = useRef(may_offer_armed_dock);
    may_append_rows_armed_ref.current = may_offer_armed_dock;
    const append_and_focus_ref = useRef(append_and_focus);
    append_and_focus_ref.current = append_and_focus;
    const allow_rectangular_paste = useCallback((
        target: Item,
        values: readonly (readonly string[])[],
    ): boolean => {
        const width = values.reduce((max, row) => Math.max(max, row.length), 0);
        if (target[0] < 0 || target[0] + width > display_column_count) {
            host_bridge.postMessage({
                type: 'showWarning',
                message: 'The pasted range is wider than the visible worksheet columns.',
            });
            return false;
        }
        return true;
    }, [display_column_count]);

    const schedule_pending_preview_restore = useCallback(() => {
        cancel_pending_preview_restore();
        const token = preview_restore_token_ref.current;
        let attempt = 0;
        const retry = () => {
            if (preview_restore_token_ref.current !== token) return;
            preview_restore_timer_ref.current = null;
            if (restore_pending_preview_row()) return;
            attempt += 1;
            if (attempt >= PREVIEW_RESTORE_MAX_ATTEMPTS) return;
            preview_restore_timer_ref.current = window.setTimeout(
                retry,
                PREVIEW_RESTORE_RETRY_MS,
            );
        };
        preview_restore_timer_ref.current = window.setTimeout(
            retry,
            PREVIEW_RESTORE_SETTLE_MS,
        );
    }, [cancel_pending_preview_restore, restore_pending_preview_row]);

    // Hide-all removes only Glide's DataEditor, not GridShell. Preserve the last
    // visible display location and restore it when any columns become visible again.
    const previous_has_visible_columns_ref = useRef(has_visible_columns);
    useEffect(() => {
        const previously_visible = previous_has_visible_columns_ref.current;
        previous_has_visible_columns_ref.current = has_visible_columns;
        if (!has_visible_columns || row_count <= 0) {
            cancel_pending_preview_restore();
            return;
        }
        if (pending_preview_scroll) {
            preview_restore_not_before_ref.current = Date.now()
                + PREVIEW_RESTORE_SETTLE_MS;
            schedule_pending_preview_restore();
            return cancel_pending_preview_restore;
        }
        if (
            previously_visible
            || visible_ref.current.width <= 0
            || visible_ref.current.height <= 0
        ) {
            return;
        }
        const column = Math.min(
            Math.max(0, visible_ref.current.x),
            display_column_count - 1,
        );
        const row = Math.min(Math.max(0, visible_ref.current.y), row_count - 1);
        grid_ref.current?.scrollTo(column, row);
    }, [
        cancel_pending_preview_restore,
        display_column_count,
        generation,
        has_visible_columns,
        pending_preview_scroll,
        row_count,
        schedule_pending_preview_restore,
    ]);

    // --- Open-overlay identity capture + page pin -----------------------------
    // Durable edit identity has a *lifetime*, not an instant: the user opens an
    // overlay on display row 12, types, and only later presses Enter. Between
    // those two moments the page holding row 12 can leave — Glide's overlay does
    // not close on scroll (its ClickOutsideContainer listens for pointer events
    // only), and every page that lands while scrolling away runs `evict`, whose
    // protect set is the current viewport plus in-flight bulk copies. Nothing
    // there covers the row under an open editor.
    //
    // Re-deriving the source row at commit time therefore yields `undefined` for a
    // row that was perfectly resolvable when the overlay opened, and the commit
    // guards would discard text the user typed and watched appear — the exact
    // failure the overlay-open gate exists to prevent, arrived at from the other
    // side. So resolve identity once, when the overlay mounts, and hold it:
    //
    //  - capture: the commit falls back to the identity the overlay opened with,
    //    which keeps the typed text even if the page is already gone;
    //  - pin: the page stays resident, so `get_cell_raw` can still read the
    //    entry's conflict base (capture alone cannot supply that).
    //
    // Both are needed. The pin alone still loses the row across a sheet switch or
    // reload (which clear the cache outright); the capture alone leaves the base
    // unreadable.
    const open_overlay_row_ref = useRef<{
        display_cell: Item;
        /** Undefined for a Pending Column cell, which `pending_column` names instead. */
        source_row: number | undefined;
        source_column: number | undefined;
        /** A Pending Column cell's identity, pinned until the editor closes. */
        pending_column?: { readonly pendingColumnId: string; readonly rowKey: string };
        edit_session_id: string | undefined;
        pin: symbol;
        opened_value?: string;
    } | null>(null);
    // Remains raised while an overlay lifetime is revoked, then clears when
    // editing reopens or a newly mounted tracking editor captures admission.
    // This closes the small window in which an already-queued finish can arrive
    // after the old editor was unmounted.
    const overlay_admission_revoked_ref = useRef(false);
    const pending_editor_navigation_ref = useRef<Item | null>(null);
    useEffect(() => {
        pending_editor_navigation_ref.current = null;
    }, [column_projection, generation]);
    // Stable handles so the tracking editor's memo identity never churns: Glide
    // remounts (and unfocuses) the overlay editor whenever the component identity
    // changes, which would defeat the very capture below.
    const pin_rows_ref = useRef(pin_rows);
    pin_rows_ref.current = pin_rows;
    const unpin_rows_ref = useRef(unpin_rows);
    unpin_rows_ref.current = unpin_rows;
    const get_source_row_ref = useRef(get_source_row);
    get_source_row_ref.current = get_source_row;
    const source_column_for_display_ref = useRef(source_column_for_display);
    source_column_for_display_ref.current = source_column_for_display;

    // The editor owns this state, including on pending rows with no source
    // row to pin. A paste into the grid never inherits the destination's type.
    const equals_session = useRef<{ cell: Item; history: EditorRetypeHistory } | null>(null);
    const equals_at = useCallback((location: Item): EqualsIntent | undefined => {
        const session = equals_session.current;
        return session && session.cell[0] === location[0] && session.cell[1] === location[1]
            ? (session.history.retyped ? 'retyped' : 'literal') : undefined;
    }, []);
    const release_open_overlay_row = useCallback(() => {
        equals_session.current = null;
        const captured = open_overlay_row_ref.current;
        if (!captured) return;
        open_overlay_row_ref.current = null;
        unpin_rows_ref.current(captured.pin);
    }, []);

    const capture_open_overlay_row = useCallback(() => {
        // Defensive: an overlay opening while a previous capture is still live
        // would otherwise strand that pin forever, permanently shrinking the LRU
        // cap. Glide only ever has one overlay open, so this is belt and braces.
        release_open_overlay_row();
        const loc = grid_selection_ref.current.current?.cell;
        if (!loc) return;
        const display_row = loc[1];
        const projected = pending_projection_ref.current.row_at(display_row);
        const source_row = projected?.kind === 'source'
            ? projected.identity?.sourceRow
                ?? get_source_row(projected.sourceDisplayRow)
            : undefined;
        const loader_row = projected?.kind === 'source'
            ? projected.sourceDisplayRow
            : display_row;
        const source_column = source_column_for_display_ref.current(loc[0]);
        if (source_column === undefined) {
            // A Pending Column cell: keep the identity the editor opened on, so
            // its commit does not depend on the row's page staying resident.
            const pending_column = pending_column_overlay_target_ref.current(loc[0], display_row);
            if (pending_column === undefined) return;
            overlay_admission_revoked_ref.current = false;
            open_overlay_row_ref.current = {
                display_cell: [loc[0], display_row],
                source_row,
                source_column: undefined,
                pending_column,
                edit_session_id: edit_session_id_ref.current,
                pin: pin_rows_ref.current(loader_row, loader_row),
            };
            return;
        }
        // Unresolved identity: nothing to remember and nothing worth pinning. The
        // overlay-open gate means this is unreachable for a real editor mount, and
        // leaving the ref null keeps the commit guards' early return intact.
        if (source_row === undefined) return;
        overlay_admission_revoked_ref.current = false;
        open_overlay_row_ref.current = {
            display_cell: [loc[0], display_row],
            source_row,
            source_column,
            edit_session_id: edit_session_id_ref.current,
            pin: pin_rows_ref.current(loader_row, loader_row),
        };
    }, [release_open_overlay_row]);

    /**
     * Canonical source row for a current gesture. Live residency is the truth for
     * paste/fill/delete, which do not belong to an open overlay. If the row has
     * just been evicted, the overlay capture remains a safe fallback for its own
     * display row. Exact overlay edits choose the full captured identity at their
     * call sites so a newly resident row cannot steal a late finish.
     */
    const commit_source_row = useCallback((row: number): number | undefined => {
        const projected = pending_projection.row_at(row);
        const resident = projected?.kind === 'source'
            ? projected.identity?.sourceRow
                ?? get_source_row(projected.sourceDisplayRow)
            : get_source_row(row);
        if (resident !== undefined) return resident;
        const captured = open_overlay_row_ref.current;
        return captured !== null && captured.display_cell[1] === row
            ? captured.source_row
            : undefined;
    }, [get_source_row, pending_projection]);

    // The session ending (or a save taking the grid read-only) makes provide_editor
    // stop supplying an editor, which unmounts it and runs the cleanup below — but
    // only if Glide re-renders the overlay. Releasing here too makes the lifecycle
    // independent of that: an unreleased pin would hold a page resident for the
    // rest of the session.
    useLayoutEffect(() => {
        if (editable_cells) {
            // The revoked overlay was synchronously dismissed below. Reopening
            // admission permits the next ordinary edit callback; a real overlay
            // mount will replace the capture before it can finish in any case.
            overlay_admission_revoked_ref.current = false;
            return;
        }
        pending_editor_navigation_ref.current = null;
        overlay_admission_revoked_ref.current = true;
        if (overlay_opening_ref.current) notify_held_typing_end();
        overlay_opening_ref.current = false;
        // `provideEditor` controls whether a *new* overlay may open; Glide does
        // not consistently apply that change to one it already owns. The caller
        // initiating an ordinary transition folds the live text first. This
        // imperative dismissal is the final lifecycle boundary for revocation
        // and other transitions where accepting a late edit would be unsafe.
        grid_ref.current?.dismissOverlay();
        release_open_overlay_row();
    }, [editable_cells, release_open_overlay_row]);

    const previous_overlay_session_ref = useRef(edit_session_id);
    useLayoutEffect(() => {
        if (previous_overlay_session_ref.current === edit_session_id) return;
        previous_overlay_session_ref.current = edit_session_id;
        pending_editor_navigation_ref.current = null;
        overlay_admission_revoked_ref.current = true;
        grid_ref.current?.dismissOverlay();
        release_open_overlay_row();
    }, [edit_session_id, release_open_overlay_row]);

    // Unmount (a generation/sheet remount, or the webview closing). The loader's
    // own unmount clears its pins as well, so this is the belt to that braces —
    // kept because the two are separate objects and only this one knows the ref.
    useEffect(() => release_open_overlay_row, [release_open_overlay_row]);

    // Read the value + location of an open Glide overlay editor. Glide owns the
    // overlay (our hook's editing_cell stays null), so the location comes from the
    // selected cell and the live text from the portalled .gdg-clip-region input,
    // read as the cell text it stands for (`editor_cell_text`).
    const read_live_edit = useCallback((): LiveEdit | null => {
        const value = read_overlay_editor_value(document);
        if (value === null) return null;
        const loc = grid_selection_ref.current.current?.cell;
        if (!loc) return null;
        const [display_column, row] = loc;
        const captured = open_overlay_row_ref.current;
        const captured_matches = captured !== null
            && captured.display_cell[0] === display_column
            && captured.display_cell[1] === row;
        const source_column = captured_matches
            ? captured.source_column
            : source_column_for_display(display_column);
        if (source_column === undefined) {
            const target = captured_matches && captured.pending_column !== undefined
                ? captured.pending_column
                : pending_column_overlay_target_ref.current(display_column, row);
            if (target === undefined) return null;
            const cell = pending_columns_by_id.get(target.pendingColumnId)?.cells[target.rowKey];
            const original = pending_column_cell_edit_text(cell);
            return {
                kind: 'pendingColumn',
                equalsIntent: equals_at(loc) ?? literal_equals_intent(undefined, cell),
                pendingColumnId: target.pendingColumnId,
                rowKey: target.rowKey,
                value: editor_cell_text(value, original),
                original,
            };
        }
        const projected_row = pending_projection.row_at(row);
        if (
            projected_row?.kind === 'pending'
            || projected_row?.kind === 'replacement'
        ) {
            const rendered = pending_rendered_rows
                .get(projected_row.row.id)?.[source_column];
            let original = rendered === null || rendered === undefined
                ? ''
                : cell_edit_text(rendered, edit_syntax);
            if (rendered?.formula !== undefined) {
                original = formula_text_for(
                    rendered.formula,
                    projected_row.row.cells[source_column]?.formulaAnchors,
                    projected_row.row.cells[source_column]?.valueEditOrder ?? 0,
                );
            }
            return {
                kind: 'pending',
                pendingRowId: projected_row.row.id,
                sourceColumn: source_column,
                equalsIntent: equals_at(loc) ?? literal_equals_intent(rendered),
                value: editor_cell_text(value, original),
                original,
            };
        }
        // The `key` is a durable edit key, so it must be fully source-keyed: the
        // save collectors (collect_save_payload) merge it
        // straight into the source-keyed dirty map, and a display-keyed LiveEdit
        // would poison them. Falls back to the identity captured when this overlay
        // opened, so an editor whose page left mid-edit still reaches the save
        // rather than being silently dropped (see commit_source_row).
        const source_row = captured_matches
            ? captured.source_row
            : commit_source_row(row);
        if (source_row === undefined) return null;
        // `original` is what the editor *opened with*, so cleanliness is a
        // comparison in the editor's own space. On a markdown sheet that is
        // the cell's markup (mirroring get_cell_content's `edit_value`), not
        // the plain raw text — comparing "**x**" against "x" would mark an
        // untouched bold cell as uncommitted the moment its editor opened.
        const key = cell_key(source_row, source_column);
        let original: string;
        const dirty = edit_syntax === 'markdown' ? shown_entry(store.get(key), source_digest_ref.current) : store.get(key);
        const cell = dirty !== undefined || edit_syntax === 'plain' ? undefined
            : get_cell_for_source_ref.current(source_row, source_column);
        if (dirty) {
            original = dirty_value_edit_text(dirty, edit_syntax);
            if (xlsx_edit_writes_formula(dirty.value, dirty.valueRuns?.runs)) {
                original = formula_text_for(original, dirty.formulaAnchors, dirty.valueEditOrder ?? 0);
            }
        } else if (edit_syntax === 'markdown') {
            original = cell?.formula !== undefined
                ? formula_text_for(cell.formula, undefined)
                : cell
                    ? cell_edit_text(cell, edit_syntax)
                : get_cell_raw(source_row, source_column) ?? '';
        } else {
            original = get_cell_raw(source_row, source_column) ?? '';
        }
        return {
            kind: 'source', key, value: editor_cell_text(value, original), original,
            equalsIntent: equals_at(loc) ?? literal_equals_intent(cell, dirty),
        };
    }, [
        equals_at,
        commit_source_row,
        edit_syntax,
        formula_text_for,
        get_cell_raw,
        pending_projection,
        pending_rendered_rows,
        pending_column_cell_edit_text,
        pending_columns_by_id,
        sheet_index,
        source_column_for_display,
        store,
    ]);

    // The tracking editor wrapper (provide_editor) refreshes live_uncommitted on
    // open and on every keystroke and clears it on close, so the editing-status
    // effect re-runs whenever the live editor's cleanliness changes — App reacts
    // to that instead of polling.
    const read_live_edit_ref = useRef(read_live_edit);
    read_live_edit_ref.current = read_live_edit;
    const refresh_live_uncommitted = useCallback(() => {
        const live = read_live_edit_ref.current();
        set_live_uncommitted(!!live && live_edit_changed(live));
    }, []);

    /**
     * Write typed text into Pending Column cells as one history action: a
     * `columnLayout` arm whose layout is unchanged. A committed formula is
     * anchored like any other (`committed_formula_fields`); CSV and TSV values
     * are text and never anchored.
     */
    const plan_pending_column_text = useCallback((
        edits: readonly PendingColumnTextEdit[],
        before: PendingStructuralChanges,
    ): ReturnType<typeof plan_pending_column_cells> | 'refused' => {
        const gesture_order = issue_value_edit_order();
        const planned: PendingColumnCellEdit[] = [];
        for (const edit of edits) {
            const parsed = parse_committed_edit(edit.text, edit_syntax, edit.literal, edit.equalsIntent);
            const existing = before.pendingColumns
                ?.find((column) => column.id === edit.pendingColumnId)?.cells[edit.rowKey];
            const formula_fields = commit_formula_fields(
                parsed.text,
                edit_syntax === 'markdown' && xlsx_edit_writes_formula(parsed.text, parsed.rich?.runs),
            );
            if (formula_fields.kind === 'refused') {
                refuse_formula(formula_fields.reason);
                return 'refused';
            }
            planned.push({
                pendingColumnId: edit.pendingColumnId,
                rowKey: edit.rowKey,
                cell: parsed.text === '' && parsed.rich === undefined && existing?.link == null
                    ? undefined
                    : {
                        value: parsed.text,
                        ...(parsed.rich === undefined ? {} : { valueRuns: parsed.rich }),
                        ...(existing?.link === undefined ? {} : { link: existing.link }),
                        valueEditOrder: gesture_order,
                        ...committed_formula_cell_fields(formula_fields),
                    },
            });
        }
        return plan_pending_column_cells(before, structure_context.worksheet, planned);
    }, [
        commit_formula_fields,
        edit_syntax,
        issue_value_edit_order,
        refuse_formula,
        structure_context.worksheet,
    ]);
    const commit_pending_column_cells = useCallback((
        edits: readonly PendingColumnTextEdit[],
        label: string,
    ): boolean => {
        if (refuse_waiting_paste_rows(edits.map((edit) => pending_row_of_key(edit.rowKey)))) return false;
        const before = pending_store.snapshot();
        const plan = plan_pending_column_text(edits, before);
        if (plan === 'refused') return false;
        if (plan === undefined) return true;
        const refusal_before = envelope_refusal_sequence_ref.current;
        const staged = pending_store.stage_replace(edit_session_id, before, plan.next);
        if (staged === undefined) {
            if (envelope_refusal_sequence_ref.current !== refusal_before) show_pending_size_warning();
            return false;
        }
        const transaction: StagedMutation[] = [staged];
        if (history_capture !== undefined) {
            transaction.push(history_capture.history.stage_record({ label, changes: [plan.change] }));
        }
        return commit_staged_transaction(transaction);
    }, [
        edit_session_id,
        history_capture,
        pending_store,
        plan_pending_column_text,
        show_pending_size_warning,
    ]);

    const planned_live_height_ref = useRef<(
        live: LiveEdit,
    ) => { readonly displayRow: number; readonly height: number } | undefined>(() => undefined);
    const grow_committed_source_live_ref = useRef<(live: LiveEdit) => void>(() => {});

    const commit_live_value = useCallback((live: LiveEdit): boolean => {
        const refusal_before = envelope_refusal_sequence_ref.current;
        const refused = (): false => {
            if (envelope_refusal_sequence_ref.current !== refusal_before) {
                show_pending_size_warning();
            }
            return false;
        };
        if (live.kind === 'source') {
            const [source_row, source_column] = live.key.split(':').map(Number);
            if (Number.isInteger(source_row) && Number.isInteger(source_column)) {
                const pending_before = pending_store.snapshot();
                const conflict_staging = pending_store.stage_clear_formula_conflicts(
                    edit_session_id,
                    [{
                        rowIdentity: { kind: 'source', sourceRow: source_row },
                        sourceColumn: source_column,
                    }],
                );
                const history_changes = conflict_staging === undefined
                    ? []
                    : pending_row_history_changes(
                        history_capture?.worksheet ?? {
                            sheetIndex: sheet_index,
                            ...(sheet_meta.name === undefined
                                ? {}
                                : { sheetName: sheet_meta.name }),
                            ...(sheet_meta.worksheetId === undefined
                                ? {}
                                : { worksheetId: sheet_meta.worksheetId }),
                        },
                        pending_before,
                        conflict_staging.next,
                    );
                if (commit_edit(
                    source_row,
                    source_column,
                    live.value,
                    live.original,
                    history_changes,
                    conflict_staging === undefined ? [] : [conflict_staging.mutation],
                    live.equalsIntent,
                )) {
                    grow_committed_source_live_ref.current(live);
                    return true;
                }
            }
            return refused();
        }
        if (live.kind === 'pendingColumn') {
            return commit_pending_column_cells([{
                pendingColumnId: live.pendingColumnId,
                rowKey: live.rowKey,
                text: live.value,
                equalsIntent: live.equalsIntent,
            }], 'Edit cell') || refused();
        }
        if (refuse_waiting_paste_rows([live.pendingRowId])) return false;
        const parsed = parse_cell_edit(live.value, edit_syntax, live.equalsIntent);
        const before = pending_store.snapshot();
        const current = stored_pending_rows(before).find(
            (row) => row.id === live.pendingRowId,
        )?.cells[live.sourceColumn];
        const formula_fields = commit_formula_fields(
            parsed.text,
            edit_syntax === 'markdown' && xlsx_edit_writes_formula(parsed.text, parsed.rich?.runs),
        );
        if (formula_fields.kind === 'refused') {
            refuse_formula(formula_fields.reason);
            return false;
        }
        const cell: PendingRowCell | undefined = parsed.text === ''
            && parsed.rich === undefined
            && current?.link === undefined
            && current?.movedFrom === undefined
            ? undefined
            : {
                value: parsed.text,
                ...(parsed.rich === undefined ? {} : { valueRuns: parsed.rich }),
                ...(current?.link === undefined ? {} : { link: current.link }),
                ...(current?.movedFrom === undefined ? {} : { movedFrom: without_move_content(current.movedFrom) }),
                valueEditOrder: issue_value_edit_order(),
                ...committed_formula_cell_fields(formula_fields),
            };
        const planned_height = planned_live_height_ref.current(live);
        const row_heights = planned_height === undefined
            ? new Map<string, number>()
            : new Map([[live.pendingRowId, planned_height.height]]);
        if (pending_store.set_cells(
            edit_session_id,
            [{
                pendingRowId: live.pendingRowId,
                sourceColumn: live.sourceColumn,
                cell,
            }],
            row_heights,
        )) {
            record_pending_row_gesture('Edit cell', before, pending_store.snapshot());
            return true;
        }
        return refused();
    }, [
        refuse_waiting_paste_rows,
        commit_edit,
        commit_formula_fields,
        commit_pending_column_cells,
        edit_session_id,
        edit_syntax,
        formula_reference_bases,
        history_capture,
        refuse_formula,
        issue_value_edit_order,
        pending_store,
        record_pending_row_gesture,
        sheet_index,
        sheet_meta.name,
        sheet_meta.worksheetId,
        show_pending_size_warning,
    ]);

    // Fold this sheet's live editor, then let App snapshot every dirty worksheet
    // and post one atomic workbook operation. GridShell never assembles a partial
    // operation: the registry and operation identity both live above this mount.
    const request_save = useCallback((): boolean => {
        if (edit_admission_is_fenced() || save_in_flight_ref.current || !edit_session_id) {
            return false;
        }
        // First, before either editor is folded into the store: a paste is
        // queued, and an admitted one waiting for its new rows would write
        // over the fold (or stop for it) after the Save took a snapshot
        // without its values. The Save is taken, and runs once every paste
        // queued has landed or stopped (`admit_paste`); presses meanwhile,
        // until it runs, ask for that one Save.
        // A press in the session the pending Save was asked for asks for
        // that Save; one in a later session (after a Discard) is its own,
        // and replaces it (App drops the earlier one, saying so). It waits
        // for every paste queued, including any queued after the Save was
        // asked for: more is saved then, never less.
        const pending_save = save_after_paste_ref.current;
        if (pending_save !== null && pending_save.session === edit_session_id) return true;
        const defer_for_paste = on_save_deferred_for_paste_ref.current;
        if (defer_for_paste !== undefined && (pending_save !== null || save_waits_for_paste())) {
            save_after_paste_ref.current = { session: edit_session_id, run: defer_for_paste() };
            return true;
        }
        // A press of Undo or Redo is waiting. The Save was asked for after it:
        // it would fold the open editor into an edit the press would then
        // undo, and move the saved boundary under a press made on the other
        // side of it. Refused, as the gate refuses it, but said: a hold can
        // last seconds, and a Save must not vanish. Nothing is folded. A Save
        // made before the press (one a paste deferred, run under the ticket
        // it took then) is admitted by `gestures_admitted`, as an edit is.
        if (gestures_admitted === undefined) {
            if (refused_for_history_press()) return false;
        } else if (!gestures_admitted()) {
            refused_for_history_press();
            return false;
        }
        // The hyperlink editor owns its draft state. Fold a valid draft into the
        // shared store before App snapshots every worksheet; an invalid draft
        // remains visible and blocks the save instead of being silently lost.
        if (
            hyperlink_dialog_ref.current
            && !hyperlink_dialog_ref.current.commit()
        ) return false;
        const live = read_live_edit();
        if (live && live_edit_changed(live)) {
            if (!commit_live_value(live)) return false;
        }
        const operation = on_save_request();
        if (
            !operation
            || operation.editSessionId !== edit_session_id
            || operation.saveRequestId.length === 0
        ) return false;
        grid_ref.current?.dismissOverlay();
        const worksheet = worksheet_payload(operation);
        saved_presentation_proposal_ref.current = {
            save_request_id: operation.saveRequestId,
            generation: loaded_generation_ref.current(),
        };
        save_operation_ref.current = operation;
        saved_edits_ref.current = worksheet ? { ...worksheet.edits } : {};
        saved_dirty_ref.current = worksheet ? { ...worksheet.dirtyEdits } : {};
        save_in_flight_ref.current = true;
        set_save_in_flight(true);
        set_live_uncommitted(false);
        if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
        }
        return true;
    }, [
        commit_live_value,
        edit_admission_is_fenced,
        edit_session_id,
        gestures_admitted,
        on_save_request,
        read_live_edit,
        refused_for_history_press,
        save_waits_for_paste,
        worksheet_payload,
    ]);

    /**
     * Grow a row to fit hard line breaks (Shift+Alt+Enter) in the text just committed to
     * it, and report whether it asked for a growth. Only ever grows: a row the user sized
     * larger by hand is left alone.
     *
     * Shared by *every* path that commits a cell value, which is the point of it being a
     * function rather than a branch inside `on_cells_edited`. There are two such paths and
     * only one of them is Glide's: App also folds an open multiline editor through
     * `commit_live_edit` when something is about to remount or re-project the grid — a
     * transform completing, a column-visibility change. That fold used to reach
     * `commit_edit` directly, so the text survived and the height did not, and the row
     * clipped its own content with nothing to explain why. It became reachable exactly
     * when this affordance stopped being gated on an unpermuted view, so the two belong to
     * the same change.
     *
     * Takes a *display* row deliberately, and resolves no source row even where the caller
     * has one to hand: `on_row_resize` speaks display intervals and the host owns the one
     * display→source mapper. The auto-grow comment in `on_cells_edited` has the full
     * version of that argument.
     */
    const structural_row_height = useCallback((row: number): number | undefined => {
        const projected = pending_projection.row_at(row);
        if (projected?.kind === 'pending' || projected?.kind === 'replacement') {
            const format = pending_template_formats.get(projected.row.formatTemplateId);
            return projected.row.viewerRowHeight
                ?? (format?.kind === 'xlsx'
                    ? format.viewerRowHeight
                        ?? (format.nativeRowHeight === undefined
                            ? undefined
                            : format.nativeRowHeight * 96 / 72)
                    : undefined);
        }
        if (projected?.kind === 'removal') {
            return projected.removal.savedRow.viewerRowHeight
                ?? (projected.removal.savedRow.format.kind === 'xlsx'
                    && projected.removal.savedRow.format.nativeRowHeight !== undefined
                    ? projected.removal.savedRow.format.nativeRowHeight * 96 / 72
                    : undefined);
        }
        return undefined;
    }, [pending_payload_revision, pending_projection, pending_template_formats]);
    const row_height_inputs = useMemo((): RowHeightInputs => ({
        projection: pending_projection,
        rowHeights: row_heights,
        layers: row_height_overlay,
        defaultHeight: default_row_height,
        structuralHeight: structural_row_height,
    }), [default_row_height, pending_projection, row_heights, row_height_overlay, structural_row_height]);
    const row_height_preview = useMemo((): RowHeightPreview | undefined => (
        row_resize_preview
            ? { row: row_resize_preview.row, rows: row_resize_preview.preview_rows, height: row_resize_preview.height }
            : undefined
    ), [row_resize_preview]);
    /**
     * A row's height as it is saved and fitted (`raw_row_height_of`): the
     * preview unless `include_preview` is false, an unsaved row's own height,
     * the layers, the stored height, the default.
     */
    const effective_row_height = useCallback((
        row: number,
        include_preview = true,
    ): number => raw_row_height_of(row_height_inputs, row_height_preview, row, include_preview), [
        row_height_inputs,
        row_height_preview,
    ]);

    const planned_auto_grow_height = useCallback((
        display_row: number,
        text: string,
        display_column?: number,
    ): number | undefined => {
        // A fast path, and said so rather than dressed up as the gate: probed by deleting
        // it, and nothing failed, because `natural_row_height` floors at the default so an
        // ordinary one-line value measures *exactly* the default and the comparison below
        // refuses it anyway. The pair is what makes "a single-line commit resizes nothing"
        // true, and that claim is pinned by removing both. Kept because it is the cheaper
        // of the two and because it says what this affordance is for: hard line breaks, not
        // text length.
        if (!has_line_break(text)) return undefined;
        // Clamped because this comparison is the loop guard. `lines * line_height +
        // padding` is unbounded in the number of hard newlines a cell holds, and the
        // height that gets stored is clamped — so an unclamped `needed` would stay
        // strictly greater than the stored height forever and re-post a resize on every
        // single edit commit to that row, each one a no-op the host now answers with a
        // delivery. Clamping makes the two sides of the comparison the same quantity.
        const needed = clamp_row_height(natural_row_height(
            text,
            line_height_for_font(font_size_px),
            undefined,
            default_row_height,
        ));
        // A vertical merge paints its content across every row of the block, so the
        // height that has to fit the text is the block's total, not the anchor row's.
        // Comparing (and growing) only the anchor would inflate a block that is
        // already tall enough. Merges are only supplied under an identity view, so
        // the display coordinates here index merge_index's source space directly;
        // with merges withheld the index is empty and this is the plain single row.
        const entry = display_column === undefined
            ? null
            : merge_index.is_anchor(display_row, display_column);
        let available = 0;
        const last_row = entry ? entry.endRow : display_row;
        for (let r = display_row; r <= last_row; r++) {
            available += effective_row_height(r, false);
        }
        // `<=`, so a row already at the needed height posts nothing. That is not a
        // micro-optimization: `natural_row_height` floors at the default, so an ordinary
        // one-line value measures *exactly* the default and a `<` here would post a resize
        // for every edit commit — which is a durable write and a delivery each time. It is
        // also the second half of the guard against the unbounded case above, where the
        // clamped `needed` and the stored height meet at the ceiling.
        if (needed <= available) return undefined;
        // Grow only the anchor row, by the block's deficit: the covered rows keep
        // their heights and the block's total lands exactly at `needed`.
        const anchor_height = effective_row_height(display_row, false);
        return clamp_row_height(anchor_height + (needed - available));
    }, [
        default_row_height,
        effective_row_height,
        font_size_px,
        merge_index,
    ]);
    const auto_grow_row_for_text = useCallback((
        display_row: number,
        text: string,
        display_column?: number,
    ): boolean => {
        const height = planned_auto_grow_height(display_row, text, display_column);
        if (height === undefined) return false;
        // Not a resize the person made: no step in undo history.
        apply_row_resize(
            [{ start: display_row, end: display_row }],
            height,
            'auto-grow',
        );
        return true;
    }, [
        apply_row_resize,
        planned_auto_grow_height,
    ]);
    planned_live_height_ref.current = (live) => {
        const active_cell = grid_selection_ref.current.current?.cell;
        if (active_cell === undefined) return undefined;
        const [display_column, display_row] = active_cell;
        const projected = pending_projection.row_at(display_row);
        if (live.kind === 'pendingColumn') return undefined;
        const same_cell = live.kind === 'pending'
            ? (projected?.kind === 'pending' || projected?.kind === 'replacement')
                && projected.row.id === live.pendingRowId
                && source_column_for_display(display_column) === live.sourceColumn
            : projected?.kind === 'source'
                && `${projected.identity?.sourceRow
                    ?? get_source_row(projected.sourceDisplayRow)}:${
                    source_column_for_display(display_column)}`
                    === live.key;
        if (!same_cell) return undefined;
        const height = planned_auto_grow_height(display_row, live.value, display_column);
        return height === undefined ? undefined : { displayRow: display_row, height };
    };
    grow_committed_source_live_ref.current = (live) => {
        const planned = planned_live_height_ref.current(live);
        if (planned === undefined) return;
        auto_grow_row_for_text(
            planned.displayRow,
            live.value,
            grid_selection_ref.current.current?.cell?.[0],
        );
    };

    const commit_live_edit_unfenced = useCallback((): boolean => {
        if (save_in_flight_ref.current) {
            grid_ref.current?.dismissOverlay();
            return true;
        }
        const live = read_live_edit();
        if (live && live_edit_changed(live)) {
            if (!commit_live_value(live)) return false;
        }
        set_live_uncommitted(false);
        // Folding and terminating are one lifecycle operation. Merely changing
        // provideEditor or the controlled selection can leave Glide's portalled
        // overlay mounted, which is how a cell from the newly selected sheet
        // appeared as a dialog after a highlight transition.
        grid_ref.current?.dismissOverlay();
        return true;
    }, [
        auto_grow_row_for_text,
        commit_live_value,
        read_live_edit,
        save_in_flight_ref,
    ]);

    /** Fenced, and the caller accepts a fence with no changed overlay behind it. */
    const dismiss_unchanged_under_fence = useCallback((options?: LiveEditFoldOptions): boolean => {
        if (options?.fenced_empty_ok !== true) return false;
        const live = read_live_edit();
        if (live && live_edit_changed(live)) return false;
        set_live_uncommitted(false);
        grid_ref.current?.dismissOverlay();
        return true;
    }, [read_live_edit]);

    const commit_live_edit = useCallback((options?: LiveEditFoldOptions): boolean => {
        if (edit_admission_is_fenced()) return dismiss_unchanged_under_fence(options);
        return commit_live_edit_unfenced();
    }, [commit_live_edit_unfenced, dismiss_unchanged_under_fence, edit_admission_is_fenced]);

    const commit_live_edit_at_close_barrier = useCallback((): boolean => {
        if (!edit_admission_is_fenced()) return false;
        if (close_barrier_folded_activation_ref.current === edit_activation_id) return true;
        close_barrier_folded_activation_ref.current = edit_activation_id;
        return commit_live_edit_unfenced();
    }, [commit_live_edit_unfenced, edit_activation_id, edit_admission_is_fenced]);

    const flush_live_edit = useCallback((options?: LiveEditFoldOptions): boolean => {
        if (edit_admission_is_fenced()) return dismiss_unchanged_under_fence(options);
        if (!commit_live_edit_unfenced()) return false;
        const snapshot = store.snapshot();
        post_pending_edits(
            snapshot.size > 0 ? Object.fromEntries(snapshot) : null,
        );
        return true;
    }, [
        commit_live_edit_unfenced,
        dismiss_unchanged_under_fence,
        edit_admission_is_fenced,
        post_pending_edits,
        store,
    ]);

    const has_uncommitted_changes = useCallback((): boolean => {
        if (store.size() > 0) return true;
        const live = read_live_edit();
        return !!live && live_edit_changed(live);
    }, [read_live_edit, store]);

    // Cmd/Ctrl+S saves while editing. The custom editor lets this bubble; here we
    // catch it at the window so it works whether or not an overlay is focused.
    // While App alone pauses edits (a header change, a window that must be
    // reopened) App says why nothing is saved; nothing is started from here,
    // even if the pause has just ended and this render has not caught up. A
    // press in that one tick is taken and says nothing; the next one saves.
    // While App adds the rows a paste appends (`append_in_flight`), the cells
    // are not editable, but the press is still a Save: `request_save` takes it
    // and runs it once the paste ends.
    useEffect(() => {
        if (!editable_cells && !edits_held_by_pause && !append_in_flight) return;
        const handler = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
                const paste_waits = save_waits_for_paste() || save_after_paste_ref.current !== null;
                if (!editable_cells && !edits_held_by_pause && !paste_waits) return;
                e.preventDefault();
                // A held key asks once: its repeats would stack refusals.
                if (e.repeat) return;
                // A Save asked for during an Auto-fit Rows scan ends the scan,
                // as one from the toolbar does: what it measured may not hold.
                row_fit_scan_ref.current?.cancel();
                if (editable_cells || paste_waits) request_save();
                else on_save_paused?.();
            }
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [append_in_flight, editable_cells, edits_held_by_pause, on_save_paused, request_save, save_waits_for_paste]);

    const guarded_clear_dirty = useCallback(() => {
        if (edit_admission_is_fenced() || save_in_flight_ref.current) return;
        clear_dirty();
    }, [clear_dirty, edit_admission_is_fenced, save_in_flight_ref]);
    const guarded_discard_conflicted = useCallback(() => {
        if (edit_admission_is_fenced() || save_in_flight_ref.current) return;
        discard_conflicted();
    }, [discard_conflicted, edit_admission_is_fenced, save_in_flight_ref]);
    const guarded_discard_keys = useCallback((keys: readonly string[]) => {
        if (edit_admission_is_fenced() || save_in_flight_ref.current) return;
        if (keys.length === 0) return;
        // Host-named keys are already source-keyed, so they go straight into the
        // source-keyed store with no conversion — the payoff for having moved
        // durable identity to the source row first.
        clear_dirty_keys(new Set(keys));
    }, [clear_dirty_keys, edit_admission_is_fenced, save_in_flight_ref]);

    // Expose the imperative actions to App through the ref it provides.
    useEffect(() => {
        if (!editing_ref) return;
        editing_ref.current = {
            request_save,
            clear_dirty: guarded_clear_dirty,
            discard_conflicted: guarded_discard_conflicted,
            discard_keys: guarded_discard_keys,
            can_reveal_source_cell,
            reveal_source_cell,
            reveal_pending_row,
            remove_pending_rows,
            reveal_tail_removal,
            cancel_tail_removals,
            stop_edit_admission() {
                fenced_edit_activation_ref.current = edit_activation_id;
                set_fenced_edit_activation(edit_activation_id);
            },
            commit_live_edit,
            commit_live_edit_at_close_barrier,
            flush_live_edit,
            has_uncommitted_changes,
            present_saved,
            restore_saved,
            saved_refresh_ended,
            session_busy: () => session_requests_ref.current > 0
                || drag_holds_session_ref.current
                || overlay_intent_ref.current !== null
                || overlay_opening_ref.current
                || overlay_mounted_ref.current
                || session_surface_open_ref.current,
            typing_held: () => overlay_intent_ref.current !== null,
            typing_pending: () => overlay_intent_ref.current !== null
                || overlay_opening_ref.current,
            // A paste is in the first count from its event until Glide has
            // finished it (`admit_paste`), so no third count is kept.
            gesture_pending: () => session_requests_ref.current > 0
                || row_admissions_pending_ref.current > 0,
        };
        return () => {
            editing_ref.current = null;
        };
    }, [
        editing_ref,
        request_save,
        guarded_clear_dirty,
        guarded_discard_conflicted,
        guarded_discard_keys,
        can_reveal_source_cell,
        reveal_source_cell,
        reveal_pending_row,
        remove_pending_rows,
        reveal_tail_removal,
        cancel_tail_removals,
        edit_activation_id,
        commit_live_edit,
        commit_live_edit_at_close_barrier,
        flush_live_edit,
        has_uncommitted_changes,
        present_saved,
        restore_saved,
        saved_refresh_ended,
    ]);

    // --- Column auto-fit (canvas measureText over sampled loaded rows) ---------
    // Offscreen 2D context, created lazily. measureText returns CSS px, matching
    // the units column widths use, so no devicePixelRatio scaling is needed.
    const measure_ctx_ref = useRef<CanvasRenderingContext2D | null>(null);
    const font_family = theme.fontFamily ?? 'sans-serif';
    // Stabilize the per-render loader closure so the ref-population effect below
    // doesn't re-run every render.
    const sample_loaded_rows_ref = useRef(sample_loaded_rows);
    sample_loaded_rows_ref.current = sample_loaded_rows;

    /**
     * The height every row has, when they all have the same one: no row has
     * been resized, nothing is being dragged to a new height, and no row or
     * column change is pending that could carry a height of its own.
     *
     * Handed to Glide as a number instead of a function, which is the
     * difference between arithmetic and a walk. Given a function, Glide sums
     * it over every row on every render and walks it from the first row to the
     * viewport on every scroll event; on a 200,000-row file that walk was most
     * of each frame. Nearly every file a person opens is in this state, with or
     * without unsaved cell edits.
     */
    const uniform_row_height = useMemo((): number | undefined => {
        if (row_resize_preview) return undefined;
        // A layer with no rows paints none: it holds the place of a reset or
        // an undo among the layers (`row_height_order_marker`).
        if (row_height_overlay?.some((layer) => layer.rows.length > 0)) return undefined;
        if (has_pending_structural_changes(pending_rows)) return undefined;
        for (const row in row_heights) {
            if (Object.hasOwn(row_heights, row)) return undefined;
        }
        return default_row_height;
    }, [default_row_height, pending_rows, row_height_overlay, row_heights, row_resize_preview]);
    // Every row's drawn height as an index (`row-height-runs.ts`), rebuilt in
    // proportion to the stored heights, the layers, the projection's runs and
    // the unsaved rows, never to the rows. The stored heights under the layers
    // first, which page arrivals and edits leave alone.
    const source_display_runs = useMemo(
        () => source_display_height_runs(row_heights, row_height_overlay, default_row_height),
        [default_row_height, row_heights, row_height_overlay],
    );
    const base_row_height_index_ref = useRef<RowHeightIndex | null>(null);
    const base_row_height_index = useMemo((): RowHeightIndex => {
        const next = create_row_height_index(
            row_height_inputs.projection.rowCount,
            default_row_height,
            display_height_runs(row_height_inputs, source_display_runs),
        );
        // Heights do not depend on loaded pages: a rebuild that changes no
        // height keeps the previous index, so what the grid keys on it holds.
        const previous = base_row_height_index_ref.current;
        return previous !== null && same_row_heights(previous, next) ? previous : next;
    }, [default_row_height, row_height_inputs, source_display_runs]);
    // Recorded once React commits it, so a render it discards cannot leave an
    // index the grid never saw as the one to keep.
    useLayoutEffect(() => {
        base_row_height_index_ref.current = base_row_height_index;
    }, [base_row_height_index]);
    /** The grid's row heights: the index's, with the drag preview painted over them. */
    const get_row_height = useMemo(
        () => indexed_row_height(preview_row_height_index(base_row_height_index, row_height_preview)),
        [base_row_height_index, row_height_preview],
    );

    const get_cell_height = useCallback((row: number, display_column: number): number => {
        // Glide requests a merged block at its anchor coordinates, but paints it
        // across every covered row. Its effective height is therefore the sum of
        // the span, not merely the anchor row's height.
        const entry = merge_index.is_anchor(row, display_column);
        const last_row = entry?.endRow ?? row;
        const index = get_row_height.rowHeightIndex;
        return last_row === row ? index.height(row) : index.top(last_row + 1) - index.top(row);
    }, [get_row_height, merge_index]);

    const get_cell_width = useCallback((row: number, display_column: number): number => {
        // The renderer paints in logical canvas pixels. Hover bounds are scaled
        // client pixels (and include Glide's one-pixel hit-test border), so they
        // cannot be compared directly with canvas measureText widths. Sum the
        // same displayed-column widths the renderer uses, including a horizontal
        // merge's full span.
        const entry = merge_index.is_anchor(row, display_column);
        const last_column = entry?.endCol ?? display_column;
        let width = 0;
        for (let column = display_column; column <= last_column; column++) {
            const grid_column = columns[column];
            if (grid_column && 'width' in grid_column) width += grid_column.width;
        }
        return width;
    }, [columns, merge_index]);

    // Truncated-cell hover tooltip. Shown after a short dwell only when the
    // displayed value does not fit the painted cell (horizontal ellipsis or
    // vertical clip of wrapped / multiline text). Cleared on leave, scroll,
    // and unmount so a stale bubble never lingers over a moved cell.
    type CellTooltipState = {
        text: string;
        bounds: { x: number; y: number; width: number; height: number };
        left: number;
        top: number;
    };
    const [cell_tooltip, set_cell_tooltip] = useState<CellTooltipState | null>(null);
    // Whether the link-open modifier (Cmd on macOS, Ctrl elsewhere) is held.
    // Drives the linked-cell cursor: a plain click selects, so the pointer
    // cursor appears only while Ctrl/Cmd+click would actually open the link.
    // Reset on window blur — the keyup is lost when e.g. Cmd+Tab switches away.
    const [link_modifier_held, set_link_modifier_held] = useState(false);
    useEffect(() => {
        const update = (e: KeyboardEvent) => set_link_modifier_held(e.metaKey || e.ctrlKey);
        const reset = () => set_link_modifier_held(false);
        window.addEventListener('keydown', update);
        window.addEventListener('keyup', update);
        window.addEventListener('blur', reset);
        return () => {
            window.removeEventListener('keydown', update);
            window.removeEventListener('keyup', update);
            window.removeEventListener('blur', reset);
        };
    }, []);
    const cell_tooltip_timer_ref = useRef<number | null>(null);
    const cell_tooltip_el_ref = useRef<HTMLDivElement | null>(null);
    const cell_tooltip_key_ref = useRef<string | null>(null);
    const cell_tooltip_hover_ref = useRef<{
        displayColumn: number;
        row: number;
        bounds: { x: number; y: number; width: number; height: number };
    } | null>(null);

    const clear_cell_tooltip_timer = useCallback(() => {
        if (cell_tooltip_timer_ref.current !== null) {
            window.clearTimeout(cell_tooltip_timer_ref.current);
            cell_tooltip_timer_ref.current = null;
        }
    }, []);

    const hide_cell_tooltip = useCallback(() => {
        clear_cell_tooltip_timer();
        cell_tooltip_key_ref.current = null;
        cell_tooltip_hover_ref.current = null;
        set_cell_tooltip(null);
    }, [clear_cell_tooltip_timer]);
    hide_cell_tooltip_ref.current = hide_cell_tooltip;

    useEffect(() => () => {
        clear_cell_tooltip_timer();
    }, [clear_cell_tooltip_timer]);

    const ensure_measure_ctx = useCallback((): CanvasRenderingContext2D | null => {
        if (!measure_ctx_ref.current) {
            measure_ctx_ref.current = document
                .createElement('canvas')
                .getContext('2d');
        }
        return measure_ctx_ref.current;
    }, []);

    /** Displayed text for the tooltip / overflow check at a display cell. */
    const displayed_cell_text = useCallback(
        (display_column: number, row: number): string => {
            const source_column = source_column_for_display(display_column);
            if (source_column === undefined) return '';
            const projected_row = pending_projection.row_at(row);
            if (projected_row !== undefined && projected_row.kind !== 'source') {
                const rendered_row = projected_row.kind === 'removal'
                    ? removal_rendered_rows.get(projected_row.removal.sourceRow)
                    : pending_rendered_rows.get(projected_row.row.id);
                return displayed_text(rendered_row?.[source_column], show_formatting, undefined);
            }
            // Source-keyed dirty lookup. When the source row is unresolved there
            // can be no edit to show, so fall through to the persisted-cell path
            // below (which reads the same non-resident row and yields '').
            const source_display_row = projected_row?.kind === 'source'
                ? projected_row.sourceDisplayRow
                : row;
            const source_row = projected_row?.kind === 'source'
                ? projected_row.identity?.sourceRow
                : get_source_row(source_display_row);
            const key = source_row === undefined
                ? undefined
                : cell_key(source_row, source_column);
            // A pasted copy that no longer clones shows, and edits, as Save
            // writes it (`shown_entry`).
            const dirty = key === undefined ? undefined : edit_syntax === 'markdown'
                ? shown_entry(store.get(key), source_digest_ref.current)
                : store.get(key);

            // Merged blocks need no special case: the grid's hover hit-test
            // reports the anchor's coordinates for any covered cell, so this is
            // already the cell that holds the content.
            const cells = get_row(source_display_row);
            const cell = cells?.[source_column];
            const overlay = source_row === undefined || key === undefined
                ? undefined
                : value_overlay_for_cell(source_row, source_column, key, cell, dirty);
            return displayed_text(cell, show_formatting, overlay);
        },
        [
            get_row,
            get_source_row,
            pending_projection,
            pending_rendered_rows,
            pending_tail_removal_source_rows,
            removal_rendered_rows,
            show_formatting,
            source_column_for_display,
            store,
            value_overlay_for_cell,
        ],
    );

    const measure_line_width = useCallback(
        (line: string, bold: boolean, italic: boolean): number => {
            const ctx = ensure_measure_ctx();
            if (!ctx) return line.length * 7;
            ctx.font = canvas_font(
                show_formatting && bold,
                show_formatting && italic,
                font_family,
                font_size_px,
            );
            return ctx.measureText(line).width;
        },
        [ensure_measure_ctx, font_family, font_size_px, show_formatting],
    );

    const retained_rows = sheet_meta.sourceRowCount - pending_rows.tailRemovals.length;
    const moved_links = useMemo(() => replay_grid_links(
        store, cell_moves ?? [], sheet_index, retained_rows, get_cell_for_source_ref.current, sheet_meta.hyperlinkRanges,
    ), [store, cell_moves, sheet_index, retained_rows, version, sheet_meta.hyperlinkRanges]);

    /** The cell's *effective* hyperlink at display coordinates: a pending link
     *  edit if one exists, otherwise the loaded cell's own link. Everything
     *  link-aware (tooltip, Ctrl/Cmd+click, the menu items, the dialog's
     *  initial value) reads through here, so an uncommitted link edit behaves
     *  exactly like a saved one. Merged blocks arrive as anchor coordinates
     *  (Glide canonicalizes the hit), which is where the content — and the
     *  link — lives. */
    const cell_hyperlink = useCallback(
        (display_column: number, row: number): CellHyperlink | undefined => {
            const source_column = source_column_for_display(display_column);
            if (source_column === undefined) return undefined;
            const projected = pending_projection.row_at(row);
            if (projected?.kind === 'pending' || projected?.kind === 'replacement') {
                return visible_link(
                    projected.row.cells[source_column]?.link,
                    moved_links.get(cell_key(projected.intendedPhysicalRow, source_column)),
                );
            }
            if (projected?.kind === 'removal') {
                return projected.removal.savedRow.cells[source_column]?.link ?? undefined;
            }
            const source_display_row = projected?.kind === 'source'
                ? projected.sourceDisplayRow
                : row;
            const source_row = projected?.kind === 'source'
                ? projected.identity?.sourceRow
                    ?? get_source_row(source_display_row)
                : get_source_row(source_display_row);
            if (source_row !== undefined) {
                // `link: null` is a pending *clear* — a real answer, not a miss.
                const key = cell_key(source_row, source_column);
                return visible_link(
                    store.get(key)?.link, moved_links.get(key), get_row(source_display_row)?.[source_column]?.hyperlink,
                );
            }
            return get_row(source_display_row)?.[source_column]?.hyperlink;
        },
        [get_row, get_source_row, moved_links, pending_projection, source_column_for_display, store],
    );

    const font_flags_for_cell = useCallback(
        (display_column: number, row: number): { bold: boolean; italic: boolean } => {
            const source_column = source_column_for_display(display_column);
            if (source_column === undefined) return { bold: false, italic: false };
            const projected = pending_projection.row_at(row);
            if (projected?.kind === 'pending' || projected?.kind === 'replacement') {
                const format = pending_template_formats.get(projected.row.formatTemplateId);
                const flags = format?.kind === 'xlsx'
                    ? format.cellFontStyles?.[source_column]
                    : undefined;
                return { bold: !!flags?.bold, italic: !!flags?.italic };
            }
            if (projected?.kind === 'removal') {
                const format = projected.removal.savedRow.format;
                const flags = format.kind === 'xlsx'
                    ? format.cellFontStyles?.[source_column]
                    : undefined;
                return { bold: !!flags?.bold, italic: !!flags?.italic };
            }
            // Merged blocks arrive here as anchor coordinates (the grid's
            // hit-test snaps covered cells), which is where the content lives.
            const source_display_row = projected?.kind === 'source'
                ? projected.sourceDisplayRow
                : row;
            const cell = get_row(source_display_row)?.[source_column];
            return {
                bold: !!cell?.bold,
                italic: !!cell?.italic,
            };
        },
        [
            get_row,
            pending_projection,
            pending_template_formats,
            source_column_for_display,
        ],
    );

    const schedule_cell_tooltip = useCallback(
        (
            display_column: number,
            row: number,
            cell_bounds: { x: number; y: number; width: number; height: number },
        ) => {
            cell_tooltip_hover_ref.current = {
                displayColumn: display_column,
                row,
                bounds: cell_bounds,
            };
            // Deliberately a **display**-space key, unlike the dirty-map keys: this
            // is a hover-dedup cache for the cell the pointer is physically over,
            // not an edit identity. Keying it by source row would make two display
            // rows that share a source row dedup against each other and suppress
            // the second one's tooltip.
            const key = `${row}:${display_column}`;
            // Same cell still hovered — keep an already-visible tooltip, or let
            // the pending timer fire. Avoid restarting the dwell on every move.
            if (cell_tooltip_key_ref.current === key) return;

            clear_cell_tooltip_timer();
            cell_tooltip_key_ref.current = key;
            set_cell_tooltip(null);

            const text = displayed_cell_text(display_column, row);
            const link = cell_hyperlink(display_column, row);
            if (!text && !link) return;

            const source_column = source_column_for_display(display_column);
            const projected_row = pending_projection.row_at(row);
            const source_display_row = projected_row?.kind === 'source'
                ? projected_row.sourceDisplayRow
                : row;
            const source_row = projected_row?.kind === 'source'
                ? projected_row.identity?.sourceRow
                    ?? get_source_row(source_display_row)
                : get_source_row(source_display_row);
            const source_key = source_row !== undefined && source_column !== undefined
                ? cell_key(source_row, source_column)
                : undefined;
            const dirty = source_key === undefined ? undefined : store.get(source_key);
            const loaded = source_column === undefined
                ? null
                : get_row(source_display_row)?.[source_column] ?? null;
            // Hover bounds are client-space geometry. A fractional canvas scale
            // can make a default 24px row arrive as 24.5px, which must not turn
            // every single-line cell into a soft-wrapped cell. Read the same
            // logical (merge-aware) geometry used by build_grid_cell instead.
            const cell_height = get_cell_height(row, display_column);
            const cell_width = get_cell_width(row, display_column);
            const soft_wrap = auto_fit_active
                || cell_height > default_row_height;
            // Measure the same effective payload the grid paints. In particular,
            // a pending Markdown edit may introduce styled runs into a plain or
            // blank cell, and an empty dirty value must suppress persisted runs.
            const rich_data = rich_cell_display_data(
                loaded,
                show_formatting,
                font_size_px,
                source_row === undefined || source_column === undefined || source_key === undefined
                    ? undefined
                    : value_overlay_for_cell(
                        source_row,
                        source_column,
                        source_key,
                        loaded,
                        dirty,
                    ),
                soft_wrap,
                diff_colors,
            );

            let overflows: boolean;
            if (rich_data) {
                // Rich paint and hover measurement share both the run-aware
                // layout and the payload's effective wrapping decision.
                overflows = rich_text_overflows_cell(
                    rich_data.lines,
                    cell_width,
                    (segment, style) => measure_line_width(
                        segment,
                        style?.bold ?? false,
                        style?.italic ?? false,
                    ),
                    {
                        cell_height,
                        line_height: line_height_for_font(font_size_px),
                        wrapping: rich_data.allow_wrapping === true,
                    },
                );
            } else {
                const flags = font_flags_for_cell(display_column, row);
                // Use the same wrapping rule as build_grid_cell. `cell_bounds` is
                // client-space positioning only; logical height also includes a
                // vertical merge's rows without inheriting canvas scale noise.
                const wrapping = cell_allows_wrapping(text, soft_wrap);
                overflows = text !== '' && text_overflows_cell(
                    text,
                    cell_width,
                    (line) => measure_line_width(line, flags.bold, flags.italic),
                    {
                        cell_height,
                        line_height: line_height_for_font(font_size_px),
                        wrapping,
                    },
                );
            }
            const content = cell_tooltip_content(
                text,
                overflows,
                link,
                link_open_hint(browserIsOSX.value),
            );
            if (content === null) return;

            const clamped = clamp_tooltip_text(content);
            cell_tooltip_timer_ref.current = window.setTimeout(() => {
                cell_tooltip_timer_ref.current = null;
                // Drop if the pointer left this cell during the dwell.
                if (cell_tooltip_key_ref.current !== key) return;
                // Initial placement uses an estimated size; layout effect below
                // re-centers once the real tooltip box is measured.
                const estimated = {
                    width: Math.min(360, Math.max(80, clamped.length * 7)),
                    height: 28 + (count_lines(clamped) - 1) * 16,
                };
                const pos = cell_tooltip_position(cell_bounds, estimated);
                set_cell_tooltip({
                    text: clamped,
                    bounds: cell_bounds,
                    left: pos.left,
                    top: pos.top,
                });
            }, CELL_TOOLTIP_SHOW_DELAY_MS);
        },
        [
            clear_cell_tooltip_timer,
            auto_fit_active,
            displayed_cell_text,
            font_flags_for_cell,
            font_size_px,
            measure_line_width,
            default_row_height,
            cell_hyperlink,
            get_row,
            get_source_row,
            get_cell_height,
            get_cell_width,
            show_formatting,
            diff_colors,
            source_column_for_display,
            store,
            value_overlay_for_cell,
        ],
    );

    const tooltip_formula_state_ref = useRef({
        formulaResults: formula_results,
        pendingImpact: pending_formula_impact,
        sourceResults: source_formula_results,
    });
    useEffect(() => {
        const previous = tooltip_formula_state_ref.current;
        tooltip_formula_state_ref.current = {
            formulaResults: formula_results,
            pendingImpact: pending_formula_impact,
            sourceResults: source_formula_results,
        };
        if (
            previous.formulaResults === formula_results
            && previous.pendingImpact === pending_formula_impact
            && previous.sourceResults === source_formula_results
        ) return;
        const hovered = cell_tooltip_hover_ref.current;
        if (!hovered) return;
        // Formula state can settle without another pointer event. Force the
        // hovered cell through the same display/overflow path so a pending or
        // visible tooltip cannot retain text the canvas has already replaced.
        cell_tooltip_key_ref.current = null;
        schedule_cell_tooltip(hovered.displayColumn, hovered.row, hovered.bounds);
    }, [
        formula_results,
        pending_formula_impact,
        schedule_cell_tooltip,
        source_formula_results,
    ]);

    const schedule_header_tooltip = useCallback((
        display_column: number,
        bounds: { x: number; y: number; width: number; height: number },
    ) => {
        cell_tooltip_hover_ref.current = null;
        const source_column = source_column_for_display(display_column);
        const text = source_column === undefined
            ? null
            : header_tooltip_text(
                source_column,
                sheet_meta.excelFirstRowHeader?.active === true,
                sheet_meta.columnDetails?.[source_column],
            );
        if (text === null) {
            hide_cell_tooltip();
            return;
        }
        // The text is part of the key, so details that change under a hovered
        // header (a refreshed snapshot) are shown rather than kept.
        const key = `header:${display_column}:${text}`;
        if (cell_tooltip_key_ref.current === key) return;

        clear_cell_tooltip_timer();
        cell_tooltip_key_ref.current = key;
        set_cell_tooltip(null);
        cell_tooltip_timer_ref.current = window.setTimeout(() => {
            cell_tooltip_timer_ref.current = null;
            if (cell_tooltip_key_ref.current !== key) return;
            const pos = cell_tooltip_position(bounds, header_tooltip_size(text));
            set_cell_tooltip({
                text,
                bounds,
                left: pos.left,
                top: pos.top,
            });
        }, CELL_TOOLTIP_SHOW_DELAY_MS);
    }, [
        clear_cell_tooltip_timer,
        hide_cell_tooltip,
        sheet_meta.columnDetails,
        sheet_meta.excelFirstRowHeader?.active,
        source_column_for_display,
    ]);

    // Re-measure the mounted tooltip and re-clamp into the viewport so long
    // multi-line content doesn't sit off-screen after the estimate.
    useLayoutEffect(() => {
        if (!cell_tooltip) return;
        const el = cell_tooltip_el_ref.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const pos = cell_tooltip_position(cell_tooltip.bounds, {
            width: rect.width,
            height: rect.height,
        });
        if (
            Math.abs(pos.left - cell_tooltip.left) > 0.5
            || Math.abs(pos.top - cell_tooltip.top) > 0.5
        ) {
            set_cell_tooltip({
                ...cell_tooltip,
                left: pos.left,
                top: pos.top,
            });
        }
    }, [cell_tooltip]);

    const compute_auto_fit = useCallback((): Record<number, number> | null => {
        if (!has_visible_columns) return null;
        if (!measure_ctx_ref.current) {
            measure_ctx_ref.current = document
                .createElement('canvas')
                .getContext('2d');
        }
        const ctx = measure_ctx_ref.current;
        if (!ctx) return null;
        const sample = sample_loaded_rows_ref.current(AUTO_FIT_SAMPLE_ROWS);
        // Pending Rows, inserted and appended, are never on a loaded page.
        const pending_display_rows = [...pending_display_row_by_physical.values()];
        if (sample.length === 0 && pending_display_rows.length === 0) return null;
        // Widths are keyed by source column; a Pending Column keeps its own.
        const fit_columns = visible_source_columns.filter(
            (column): column is number => column !== undefined,
        );
        const has_edits = store.size() > 0;
        const cells = sample.map(({ cells: row, source_row }) => {
            const visible_cells: Partial<Record<number, MeasurableCell | null>> = {};
            for (const source_column of fit_columns) {
                const loaded = row[source_column] ?? null;
                const measurable = measurable_from_rendered(loaded, show_formatting);
                visible_cells[source_column] = measurable;
                if (source_row === undefined) continue;
                // Output followers and what-if anchors can paint a
                // pending result without formula text or a local edit.
                const impact = pending_formula_impact_ref.current;
                const formula = loaded?.formula !== undefined || (impact?.size && impact.has(source_row, source_column));
                if (!formula && !has_edits) continue;
                const key = cell_key(source_row, source_column);
                const dirty = has_edits ? store.get(key) : undefined;
                if (!formula && dirty === undefined) continue;
                const overlay = value_overlay_for_cell(source_row, source_column, key, loaded, dirty);
                if (overlay === undefined) continue;
                // A cut's value paints in the number format and font the cut
                // moved with it, not the cell's own.
                const presented = edit_syntax === 'markdown'
                    ? moved_presentation_cell(
                        loaded,
                        shown_entry(dirty, source_digest_ref.current),
                        moved_away_ref.current.get(key),
                        source_digest_ref.current,
                    )
                    : loaded;
                const font = presented === loaded ? measurable : measurable_from_rendered(presented ?? null, show_formatting);
                // What the cell paints: an edit through its number format, or
                // a recalculated result after the value it replaces.
                visible_cells[source_column] = {
                    text: displayed_text(presented, show_formatting, { editable: false, ...overlay }),
                    bold: font?.bold ?? false,
                    italic: font?.italic ?? false,
                    ...(show_formatting && overlay.dirty_rich !== undefined ? { runs: overlay.dirty_rich.runs } : {}),
                };
            }
            return visible_cells;
        });
        // Their cells are in the Pending Changes, so each is measured as it
        // paints. A sheet with more Pending Rows than the loaded-row cap
        // measures every k-th, so neither band is skipped wholesale.
        const stride = Math.ceil(pending_display_rows.length / AUTO_FIT_SAMPLE_ROWS);
        for (let index = 0; index < pending_display_rows.length; index += stride) {
            const projected = pending_projection.row_at(pending_display_rows[index]);
            if (projected?.kind !== 'pending' && projected?.kind !== 'replacement') continue;
            const rendered = pending_rendered_rows.get(projected.row.id);
            if (rendered === undefined) continue;
            const visible_cells: Partial<Record<number, MeasurableCell | null>> = {};
            for (const source_column of fit_columns) {
                const rendered_cell = rendered[source_column];
                if (rendered_cell === undefined || rendered_cell === null) continue;
                const { runs, ...plain } = measurable_from_rendered(rendered_cell, show_formatting)!;
                const text = pending_row_painted_text(
                    rendered_cell,
                    projected.row.cells[source_column],
                    projected.intendedPhysicalRow,
                    source_column,
                );
                // A formula paints its result in the cell's font, without runs.
                visible_cells[source_column] = rendered_cell.formula === undefined && runs !== undefined
                    ? { ...plain, text, runs }
                    : { ...plain, text };
            }
            cells.push(visible_cells);
        }
        const measure = (cell: MeasurableCell): number => {
            ctx.font = canvas_font(
                cell.bold,
                cell.italic,
                font_family,
                font_size_px,
            );
            return ctx.measureText(cell.text).width;
        };
        return fit_column_widths(cells, fit_columns, measure);
    }, [
        has_visible_columns,
        show_formatting,
        edit_syntax,
        font_family,
        font_size_px,
        pending_display_row_by_physical,
        pending_projection,
        pending_rendered_rows,
        pending_row_painted_text,
        store,
        value_overlay_for_cell,
        visible_source_columns,
    ]);

    /**
     * Fitted widths for the visible Pending Columns. A Pending Column's cells
     * are all in the Pending Changes, not on loaded pages, so every stored
     * cell is measured, as the grid paints it.
     */
    const compute_pending_auto_fit = useCallback((): Record<string, number> => {
        const widths: Record<string, number> = {};
        if (!measure_ctx_ref.current) {
            measure_ctx_ref.current = document.createElement('canvas').getContext('2d');
        }
        const ctx = measure_ctx_ref.current;
        if (!ctx) return widths;
        const measure = (cell: MeasurableCell): number => {
            ctx.font = canvas_font(cell.bold, cell.italic, font_family, font_size_px);
            return ctx.measureText(cell.text).width;
        };
        for (const projected of projected_columns) {
            if (projected.identity.kind !== 'pending') continue;
            const column = pending_columns_by_id.get(projected.identity.pendingColumnId);
            if (column === undefined) continue;
            const cells: MeasurableCell[] = Object.entries(column.cells).map(([row_key, cell]) => {
                const runs = show_formatting
                    && !(edit_syntax === 'markdown' && xlsx_edit_writes_formula(cell.value, cell.valueRuns?.runs))
                    && cell.valueRuns?.runs !== undefined && cell.valueRuns.runs.length > 0
                    ? cell.valueRuns.runs
                    : undefined;
                return {
                    text: pending_column_cell_painted_text(column, row_key),
                    bold: false,
                    italic: false,
                    ...(runs === undefined ? {} : { runs }),
                };
            });
            widths[column.id] = fit_column_width(cells, measure);
        }
        return widths;
    }, [
        edit_syntax,
        font_family,
        font_size_px,
        pending_column_cell_painted_text,
        pending_columns_by_id,
        projected_columns,
        show_formatting,
    ]);
    useEffect(() => {
        if (!pending_auto_fit_ref) return;
        pending_auto_fit_ref.current = compute_pending_auto_fit;
        return () => {
            pending_auto_fit_ref.current = null;
        };
    }, [pending_auto_fit_ref, compute_pending_auto_fit]);

    useEffect(() => {
        if (!auto_fit_ref) return;
        auto_fit_ref.current = compute_auto_fit;
        return () => {
            auto_fit_ref.current = null;
        };
    }, [auto_fit_ref, compute_auto_fit]);

    useEffect(() => {
        if (version === 0 || !has_visible_columns) return;
        on_auto_fit_sample_change?.();
    }, [has_visible_columns, on_auto_fit_sample_change, version]);

    const get_highlight_background = useCallback((
        source_row: number,
        source_column: number,
    ): string | undefined => {
        const color = cell_highlights?.cells[cell_key(source_row, source_column)];
        return color ? highlight_rgba(color, high_contrast) : undefined;
    }, [cell_highlights, high_contrast]);

    /**
     * A Pending Column's cell: its value for the row's identity key, editable
     * on a live row, with the added tint (deleted on a Pending Row Removal)
     * under any highlight it carries. Undefined for a display column that is
     * not a Pending Column.
     */
    const pending_column_cell_content = useCallback(
        (display_column: number, row: number): GridCell | undefined => {
            const identity = projected_columns[display_column]?.identity;
            if (identity?.kind !== 'pending') return undefined;
            const column = pending_columns_by_id.get(identity.pendingColumnId);
            if (column === undefined) return undefined;
            const target = pending_column_row_target(row);
            const value_cell = target === undefined ? undefined : column.cells[target.key];
            const highlight = target === undefined ? undefined : column.highlights?.[target.key];
            const editable = editable_cells && target !== undefined && target.live;
            const shown = pending_column_cell_text(value_cell);
            // An `.xlsx` formula shows its calculated result, as a Pending Row
            // cell's does, and its rendered text in the editor; one that cannot
            // render for the current layouts shows its error and is read-only.
            const is_formula = value_cell !== undefined
                && edit_syntax === 'markdown'
                && xlsx_edit_writes_formula(value_cell.value, value_cell.valueRuns?.runs);
            const formula = is_formula
                ? formula_display_for(value_cell.value, value_cell.formulaAnchors, value_cell.valueEditOrder ?? 0)
                : undefined;
            const unrenderable = formula?.kind === 'unrenderable' ? formula : undefined;
            const result_key = !is_formula || target === undefined
                ? undefined
                : pending_column_result_key(
                    formula_anchor_workbook?.worksheets[sheet_index],
                    identity.pendingColumnId,
                    target.key,
                );
            // Both a result and a typed value show through the number format
            // the cell has once saved, as a source cell's do.
            const number_format = target === undefined ? undefined : pending_column_number_format(column, target.key);
            const formula_result = !is_formula
                ? undefined
                : unrenderable?.result ?? calculated_formula_display(
                    result_key === undefined ? undefined : formula_results_ref.current?.get(result_key),
                    show_formatting,
                    { numberFormat: number_format },
                );
            const cell_editable = editable && unrenderable === undefined;
            const overlay: CellEditOverlay = {
                editable: cell_editable,
                refused: editable_cells && !cell_editable,
                bg: highlight !== undefined
                    ? highlight_rgba(highlight, high_contrast)
                    : target?.live === false ? compare_row_bgs.deleted : compare_row_bgs.added,
                ...(cell_editable && edit_syntax === 'markdown'
                    ? { edit_value: pending_column_cell_edit_text(value_cell) }
                    : {}),
                ...(!is_formula
                    ? {}
                    : formula_result === undefined
                        ? { formula_result_pending: true as const }
                        : { formula_result }),
            };
            const runs = !is_formula && edit_syntax === 'markdown' ? value_cell?.valueRuns : undefined;
            const formatted = value_cell === undefined || is_formula
                ? shown
                : pending_column_value_display(value_cell, shown, number_format, edit_syntax === 'markdown');
            // A Pending Column cell has no worksheet identity to copy, but its
            // plain text is still literal, as Edit > Copy marks it.
            const copy_literal = edit_syntax !== 'markdown' || is_formula
                ? undefined
                : value_cell === undefined ? true : copied_literal(undefined, value_cell);
            const grid_cell = build_grid_cell(
                0,
                [{
                    raw: shown === '' ? null : shown,
                    formatted,
                    bold: false,
                    italic: false,
                    // A new formula has no value before its result, so the
                    // result paints alone, not as an edit of the formula text.
                    ...(is_formula ? { formula: shown, formulaResultPending: true as const } : {}),
                    ...(runs === undefined ? {} : { richText: runs }),
                }],
                show_formatting,
                overlay,
                font_size_px,
                auto_fit_active || get_cell_height(row, display_column) > default_row_height,
                link_modifier_held,
                diff_colors,
            );
            return copy_literal === undefined ? grid_cell : { ...grid_cell, copyLiteral: copy_literal };
        },
        [
            auto_fit_active,
            compare_row_bgs,
            default_row_height,
            diff_colors,
            edit_syntax,
            editable_cells,
            font_size_px,
            formula_text_for,
            get_cell_height,
            high_contrast,
            link_modifier_held,
            formula_anchor_workbook,
            formula_display_for,
            pending_column_cell_edit_text,
            pending_column_cell_text,
            pending_column_number_format,
            pending_column_row_target,
            pending_columns_by_id,
            sheet_index,
            projected_columns,
            show_formatting,
        ],
    );

    const get_cell_content = useCallback(
        (cell: Item, merge_paint = false): GridCell => {
            const [display_column, row] = cell;
            const source_column = source_column_for_display(display_column);
            if (source_column === undefined) {
                return pending_column_cell_content(display_column, row) ?? {
                    kind: GridCellKind.Text,
                    data: '',
                    displayData: '',
                    allowOverlay: false,
                };
            }
            // A Pending Column Removal stays in place, read-only, with the
            // deleted tint; a Moved Column keeps its values under the moved tint.
            const column_state = projected_columns[display_column]?.state;
            const column_removed = column_state === 'removed';
            const projected_row = pending_projection.row_at(row);
            if (projected_row !== undefined && projected_row.kind !== 'source') {
                const is_removal = projected_row.kind === 'removal';
                const pending_id = projected_row.kind === 'pending'
                    || projected_row.kind === 'replacement'
                    ? projected_row.row.id
                    : undefined;
                const rendered_row = projected_row.kind === 'removal'
                    ? removal_rendered_rows.get(projected_row.removal.sourceRow)
                    : pending_rendered_rows.get(projected_row.row.id);
                const rendered_cell = rendered_row?.[source_column];
                const replacement_base_cell = projected_row.kind === 'replacement'
                    ? removal_rendered_rows.get(
                        projected_row.removal.sourceRow,
                    )?.[source_column]
                    : undefined;
                const editable = editable_cells && !is_removal && !column_removed;
                const pending_highlight = projected_row.kind === 'pending'
                    || projected_row.kind === 'replacement'
                    ? projected_row.row.highlights?.[source_column]
                    : undefined;
                const pending_value_cell = projected_row.kind === 'pending'
                    || projected_row.kind === 'replacement'
                    ? projected_row.row.cells[source_column]
                    : undefined;
                const pending_formula_cell = pending_row_formula(
                    rendered_cell,
                    pending_value_cell,
                    projected_row.intendedPhysicalRow,
                    source_column,
                );
                const pending_formula = pending_formula_cell?.display.text;
                const pending_unrenderable = pending_formula_cell?.display.kind === 'unrenderable'
                    ? pending_formula_cell.display
                    : undefined;
                const pending_formula_result = pending_formula_cell?.result;
                // A formula that cannot render for the current layouts cannot be edited.
                const pending_editable = editable && pending_unrenderable === undefined;
                const overlay: CellEditOverlay = {
                    editable: pending_editable,
                    hyperlink: cell_hyperlink(display_column, row) ?? null,
                    refused: editable_cells
                        && (is_removal || column_removed || pending_unrenderable !== undefined),
                    bg: pending_highlight === undefined
                        ? is_removal || column_removed ? compare_row_bgs.deleted : compare_row_bgs.added
                        : highlight_rgba(pending_highlight, high_contrast),
                    ...(edit_syntax === 'markdown' && pending_editable && rendered_cell !== null
                        && rendered_cell !== undefined
                        ? {
                            edit_value: pending_formula
                                ?? cell_edit_text(rendered_cell, edit_syntax),
                        }
                        : {}),
                    ...(rendered_cell?.formula === undefined
                        ? {}
                        : pending_formula_result === undefined
                            ? { formula_result_pending: true as const }
                            : { formula_result: pending_formula_result }),
                    ...(is_removal ? { compare_deleted: true as const } : {}),
                    ...(diff_mode && projected_row.kind === 'replacement'
                        ? { diff_base: displayed_text(
                            replacement_base_cell ?? null,
                            show_formatting,
                            undefined,
                        ) }
                        : {}),
                };
                const grid_cell = build_grid_cell(
                    source_column,
                    rendered_row,
                    show_formatting,
                    overlay,
                    font_size_px,
                    // As for a loaded row: a toolbar fit's width ceiling can
                    // leave the value wider than its column.
                    auto_fit_active
                        || get_cell_height(row, display_column) > default_row_height,
                    link_modifier_held,
                    diff_colors,
                );
                return pending_id === undefined ? grid_cell : {
                    ...grid_cell,
                    clipboardData: {
                        source: clipboard_source,
                        location: [source_column, projected_row.intendedPhysicalRow],
                        gridLocation: [display_column, row],
                        projectionGeneration: mapping_generation,
                        rowIdentity: projected_row.identity,
                        ...(pending_formula === undefined
                            ? {}
                            : { formula: pending_formula }),
                        ...(edit_syntax !== 'markdown' || pending_formula !== undefined
                            ? {}
                            : pending_value_cell === undefined
                                ? { literal: true as const }
                                : (() => {
                                    const literal = copied_literal(undefined, pending_value_cell);
                                    return literal === undefined ? {} : { literal };
                                })()),
                    },
                };
            }
            // Resolve durable edit identity at overlay-open time, not at commit:
            // the one thing we must never do is accept typed text and then drop it
            // for want of a source row. No key ⇒ no dirty lookup, no conflict tint,
            // and no overlay.
            //
            // Deliberately does NOT call ensure_rows to fetch the missing page.
            // This is Glide's per-cell paint callback (every visible cell, every
            // frame) and ensure_rows *overwrites* the loader's `viewport`, so one
            // cell's coordinates would clobber the real visible range. It is also
            // unnecessary: `on_visible_region_changed` already requests exactly the
            // rows Glide paints, so the page is in flight, and the `version` dep
            // below repaints the cell — making it editable — once it lands.
            //
            // That does mean a real, if small, behavior change: a cell on a
            // not-yet-landed page is briefly non-editable where today it is
            // immediately editable. It self-heals within one host round-trip, and
            // the alternative (editable now, silently discard the edit later) is
            // not acceptable.
            // No merge resolution is needed for content identity: the vendored
            // grid redirects a merged block's paint (and its hit-tests) to the
            // anchor's coordinates, so
            // this callback answers for the cell it was actually asked about —
            // the anchor's own content, highlight, and dirty state cover the
            // whole block.
            const source_display_row = projected_row?.kind === 'source'
                ? projected_row.sourceDisplayRow
                : row;
            const loaded_row = get_row(source_display_row);
            // Glide also calls this reader for clipboard and editing. Only
            // the merge draw loop may see an evicted anchor's paint sample.
            const anchor = merge_paint && !loaded_row
                ? get_merge_anchor(source_display_row, source_column) : undefined;
            const source_row = anchor?.source_row ?? (projected_row?.kind === 'source'
                ? projected_row.identity?.sourceRow
                    ?? get_source_row(source_display_row)
                : get_source_row(source_display_row));
            const key = source_row === undefined
                ? undefined
                : cell_key(source_row, source_column);
            // A pasted copy that no longer clones shows, and edits, as Save
            // writes it (`shown_entry`).
            const dirty = key === undefined ? undefined : edit_syntax === 'markdown'
                ? shown_entry(store.get(key), source_digest_ref.current)
                : store.get(key);
            const highlight_bg = source_row === undefined
                ? undefined
                : get_highlight_background(source_row, source_column);
            // Tint + dirty text whenever an edit exists; open the overlay only while
            // cells accept edits and only where source identity resolved. A resident blank
            // cell stays editable so blanks can still be typed.
            // dirty read through the stable `store` handle and conflict through
            // conflicted_keys_ref — never through the subscribed dirty_cells — so
            // this closure's identity doesn't churn per edit; the targeted repaint
            // effect damages the cells whose tint actually changed.
            const pending_removal = source_row !== undefined
                && pending_tail_removal_source_rows.has(source_row);
            // A Pending Row Removal stays in place, read-only, with the deleted
            // tint; unlike a tail removal it shows its current values plainly,
            // and a cell highlight still wins over the tint.
            const layout_removal = column_removed || (source_row !== undefined
                && is_removed_source_row(source_row));
            // A Moved Row keeps its values and stays editable, with the moved
            // band tint under any cell highlight, edit, or compare tint.
            const layout_moved = !layout_removal && (column_state === 'moved' || (
                projected_row?.kind === 'source'
                && pending_projection.row_state(row) === 'moved'));
            const loaded_cell = anchor ? anchor.cell : loaded_row?.[source_column];
            // A formula that cannot render for the current layouts cannot be
            // edited; it shows `??` with the reason instead.
            const formula_unrenderable = source_row !== undefined
                && unrenderable_formula_for_cell(loaded_cell, dirty) !== undefined;
            // A row the host withheld for its weight is not editable: a
            // pending row layout knows its source row without its cells, as the
            // natural order does not. A row merely not loaded yet stays as it was.
            const row_withheld = source_row !== undefined && is_row_withheld(source_display_row);
            const editable = !anchor && cells_accept_edits && source_row !== undefined && !row_withheld
                && !pending_removal && !layout_removal && !formula_unrenderable;
            const value_overlay = source_row === undefined || key === undefined
                ? undefined
                : value_overlay_for_cell(
                    source_row,
                    source_column,
                    key,
                    loaded_cell,
                    dirty,
                );
            const dependent_formula_affected = dirty === undefined
                && value_overlay !== undefined;
            // On a markdown sheet the overlay editor must open with markup, not
            // the plain projection: a dirty cell re-opens showing its committed
            // runs, a clean cell its effective rich content. Only computed when
            // the cell can actually open an editor — this is Glide's per-cell
            // paint callback.
            // Not while merely armed: the text is read when the editor opens,
            // and by then the session is held and this runs again.
            let edit_value: string | undefined;
            if (edit_syntax === 'markdown' && editable && editable_cells) {
                if (dirty) {
                    edit_value = cached_markdown_edit_text(
                        dirty,
                        () => dirty_value_edit_text(dirty, edit_syntax),
                    );
                    if (xlsx_edit_writes_formula(dirty.value, dirty.valueRuns?.runs)) {
                        edit_value = formula_text_for(
                            edit_value,
                            dirty.formulaAnchors,
                            dirty.valueEditOrder ?? 0,
                        );
                    }
                } else {
                    const loaded = loaded_row?.[source_column];
                    if (loaded) {
                        edit_value = cached_markdown_edit_text(
                            loaded,
                            () => cell_edit_text(loaded, edit_syntax),
                        );
                        if (loaded.formula !== undefined) {
                            edit_value = formula_text_for(loaded.formula, undefined);
                        }
                    }
                }
            }
            // Read at paint time against the deadline, so no re-render is needed
            // to end it: the timer damages these cells and this returns false.
            const flash_bg = history_flash_covers(
                history_flash_ref.current,
                display_column,
                row,
                Date.now(),
            )
                ? history_flash_rgba(high_contrast)
                : undefined;
            // Git compare paint state: a whole-row band for added/deleted rows,
            // and a per-cell before/after via the same diff_base channel the
            // Diff toggle uses. Deleted rows carry the original content as the
            // row itself (see CompareDataSource.read_rows), struck through by
            // the `compare_deleted` overlay flag.
            const compare_status = git_compare
                ? anchor?.status ?? get_compare_status(source_display_row)
                : undefined;
            const compare_base = git_compare
                ? (show_formatting ? anchor?.base?.formatted : anchor?.base?.raw)
                    ?? get_compare_base(source_display_row, source_column, show_formatting)
                : undefined;
            const compare_bg = compare_status !== undefined
                ? compare_row_bgs[compare_status]
                : undefined;
            let overlay: CellEditOverlay | undefined;
            if (edit_armed && editable && !dirty && !highlight_bg && !flash_bg && !compare_bg
                && compare_base === undefined && !dependent_formula_affected && !layout_moved) {
                // Nothing to tint and nothing unsaved: the cell only has to
                // answer an editing gesture, which one shared object says.
                overlay = ARMED_CELL_OVERLAY;
            } else if (cells_accept_edits || dirty || dependent_formula_affected || highlight_bg || flash_bg
                || compare_bg || compare_base !== undefined || layout_removal || layout_moved) {
                overlay = {
                    editable,
                    ...(edit_value !== undefined ? { edit_value } : {}),
                    // `refused` is narrower than `!editable` on purpose: it means
                    // "editing is on here and we are refusing this cell", which is
                    // the only situation where Glide's paste path needs closing. A
                    // read-only sheet is not refusing anything — it never offered —
                    // and it does reach this branch, via highlight_bg, which is
                    // plain view state independent of the editing session.
                    refused: cells_accept_edits
                        && (source_row === undefined || pending_removal || layout_removal
                            || formula_unrenderable),
                    ...value_overlay,
                    ...(key === undefined || (dirty?.link === undefined && !moved_links.has(key))
                        ? {}
                        : { hyperlink: cell_hyperlink(display_column, row) ?? null }),
                    // Compare's before-text rides the Diff toggle's channel; no
                    // dirty_value, so the "after" side is the cell's own text.
                    ...(compare_base !== undefined ? { diff_base: compare_base } : {}),
                    // A deleted row's cells are the original content, struck
                    // through whole (there is no "after" side to diff against).
                    ...(compare_status === 'deleted' || pending_removal
                        ? { compare_deleted: true as const }
                        : {}),
                    // The flash outranks every persistent tint for its half
                    // second, so the region an undo changed is legible even where
                    // the cells are also dirty, conflicted, or highlighted — which
                    // after an undo of a cell edit they usually are. All of those
                    // come back when it expires; nothing about them is lost.
                    bg: flash_bg ?? (pending_removal
                        ? compare_row_bgs.deleted
                        : layout_removal
                        ? highlight_bg ?? compare_row_bgs.deleted
                        : dirty
                        ? key !== undefined && conflicted_keys_ref.current.has(key)
                            ? conflict_bg
                            : dirty_bg
                        : highlight_bg ?? compare_bg
                            ?? (layout_moved ? compare_row_bgs.moved : undefined)),
                };
            }
            if (anchor) {
                return build_merge_anchor_cell(
                    anchor.cell, show_formatting, overlay, font_size_px, diff_colors, git_compare,
                );
            }
            // A cut's value shows in the font the cut moved with it.
            const presented_cell = edit_syntax === 'markdown' && key !== undefined
                ? moved_presentation_cell(loaded_cell, dirty, moved_away_ref.current.get(key), source_digest_ref.current)
                : loaded_cell;
            const presented_row = presented_cell === loaded_cell || presented_cell == null || loaded_row === undefined
                ? loaded_row
                : Object.assign([...loaded_row], { [source_column]: presented_cell });
            const grid_cell = build_grid_cell(
                source_column,
                presented_row,
                show_formatting,
                overlay,
                font_size_px,
                // Cells taller than one default row get soft wrapping — including
                // vertical merges whose constituent rows remain at default height.
                // An active toolbar fit keeps wrapping too. It samples only loaded
                // rows and has a width ceiling, so fitting is never permission to
                // clip capped, unsampled, or subsequently edited text.
                auto_fit_active
                    || get_cell_height(row, display_column) > default_row_height,
                link_modifier_held,
                diff_colors,
            );
            // No cut or copy provenance for cells the host withheld.
            if (source_row === undefined || row_withheld) return grid_cell;
            // A link-only entry leaves the value, its formula and its kind
            // to the loaded cell, as the copied text does.
            const value_dirty = dirty !== undefined && dirty_entry_value_dimension_present(dirty)
                ? dirty
                : undefined;
            const dirty_formula_source = edit_syntax === 'markdown'
                && value_dirty !== undefined
                && xlsx_edit_writes_formula(value_dirty.value, value_dirty.valueRuns?.runs)
                ? value_dirty.value
                : undefined;
            const dirty_formula = dirty_formula_source === undefined
                ? undefined
                : formula_text_for(
                    dirty_formula_source,
                    value_dirty?.formulaAnchors,
                    value_dirty?.valueEditOrder ?? 0,
                );
            const loaded_formula = loaded_cell?.formula === undefined
                ? undefined
                : formula_text_for(loaded_cell.formula, undefined);
            const formula = dirty_formula ?? (
                value_dirty === undefined && edit_syntax === 'markdown'
                    ? loaded_formula
                    : undefined
            );
            return {
                ...grid_cell,
                clipboardData: {
                    source: clipboard_source,
                    location: [source_column, source_row],
                    gridLocation: [display_column, row],
                    projectionGeneration: mapping_generation,
                    rowIdentity: { kind: 'source', sourceRow: source_row },
                    ...(formula === undefined ? {} : { formula }),
                    ...(() => {
                        const literal = edit_syntax === 'markdown'
                            ? copied_literal(loaded_cell, value_dirty)
                            : undefined;
                        return literal === undefined ? {} : { literal };
                    })(),
                    // Resolved when a copy reads it, not on every paint.
                    ...(edit_syntax === 'markdown' && source_digest_ref.current !== undefined
                        ? {
                            get clone(): CopyClone | undefined {
                                return copy_clone_ref.current(store.snapshot(), source_row, source_column);
                            },
                        }
                        : {}),
                },
            };
        },
        // version: bumps when a page lands so the closure (and the redraw effect) refresh.
        [
            link_modifier_held,
            cell_hyperlink,
            moved_links,
            get_row,
            get_merge_anchor,
            is_row_withheld,
            show_formatting,
            version,
            git_compare,
            // `version` above also bumps when a compareDiff sidecar lands, so
            // freshly-diffed cells repaint through the same channel as pages.
            get_compare_status,
            get_compare_base,
            compare_row_bgs,
            pending_projection,
            pending_rendered_rows,
            removal_rendered_rows,
            is_removed_source_row,
            editable_cells,
            edit_armed,
            cells_accept_edits,
            edit_syntax,
            font_size_px,
            source_column_for_display,
            get_source_row,
            get_highlight_background,
            store,
            get_cell_height,
            auto_fit_active,
            default_row_height,
            // A theme switch re-derives the tints, so the callback must close
            // over the new ones (the full-region repaint effect below then
            // damages the cells already painted with the old ones).
            dirty_bg,
            conflict_bg,
            diff_colors,
            diff_mode,
            high_contrast,
            value_overlay_for_cell,
            clipboard_source,
            mapping_generation,
            formula_text_for,
            pending_row_formula,
            unrenderable_formula_for_cell,
            sheet_index,
            projected_columns,
            pending_column_cell_content,
        ],
    );

    /**
     * Whether pasted text is what Copy writes for this source cell, so the
     * paste puts back the value the cell already holds.
     *
     * Copy writes a cell's display text, and a paste reads it back as typed
     * text: `6/1/23` in a date cell, `50%`, a rounded `3.14` or a formula's
     * result would each replace the value it was copied from, as typing them
     * would. A cell that shows exactly the pasted text, with no pending
     * value edit (a pending link alone is not one), keeps its value. Formula text is a formula decision even when it
     * matches (see `formula_gesture`), so it still pastes.
     *
     * Asked only of a verified copy returning to the cell it was copied from
     * (`copiedFrom`). Other text that merely looks the same, such as `6` over
     * a formula showing 6 or `1.23` over a stored 1.2345, is a new value.
     */
    const pasted_copy_of_cell = useCallback(
        (source_row: number, source_column: number, text: string): boolean => {
            const key = cell_key(source_row, source_column);
            // A link-only entry leaves the value to the loaded cell, which
            // is what Copy wrote; an edited value is not.
            const entry = store.get(key);
            if (
                (entry !== undefined && dirty_entry_value_dimension_present(entry))
                || saved_edits_ref.current[key] !== undefined
            ) return false;
            if (edit_syntax === 'markdown' && xlsx_edit_writes_formula(text, undefined)) return false;
            const cell = get_cell_for_source_ref.current(source_row, source_column);
            return cell != null && copied_cell_text(cell, show_formatting) === text;
        },
        [edit_syntax, show_formatting, store],
    );

    /**
     * Every mutation Glide performs, as the batch it performed it in.
     *
     * Glide already assembles a paste, a fill, a multi-cell delete and a single
     * overlay commit each as one array, and `source` names which. Taking the
     * batch rather than `onCellEdited` per item is what makes a paste one
     * undoable gesture instead of a thousand, and one store publication instead
     * of a thousand.
     */
    const on_cells_edited = useCallback(
        (items: readonly EditListItem[], source: CellEditSource): boolean | 'refused' => {
            const gesture_items = items;
            /** Say the gesture is too large for the pending changes; a paste says how large. */
            const say_too_large = (message: string) => {
                if (source !== 'paste') {
                    host_bridge.postMessage({ type: 'showWarning', message });
                    return;
                }
                const moved = gesture_items.filter((item) => item.movedFrom !== undefined).length;
                host_bridge.postMessage({
                    type: 'showWarning',
                    message: native_paste_too_large_message(moved > 0 ? moved : gesture_items.length, moved > 0),
                });
            };
            // No session yet: acquire one and run the batch on the grant. A
            // delete is the batch that arrives this way; a paste waits for the
            // session before it is assembled (see `onPasteAdmission`), and an
            // overlay commit cannot precede the session its overlay opened on.
            if (!editable_cells_ref.current && edit_armed_ref.current && source !== 'edit') {
                if (items.length === 0) return 'refused';
                const armed_view = view_identity_ref.current;
                const ticket = take_gesture_ticket();
                void with_edit_session((granted) => {
                    // The coordinates are display coordinates, so they mean
                    // what they did only while the view has not moved.
                    const result = granted && view_identity_ref.current === armed_view
                        ? run_with_ticket(ticket, () => on_cells_edited_ref.current(items, source))
                        : 'refused';
                    if (result === 'refused') gesture_unrecorded(ticket);
                    notify_session_idle();
                });
                return 'refused';
            }
            // The admission gates are the batch's, applied once: past the close
            // barrier `post_pending_edits` refuses to publish, so an edit
            // committed after it would sit in the store and never reach the host.
            if (
                !editable_cells_ref.current
                || edit_admission_is_fenced()
                || save_in_flight_ref.current
            ) {
                // Refused while App alone pauses edits (a Delete on a selection
                // of whole rows reaches here with no cell for the key to name):
                // told why. A paste is told by Glide.
                if (source !== 'paste') say_edits_paused();
                return 'refused';
            }
            if (source === 'edit' && overlay_admission_revoked_ref.current) return 'refused';
            // Any edit but the waiting paste's own write leaves its new rows alone.
            if (paste_history_for(source) === null && refuse_waiting_paste_rows((function* () {
                for (const item of items) {
                    const identity = item.targetRowIdentity
                        ?? pending_projection_ref.current.row_at(item.location[1])?.identity;
                    yield identity?.kind === 'pending' ? identity.pendingRowId : undefined;
                }
            })())) return 'refused';
            const open_overlay = open_overlay_row_ref.current;
            if (
                source === 'edit'
                && open_overlay !== null
                && open_overlay.edit_session_id !== edit_session_id_ref.current
            ) return 'refused';
            // The replay reservation belongs here too, and BEFORE the auto-grow
            // below: `run_edit_gesture` drops a gesture that is not admitted, so a
            // row grown on the way past would persist a durable height for text
            // that never reached the store. `editable_cells` does not cover this —
            // it excludes a save and a highlight in flight, not a replay.
            if (gestures_admitted !== undefined && !gestures_admitted()) {
                // Refused because a press of Undo or Redo is waiting: said, as
                // a typed key is (a paste is told by Glide that it was not
                // applied, so it is not said twice).
                if (source !== 'paste') refused_for_history_press();
                return 'refused';
            }

            const stale_cut_identity = items.some((item) => [
                item.movedFromRowIdentity,
                item.targetRowIdentity,
            ].some((identity) => {
                if (identity === undefined) return false;
                const display = pending_projection.display_row_for_identity(identity);
                if (display === undefined) return true;
                const projected = pending_projection.row_at(display);
                if (identity.kind === 'pending') {
                    return !(
                        (projected?.kind === 'pending' || projected?.kind === 'replacement')
                        && projected.row.id === identity.pendingRowId
                    );
                }
                return projected?.kind !== 'source'
                    || projected.identity?.sourceRow !== identity.sourceRow;
            }));
            if (stale_cut_identity) {
                host_bridge.postMessage({
                    type: 'showWarning',
                    message: 'The cut source row no longer exists, so nothing was pasted.',
                });
                return 'refused';
            }
            // A cut moves cells by their physical place, which a layout change
            // is about to shift: the two are exclusive on one worksheet.
            if (
                items.some((item) => item.movedFrom !== undefined
                    || item.movedFromRowIdentity !== undefined)
                && has_live_layout_change(pending_store.snapshot())
            ) {
                host_bridge.postMessage({
                    type: 'showWarning',
                    message: `Save or undo the row and column changes on ${
                        sheet_meta.unnamedSingleSheet === true || !sheet_meta.name
                            ? 'this sheet'
                            : sheet_meta.name
                    } before moving cells there.`,
                });
                return 'refused';
            }

            // Pending Column cells belong to their column, keyed by row
            // identity. Alone they are one `columnLayout` action; beside
            // source or Pending Row cells they join that gesture's pending
            // arm below, so the whole gesture is one action, all or nothing.
            const item_text = (value: EditListItem['value']): string => (
                value.kind === GridCellKind.Text
                    ? value.data ?? ''
                    : value.kind === GridCellKind.Custom && is_rich_text_cell(value)
                        ? value.data.edit_value ?? ''
                        : ''
            );
            // A verified copy marked literal (including styled = text) is
            // committed as exactly that text, never read as markup or as a
            // formula (see literal_cell_edit).
            const literal_paste = (copied_from: EditListItem['copiedFrom']): true | 'string' | undefined => (
                edit_syntax === 'markdown' ? copied_from?.literal : undefined
            );
            // A copy of an earlier version of the file may name cells that
            // hold something else now: it pastes as the text the clipboard
            // holds, as text from another program does. Through this
            // window's own Saves that left its cells alone, it still clones,
            // in the file shown.
            let stale_copy = false;
            if (edit_syntax === 'markdown') {
                const digest = source_digest_ref.current;
                items = items.map((item) => {
                    const copied = item.copiedFrom?.clone;
                    if (copied === undefined || item.movedFrom !== undefined) return item;
                    if (copied.style !== undefined || copied.revision === digest) return item;
                    const chain = digest === undefined ? undefined : own_save_transitions?.chain(copied.revision, digest);
                    const cells = [
                        ...(copied.plain === true ? [] : [cell_key(copied.row, copied.col)]),
                        ...(copied.content === null ? [] : [cell_key(copied.content.row, copied.content.col)]),
                    ];
                    if (chain !== undefined && chain_leaves_cells(chain, sheet_index, cells)) {
                        return { ...item, copiedFrom: { ...item.copiedFrom, clone: { ...copied, revision: digest! } } };
                    }
                    stale_copy = true;
                    const text = copied.clipboard ?? item_text(item.value);
                    const { copiedFrom: _copied, ...outside } = item;
                    // The copy of a string cell stays that string, and text no
                    // formula can be that text, as at Save.
                    const string = copied.text === true && copied.parsed !== undefined;
                    return {
                        ...outside,
                        value: { kind: GridCellKind.Text, data: text, displayData: text, allowOverlay: true },
                        ...(string ? { copiedFrom: { literal: 'string' as const, keepsString: true as const } }
                            : clone_clipboard_text_literal(text) ? { copiedFrom: { literal: true as const } } : {}),
                    };
                });
            }
            const column_edits: PendingColumnTextEdit[] = [];
            const rest: EditListItem[] = [];
            for (const item of items) {
                const identity = projected_columns[item.location[0]]?.identity;
                if (identity?.kind !== 'pending' || item.targetSourceColumn !== undefined) {
                    rest.push(item);
                    continue;
                }
                // An overlay commit lands on the identity its editor opened
                // on, never on whatever row now occupies its display cell.
                const captured = source === 'edit'
                    && open_overlay?.pending_column !== undefined
                    && open_overlay.display_cell[0] === item.location[0]
                    && open_overlay.display_cell[1] === item.location[1]
                    ? open_overlay.pending_column
                    : undefined;
                const target = captured
                    ?? pending_column_overlay_target(item.location[0], item.location[1]);
                if (target === undefined) continue;
                column_edits.push({
                    pendingColumnId: target.pendingColumnId,
                    rowKey: target.rowKey,
                    text: item_text(item.value),
                    equalsIntent: source === 'edit' ? equals_at(item.location) : undefined,
                    ...(literal_paste(item.copiedFrom) === undefined ? {} : { literal: literal_paste(item.copiedFrom) }),
                });
            }
            // A paste that admitted rows below the sheet records them in the
            // same action, so it takes the combined path below.
            if (column_edits.length > 0 && rest.length === 0 && paste_history_for(source) === null) {
                return commit_pending_column_cells(
                    column_edits,
                    edit_history_label(source, column_edits.length),
                ) ? true : 'refused';
            }
            items = rest;

            const edits: CellValueEdit[] = [];
            const pending_before = pending_store.snapshot();
            const dirty_before = store.snapshot();
            // What a cut moves, read before the gesture lands so a block cut
            // moves every cell at once: the saved cell whose stored value it is,
            // and that value as the grid holds it (see `cut_move_origin`). Only
            // while the source still holds what was cut: if it changed between
            // Cut and Paste, the clipboard's text is what moves.
            let cut_removals: Map<string, number> | undefined;
            const moved_origin = (
                identity: RowIdentity | undefined,
                source: { row: number; col: number } | undefined,
                text: string,
            ): ReturnType<typeof cut_move_origin> => {
                // Only a workbook stores more than its text.
                if (source === undefined || edit_syntax !== 'markdown') return undefined;
                let origin: ReturnType<typeof cut_move_origin>;
                if (identity?.kind === 'pending') {
                    const cell = stored_pending_rows(pending_before)
                        .find((row) => row.id === identity.pendingRowId)?.cells[source.col];
                    const content = cell?.movedFrom?.content ?? null;
                    // A blank pending cell moves nothing.
                    origin = cell === undefined
                        || (content === null && cell.value === '' && cell.valueRuns === undefined) ? undefined : {
                        content,
                        ...(xlsx_edit_writes_formula(cell.value, cell.valueRuns?.runs) ? {} : {
                            parsed: {
                                text: cell.value,
                                ...(cell.valueRuns === undefined ? {} : { rich: cell.valueRuns }),
                            },
                        }),
                    };
                } else {
                    origin = cut_move_origin(
                        dirty_before,
                        {
                            source_row: source.row,
                            source_col: source.col,
                            ...(identity === undefined ? {} : { row_identity: identity }),
                        },
                        get_cell_for_source_ref.current,
                        edit_syntax,
                        cut_removals ??= cut_formatting_removals(dirty_before),
                    );
                }
                const lines = (value: string): string => value.replace(/\r\n?/g, '\n');
                // Text that isn't the source's moves as typed, with its formatting.
                // A clone's text is also what its copied cell showed.
                if (origin?.parsed !== undefined && lines(origin.parsed.text) !== lines(text)
                    && (origin.clone?.shown === undefined || origin.clone.content === null
                        || lines(origin.clone.shown) !== lines(text))) {
                    return origin.format === undefined ? undefined : {
                        content: null,
                        format: origin.format,
                        ...(origin.clone === undefined ? {} : { clone: without_clone_content(origin.clone) }),
                    };
                }
                return origin;
            };
            const pending_cell_edits: Array<{
                pendingRowId: string;
                sourceColumn: number;
                cell: PendingRowCell | undefined;
            }> = [];
            // A cut batch needs one shared explicit order on both its source
            // clears and destinations. Paste/fill formula intent needs an order
            // even when its text happens to equal the persisted formula: it was
            // still chosen after any earlier pending move. Overlay edits remain
            // lazy so closing an unchanged editor is a genuine no-op.
            const move_gesture = edit_syntax === 'markdown'
                && items.some((item) => item.movedFrom !== undefined
                    || item.movedFromRowIdentity !== undefined);
            const formula_gesture = edit_syntax === 'markdown'
                && source !== 'edit'
                && items.some(({ value, copiedFrom }) => (
                    literal_paste(copiedFrom) === undefined && xlsx_edit_writes_formula(item_text(value), undefined)
                ));
            const explicit_gesture_order = move_gesture || formula_gesture
                ? issue_value_edit_order()
                : undefined;
            let pending_gesture_order = explicit_gesture_order;
            // One order for the clones a paste of the app's own copy writes,
            // so a later cut onto those cells replaces their style.
            let clone_order: number | undefined;
            // The order a paste as values gives a formula its text reads as.
            let values_order: number | undefined;
            const pasted_as_values = new Map<CellValueEdit, CellValueEdit>();
            const cut_sources: { row: number; col: number }[] = [];
            // The file link travels via move provenance. Only the source's
            // unsaved override travels as an explicit link edit.
            const cut_link = (
                identity: RowIdentity | undefined,
                from: { row: number; col: number } | undefined,
            ): CellHyperlink | null | undefined => {
                if (from === undefined) return undefined;
                cut_sources.push(from);
                return identity?.kind === 'pending'
                    ? live_pending_row_by_id(identity.pendingRowId)?.cells[from.col]?.link
                    : dirty_before.get(cell_key(from.row, from.col))?.link;
            };
            const damaged: { cell: Item }[] = [];
            const grown_rows = new Set<number>();
            const growth_requests: Array<{
                row: number;
                text: string;
                displayColumn: number;
                arm: 'pending' | 'source';
                pendingRowId?: string;
            }> = [];
            // Rectangular gestures repeat each display row across every column
            // they cover, and resolving one costs a page-map lookup and a
            // temporary location object; a 10x100 paste would pay for ten rows a
            // thousand times. `null` is cached too — an unresolvable row is
            // unresolvable for the whole batch.
            const source_rows = new Map<number, number | null>();
            const resolve_source_row = (row: number): number | null => {
                const cached = source_rows.get(row);
                if (cached !== undefined) return cached;
                const resolved = commit_source_row(row) ?? null;
                source_rows.set(row, resolved);
                return resolved;
            };
            for (const {
                location,
                value,
                movedFrom,
                movedFromRowIdentity,
                targetRowIdentity,
                targetSourceColumn,
                copiedFrom,
            } of items) {
                const [display_column, row] = location;
                const target_display_row = targetRowIdentity === undefined
                    ? row
                    : pending_projection.display_row_for_identity(targetRowIdentity);
                // The batch-level identity check above makes this unreachable
                // for a cut. Keep the per-item refusal for malformed or future
                // callers so a stable identity never falls back to stale
                // numeric coordinates.
                if (target_display_row === undefined) continue;
                // A late finish from an overlay belongs to the source column it
                // opened on, even if a projection has since assigned its display
                // slot to another column. Paste/fill/delete are current gestures,
                // so they continue to resolve through the live projection.
                const captured = open_overlay;
                const captured_matches = source === 'edit'
                    && captured !== null
                    && captured.display_cell[0] === display_column
                    && captured.display_cell[1] === row;
                const source_column = captured_matches
                    ? captured.source_column
                    : targetSourceColumn ?? source_column_for_display(display_column);
                if (source_column === undefined) continue;
                const projected_row = pending_projection.row_at(target_display_row);
                if (projected_row?.kind === 'removal' && targetRowIdentity === undefined) continue;
                const stable_pending_row = targetRowIdentity?.kind === 'pending'
                    ? stored_pending_rows(pending_rows).find(
                        (candidate) => candidate.id === targetRowIdentity.pendingRowId,
                    )
                    : undefined;
                const pending_row = stable_pending_row ?? (
                    projected_row?.kind === 'pending' || projected_row?.kind === 'replacement'
                        ? projected_row.row
                        : undefined
                );
                if (targetRowIdentity?.kind === 'pending' && pending_row === undefined) continue;
                if (pending_row !== undefined) {
                    const text = item_text(value);
                    const existing = pending_row.cells[source_column];
                    pending_gesture_order ??= issue_value_edit_order();
                    const moved_source = movedFrom === undefined
                        ? undefined
                        : movedFromRowIdentity === undefined
                            ? { row: movedFrom[1], col: movedFrom[0] }
                            : (() => {
                                const display = pending_projection.display_row_for_identity(
                                    movedFromRowIdentity,
                                );
                                const projected = display === undefined
                                    ? undefined
                                    : pending_projection.row_at(display);
                                const physical = movedFromRowIdentity.kind === 'source'
                                    ? movedFromRowIdentity.sourceRow
                                    : projected?.kind === 'pending'
                                        || projected?.kind === 'replacement'
                                        ? projected.intendedPhysicalRow
                                        : undefined;
                                return physical === undefined ? undefined : {
                                    row: physical,
                                    col: movedFrom[0],
                                };
                            })();
                    const link = move_gesture ? cut_link(movedFromRowIdentity, moved_source) : existing?.link;
                    const origin = moved_origin(movedFromRowIdentity, moved_source, text);
                    const parsed = origin?.parsed
                        ?? parse_committed_edit(text, edit_syntax, literal_paste(copiedFrom),
                            source === 'edit' ? equals_at(location) : undefined);
                    const formula_fields = commit_formula_fields(
                        parsed.text,
                        xlsx_edit_writes_formula(parsed.text, parsed.rich?.runs),
                    );
                    if (formula_fields.kind === 'refused') {
                        refuse_formula(formula_fields.reason);
                        return 'refused';
                    }
                    const next: PendingRowCell | undefined = parsed.text === ''
                        && parsed.rich === undefined
                        && link === undefined
                        && moved_source === undefined
                        && existing?.movedFrom === undefined
                        // A stored value that shows as blank still moves.
                        && origin === undefined
                        ? undefined
                        : {
                            value: parsed.text,
                            ...(parsed.rich === undefined ? {} : { valueRuns: parsed.rich }),
                            ...(link === undefined ? {} : { link }),
                            valueEditOrder: pending_gesture_order,
                            ...committed_formula_cell_fields(formula_fields),
                            ...(moved_source === undefined
                                ? existing?.movedFrom === undefined
                                    ? {}
                                    // Written over: no longer the cut's stored value.
                                    : { movedFrom: without_move_content(existing.movedFrom) }
                                : {
                                movedFrom: {
                                    row: moved_source.row,
                                    col: moved_source.col,
                                    order: pending_gesture_order,
                                    // No origin: the moved value isn't a stored one (null, not a
                                    // pre-`content` move, which Save would try to recover).
                                    content: origin?.content ?? null,
                                    ...(movedFromRowIdentity === undefined ? {} : {
                                        rowIdentity: movedFromRowIdentity,
                                    }),
                                    ...(existing?.movedFrom === undefined ? {} : {
                                        previous: [
                                            ...(existing.movedFrom.previous ?? []),
                                            {
                                                sourceRow: existing.movedFrom.row,
                                                sourceCol: existing.movedFrom.col,
                                                destinationRow: projected_row?.kind === 'pending'
                                                    || projected_row?.kind === 'replacement'
                                                    ? projected_row.intendedPhysicalRow
                                                    : target_display_row,
                                                destinationCol: source_column,
                                                order: existing.movedFrom.order,
                                                ...(existing.movedFrom.rowIdentity === undefined
                                                    ? {}
                                                    : {
                                                        sourceRowIdentity:
                                                            existing.movedFrom.rowIdentity,
                                                    }),
                                                destinationRowIdentity: {
                                                    kind: 'pending' as const,
                                                    pendingRowId: pending_row.id,
                                                },
                                            },
                                        ],
                                    }),
                                },
                                }),
                        };
                    pending_cell_edits.push({
                        pendingRowId: pending_row.id,
                        sourceColumn: source_column,
                        cell: next,
                    });
                    growth_requests.push({
                        row: target_display_row,
                        text,
                        displayColumn: display_column,
                        arm: 'pending',
                        pendingRowId: pending_row.id,
                    });
                    damaged.push({ cell: [display_column, target_display_row] });
                    continue;
                }
                // Resolve source identity here as well as at overlay-open time.
                // get_cell_content's `editable` gate covers the overlay and
                // Glide's activation/delete paths, but Glide's paste path never
                // consults `allowOverlay` (see the `readonly` flag in
                // cell-renderer.ts), so this is the second of the two guards
                // keeping an unresolvable row from landing an edit under the
                // wrong key.
                //
                // Glide passes `overlay.cell` (the coordinates the editor opened
                // on) to onFinishEditing, so an exact late overlay finish uses the
                // captured row as well as the captured column. Other gestures use
                // current residency, with the capture only as an eviction fallback.
                const source_row = captured_matches
                    ? captured.source_row ?? null
                    : targetRowIdentity?.kind === 'source'
                        ? targetRowIdentity.sourceRow
                        : resolve_source_row(target_display_row);
                if (source_row === null) continue;
                // A Pending Row Removal is read-only. Glide's paste path does
                // not consult the cell's editability, so refuse it here too.
                if (is_removed_source_row_ref.current(source_row)) continue;
                const text = item_text(value);
                if (
                    source === 'paste'
                    && movedFrom === undefined
                    && copiedFrom?.cell?.rowIdentity.kind === 'source'
                    && copiedFrom.cell.rowIdentity.sourceRow === source_row
                    && copiedFrom.cell.sourceColumn === source_column
                    && pasted_copy_of_cell(source_row, source_column, text)
                ) continue;
                const explicitly_ordered = move_gesture
                    || (
                        formula_gesture
                        && xlsx_edit_writes_formula(text, undefined)
                    );
                // The app's own copy of a saved cell on this sheet pastes as
                // a clone of it, as Excel's paste does: its stored value and
                // its style, which Save writes as the file holds them, and its
                // value as the grid held it when copied. A cut moves instead.
                const copied_clone = edit_syntax === 'markdown' && movedFrom === undefined
                    && copiedFrom?.cell?.rowIdentity.kind === 'source'
                    ? copiedFrom.clone
                    : undefined;
                // One of an earlier version of the file pastes as text (above).
                const clone = copied_clone;
                const pasted: CellValueEdit = {
                    source_row,
                    source_col: source_column,
                    value: text,
                    ...(clone === undefined ? {} : {
                        clonedFrom: {
                            row: clone.row,
                            col: clone.col,
                            order: clone_order ??= issue_value_edit_order(),
                            revision: clone.revision,
                            format: clone.format,
                            ...(clone.plain === true ? { plain: true as const } : {}),
                            ...(clone.style === undefined ? {} : { style: clone.style }),
                            content: clone.content,
                            ...(clone.shown === undefined ? {} : { shown: clone.shown }),
                            // The clipboard's text, where it isn't the value
                            // written: what the paste is where it can't clone.
                            ...(clone.clipboard === undefined
                                || (clone.parsed !== undefined && clone.clipboard === clone.parsed.text)
                                ? {}
                                : { clip: clone.clipboard }),
                            ...(clone.parsed !== undefined && clone.text === true ? { string: true as const } : {}),
                        },
                        ...(clone.parsed === undefined ? {} : {
                            parsed: clone.parsed as ParsedCellEdit,
                        }),
                    }),
                    ...(clone?.parsed !== undefined && clone.text === true
                        ? { literal: 'string' as const }
                        : literal_paste(copiedFrom) === undefined ? {} : { literal: literal_paste(copiedFrom) }),
                    ...(copiedFrom?.keepsString === true ? { keepsString: true as const } : {}),
                    equalsIntent: source === 'edit' ? equals_at(location) : undefined,
                    ...(captured_matches && captured.opened_value !== undefined
                        ? { openedValue: captured.opened_value }
                        : {}),
                    ...(
                        explicit_gesture_order === undefined || !explicitly_ordered
                            ? {}
                            : { editOrder: explicit_gesture_order }
                    ),
                    ...(movedFrom === undefined ? (move_gesture ? { cutLink: {} } : {}) : (() => {
                        const moved_source_row = movedFromRowIdentity === undefined
                            ? movedFrom[1]
                            : movedFromRowIdentity.kind === 'source'
                                ? movedFromRowIdentity.sourceRow
                                : (() => {
                                    const display = pending_projection
                                        .display_row_for_identity(movedFromRowIdentity);
                                    const projected = display === undefined
                                        ? undefined
                                        : pending_projection.row_at(display);
                                    return projected?.kind === 'pending'
                                        || projected?.kind === 'replacement'
                                        ? projected.intendedPhysicalRow
                                        : movedFrom[1];
                                })();
                        const origin = moved_origin(
                            movedFromRowIdentity,
                            { row: moved_source_row, col: movedFrom[0] },
                            text,
                        );
                        return {
                            ...(move_gesture ? {
                                cutLink: { link: cut_link(movedFromRowIdentity, { row: moved_source_row, col: movedFrom[0] }) },
                            } : {}),
                            movedFrom: {
                                source_row: moved_source_row,
                                source_col: movedFrom[0],
                                ...(movedFromRowIdentity === undefined ? {} : {
                                    row_identity: movedFromRowIdentity,
                                }),
                                // No origin: the moved value isn't a stored one (null, not a
                                // pre-`content` move, which Save would try to recover).
                                content: origin?.content ?? null,
                                ...(origin?.format === undefined ? {} : { format: origin.format }),
                                ...(origin?.clone === undefined ? {} : { clone: origin.clone }),
                            },
                            ...(origin?.parsed === undefined ? {} : { parsed: origin.parsed }),
                        };
                    })()),
                };
                edits.push(pasted);
                if (clone !== undefined) {
                    // The same paste as values, for a paste too large to keep
                    // as clones: the clipboard's text, as text from another
                    // program pastes (see `clone_fallback_entry`).
                    const {
                        clonedFrom: _cloned, parsed: _parsed, literal: _literal, editOrder: _order, ...plain
                    } = pasted;
                    const clipboard = clone.clipboard ?? text;
                    pasted_as_values.set(pasted, {
                        ...plain,
                        value: clipboard,
                        // The copy of a string cell stays that string.
                        ...(clone.parsed !== undefined && clone.text === true
                            ? { literal: 'string' as const, keepsString: true as const }
                            : clone_clipboard_text_literal(clipboard)
                            ? { literal: true as const }
                            : xlsx_edit_writes_formula(clipboard, undefined)
                                ? { editOrder: values_order ??= explicit_gesture_order ?? issue_value_edit_order() }
                                : {}),
                    });
                }

                // Auto-grow the row to fit hard line breaks (Shift+Alt+Enter),
                // mirroring the old renderer. Only ever grows a row, never
                // shrinks a user-sized one; repaints the whole row at the new
                // height. The measurement and the resize live in
                // `auto_grow_row_for_text` because this is not the only path that
                // commits a value — see there.
                //
                // No longer gated on a `transformed` prop — which no longer
                // exists, having had no readers left once this was its last one.
                // It used to be, because a height was persisted under the display
                // row it was measured at, which under a permutation named some
                // other source row — durable corruption, so the whole affordance
                // was suppressed rather than risked. Now the height goes up as a
                // display interval and the host maps it through the permutation
                // it installed, so a permuted view is no different from an
                // unpermuted one; and `row_heights` is itself display-keyed, so
                // the comparison below is a like-for-like read at this row. This
                // site *could* resolve `source_row` (it did so just above, to key
                // the edit) and deliberately does not: one display→source mapper,
                // host-side, is the invariant the design rests on.
                growth_requests.push({
                    row: target_display_row,
                    text,
                    displayColumn: display_column,
                    arm: 'source',
                });
                damaged.push({ cell: [display_column, target_display_row] });
            }

            if (cut_sources.length > 0 && explicit_gesture_order !== undefined) {
                capture_cut_links(
                    store, explicit_gesture_order, cut_sources, moved_links, retained_rows, get_cell_for_source_ref.current, sheet_meta.hyperlinkRanges,
                );
            }
            const envelope_refusal_before = envelope_refusal_sequence_ref.current;
            let pending_changed = false;
            // Only the paste that appended the rows records them: any other
            // edit leaves them to it.
            const deferred_paste = paste_history_for(source);
            if (deferred_paste !== null) paste_appends_ref.current.delete(committing_paste_ref.current);
            const has_pending_arm = pending_cell_edits.length > 0
                || column_edits.length > 0
                || deferred_paste !== null;
            if (has_pending_arm && edits.length > 0 && !can_capture_edits(edits)) {
                if (deferred_paste !== null) {
                    const current = pending_store.snapshot();
                    const rollback = pending_store.stage_replace(
                        edit_session_id,
                        current,
                        deferred_paste.before,
                    );
                    if (rollback?.valid()) {
                        rollback.commit();
                        rollback.notify();
                    }
                }
                host_bridge.postMessage({
                    type: 'showWarning',
                    message: 'The paste target is no longer loaded, so nothing was changed.',
                });
                return 'refused' as const;
            }
            if (pending_cell_edits.length > 0) {
                const pending_row_heights = new Map<string, number>();
                for (const request of growth_requests) {
                    if (request.arm !== 'pending' || request.pendingRowId === undefined) continue;
                    const height = planned_auto_grow_height(
                        request.row,
                        request.text,
                        request.displayColumn,
                    );
                    if (height !== undefined) {
                        pending_row_heights.set(
                            request.pendingRowId,
                            Math.max(
                                pending_row_heights.get(request.pendingRowId) ?? 0,
                                height,
                            ),
                        );
                    }
                }
                pending_changed = pending_store.set_cells(
                    edit_session_id,
                    pending_cell_edits,
                    pending_row_heights,
                );
                if (pending_changed) {
                    for (const request of growth_requests) {
                        if (request.arm === 'pending'
                            && request.pendingRowId !== undefined
                            && pending_row_heights.has(request.pendingRowId)) {
                            grown_rows.add(request.row);
                        }
                    }
                }
                if (
                    !pending_changed
                    && envelope_refusal_sequence_ref.current !== envelope_refusal_before
                ) {
                    if (deferred_paste !== null) {
                        const current = pending_store.snapshot();
                        const rollback = pending_store.stage_replace(
                            edit_session_id,
                            current,
                            deferred_paste.before,
                        );
                        if (rollback?.valid()) {
                            rollback.commit();
                            rollback.notify();
                        }
                    }
                    say_too_large('The edit is too large to keep as pending changes.');
                    return 'refused' as const;
                }
                const admitted_rows_remain = deferred_paste !== null
                    && [...deferred_paste.rowIds].every((id) =>
                        pending_store.row_index(id) !== undefined);
                if (!pending_changed && deferred_paste !== null && !admitted_rows_remain) {
                    const current = pending_store.snapshot();
                    const rollback = pending_store.stage_replace(
                        edit_session_id,
                        current,
                        deferred_paste.before,
                    );
                    if (rollback?.valid()) {
                        rollback.commit();
                        rollback.notify();
                    }
                    host_bridge.postMessage({
                        type: 'showWarning',
                        message: 'The paste is too large to keep as pending changes.',
                    });
                    // Claim the batch without committing its source-cell arm;
                    // falling back to per-cell edits would violate all-or-nothing.
                    return 'refused' as const;
                }
            }
            // The gesture's Pending Column cells, applied after its Pending
            // Row cells and rolled back with them by every refusal below.
            let column_change: HistoryChange | undefined;
            if (column_edits.length > 0) {
                const roll_back = () => {
                    const rollback = pending_store.stage_replace(
                        edit_session_id,
                        pending_store.snapshot(),
                        deferred_paste?.before ?? pending_before,
                    );
                    if (rollback?.valid()) {
                        rollback.commit();
                        rollback.notify();
                    }
                };
                const plan = plan_pending_column_text(column_edits, pending_store.snapshot());
                if (plan === 'refused') {
                    roll_back();
                    return 'refused' as const;
                }
                if (plan !== undefined) {
                    const staged = pending_store.stage_replace(edit_session_id, pending_store.snapshot(), plan.next);
                    if (staged === undefined || !staged.valid()) {
                        roll_back();
                        host_bridge.postMessage({
                            type: 'showWarning',
                            message: 'The edit is too large to keep as pending changes.',
                        });
                        return 'refused' as const;
                    }
                    staged.commit();
                    staged.notify();
                    pending_changed = true;
                    column_change = plan.change;
                }
            }
            const label = edit_history_label(
                source,
                edits.length + pending_cell_edits.length + column_edits.length,
            );
            const pending_after_cells = pending_store.snapshot();
            const formula_conflict_staging = edits.length === 0
                ? undefined
                : pending_store.stage_clear_formula_conflicts(
                    edit_session_id,
                    edits.map((edit) => ({
                        rowIdentity: { kind: 'source' as const, sourceRow: edit.source_row },
                        sourceColumn: edit.source_col,
                    })),
                );
            const pending_after = formula_conflict_staging?.next ?? pending_after_cells;
            const pending_history_rows = deferred_paste === null
                ? [...new Set(pending_cell_edits.map((edit) => edit.pendingRowId))]
                    .flatMap((id) => {
                        const index = pending_store.row_index(id);
                        return index === undefined ? [] : [{ id, index }];
                    })
                : undefined;
            const structural_history_changes = pending_row_history_changes(
                history_capture?.worksheet ?? {
                    sheetIndex: sheet_index,
                    ...(sheet_meta.name === undefined
                        ? {}
                        : { sheetName: sheet_meta.name }),
                    ...(sheet_meta.worksheetId === undefined
                        ? {}
                        : { worksheetId: sheet_meta.worksheetId }),
                },
                deferred_paste?.before ?? pending_before,
                pending_after,
                pending_history_rows,
                column_change === undefined ? [] : [column_change],
            );
            const commit_source = (gesture: readonly CellValueEdit[]) => commit_edits_result(
                gesture,
                label,
                structural_history_changes,
                formula_conflict_staging === undefined
                    ? []
                    : [formula_conflict_staging.mutation],
            );
            const refusals_before_commit = envelope_refusal_sequence_ref.current;
            let source_result = edits.length > 0 ? commit_source(edits) : 'noop' as const;
            // Clones are larger than values: a paste whose clones would not
            // fit the pending changes is pasted as values instead, never
            // refused for them.
            let absorbed_refusals = 0;
            let pasted_values = false;
            if (source_result === 'refused' && pasted_as_values.size > 0
                && envelope_refusal_sequence_ref.current !== refusals_before_commit) {
                const refusals = envelope_refusal_sequence_ref.current - refusals_before_commit;
                const retried = commit_source(edits.map((edit) => pasted_as_values.get(edit) ?? edit));
                if (retried !== 'refused') {
                    source_result = retried;
                    absorbed_refusals = refusals;
                    pasted_values = true;
                }
            }
            const source_committed = source_result === 'committed';
            if (source_committed && stale_copy) {
                host_bridge.postMessage({ type: 'showWarning', message: STALE_COPY_PASTE_MESSAGE });
            }
            if (source_committed && pasted_values) {
                host_bridge.postMessage({ type: 'showWarning', message: LARGE_PASTE_VALUES_MESSAGE });
            }
            if (source_result === 'refused') {
                if (pending_changed || deferred_paste !== null) {
                    const rollback = pending_store.stage_replace(
                        edit_session_id,
                        pending_after_cells,
                        deferred_paste?.before ?? pending_before,
                    );
                    if (rollback?.valid()) {
                        rollback.commit();
                        rollback.notify();
                    }
                }
                // Refused for the pending changes' size: said so.
                if (envelope_refusal_sequence_ref.current !== envelope_refusal_before) {
                    say_too_large('The edit is too large to keep as pending changes.');
                } else {
                    host_bridge.postMessage({
                        type: 'showWarning',
                        message: 'The paste could not be applied completely, so nothing was changed.',
                    });
                }
                return 'refused' as const;
            }
            if (envelope_refusal_sequence_ref.current - absorbed_refusals !== envelope_refusal_before) {
                if (pending_changed || deferred_paste !== null) {
                    const current = pending_store.snapshot();
                    const rollback = pending_store.stage_replace(
                        edit_session_id,
                        current,
                        deferred_paste?.before ?? pending_before,
                    );
                    if (rollback?.valid()) {
                        rollback.commit();
                        rollback.notify();
                    }
                }
                say_too_large('The edit is too large to keep as pending changes.');
                return 'refused' as const;
            }
            if ((pending_changed || deferred_paste !== null) && source_result === 'noop') {
                if (column_change === undefined) {
                    record_pending_row_gesture(
                        label,
                        deferred_paste?.before ?? pending_before,
                        pending_after_cells,
                    );
                } else if (history_capture !== undefined) {
                    const record = history_capture.history.stage_record({
                        label,
                        changes: structural_history_changes,
                    });
                    commit_staged_transaction([record]);
                }
            }

            // Height is part of the gesture's commit, not an eager side effect of
            // assembling it. Apply growth only after the corresponding cell arm
            // survived envelope/history validation; every refusal above returns
            // before this point with both source and pending heights untouched.
            for (const request of growth_requests) {
                if (request.arm !== 'source' || !source_committed) continue;
                if (auto_grow_row_for_text(
                    request.row,
                    request.text,
                    request.displayColumn,
                )) grown_rows.add(request.row);
            }

            // A grown row repaints whole: its other columns are laid out at the
            // new height too. Its own cells' individual entries drop out first —
            // a row is repainted once, not once plus once per cell in it.
            if (grown_rows.size > 0) {
                const cell_damage = damaged.filter(({ cell }) => !grown_rows.has(cell[1]));
                damaged.length = 0;
                damaged.push(...cell_damage);
                for (const row of grown_rows) {
                    for (let column = 0; column < display_column_count; column++) {
                        damaged.push({ cell: [column, row] });
                    }
                }
            }
            if (damaged.length > 0) grid_ref.current?.updateCells(damaged);
            // Claim the batch, so Glide does not also replay it one cell at a
            // time through `onCellEdited`.
            return true;
        },
        [
            auto_grow_row_for_text,
            can_capture_edits,
            live_pending_row_by_id,
            moved_links,
            sheet_meta.hyperlinkRanges,
            retained_rows,
            commit_edits_result,
            commit_formula_fields,
            display_column_count,
            edit_admission_is_fenced,
            gestures_admitted,
            edit_session_id,
            editable_cells_ref,
            edit_session_id_ref,
            issue_value_edit_order,
            edit_syntax,
            history_capture,
            paste_history_for,
            refuse_waiting_paste_rows,
            pasted_copy_of_cell,
            pending_projection,
            pending_store,
            planned_auto_grow_height,
            record_pending_row_gesture,
            refuse_formula,
            sheet_index,
            sheet_meta.name,
            sheet_meta.unnamedSingleSheet,
            sheet_meta.worksheetId,
            source_column_for_display,
            commit_source_row,
            commit_pending_column_cells,
            pending_column_overlay_target,
            equals_at,
            plan_pending_column_text,
            projected_columns,
            save_in_flight_ref,
        ],
    );

    // The batch a gesture held for the session is replayed through, so it meets
    // the gates of the render that holds the session rather than the one that
    // was waiting for it.
    on_cells_edited_ref.current = on_cells_edited;

    // Tracking wrapper around the custom CSV editor: it makes the open overlay's
    // dirtiness observable (live_uncommitted) so App doesn't have to poll the DOM.
    // Refreshes on open and on every keystroke, clears on close. Memoized so its
    // identity is stable — Glide would otherwise remount (and unfocus) the editor
    // on each parent render.
    //
    // Its mount/unmount is also the "overlay opened / closed" hook, and the only
    // one available: Glide owns the overlay's lifetime and exposes no open
    // callback, and onFinishedEditing fires on close but not on open. So the same
    // effect that arms live_uncommitted captures this overlay's source-row identity
    // and pins its page, and the cleanup releases both — which is what makes the
    // pin release airtight for the ordinary close (Enter/Esc/click-away), a
    // selection move, and an unmount.
    const tracking_editor = useMemo(() => {
        function TrackingCsvCellEditor(props: CsvCellEditorProps): React.JSX.Element {
            const [history] = useState(() => new EditorRetypeHistory(props.initialValue !== undefined));
            useEffect(() => {
                overlay_opening_ref.current = false;
                // The keys held for this editor are in it, and it has focus.
                notify_held_typing_end();
                overlay_mounted_ref.current = true;
                capture_open_overlay_row();
                const opened = read_live_edit_ref.current();
                const selected = grid_selection_ref.current.current?.cell;
                if (opened?.equalsIntent === 'literal' && selected && edit_syntax === 'markdown') {
                    history.start(opened.value);
                    equals_session.current = { cell: selected, history };
                }
                const opened_value = opened?.original;
                if (
                    opened_value !== undefined
                    && open_overlay_row_ref.current !== null
                ) {
                    open_overlay_row_ref.current.opened_value = opened_value;
                }
                refresh_live_uncommitted();
                return () => {
                    // Ordering matters: on_cells_edited already ran by the time Glide
                    // tears the editor down (onFinishEditing commits, then clears the
                    // overlay), so releasing here cannot strip the capture out from
                    // under the commit that needs it.
                    release_open_overlay_row();
                    set_live_uncommitted(false);
                    // An editor closed without a change leaves the session
                    // holding nothing.
                    overlay_mounted_ref.current = false;
                    notify_session_idle();
                };
            }, []);
            // An Enter or Tab that closes the editor selects the next cell as
            // it closes, in a layout effect, so the selection renders in the
            // same task as the key. A selection set in a passive effect
            // renders in a later task, and a key typed fast enough (a barcode
            // scanner, a text expander, key repeat) would land first: the
            // grid would open its next editor on the cell just committed and
            // write over it.
            useLayoutEffect(() => () => {
                const target = pending_editor_navigation_ref.current;
                pending_editor_navigation_ref.current = null;
                closed_editor_target_ref.current = target;
                if (target) {
                    select_active_display_cell_ref.current(target);
                    focus_grid_ref.current();
                }
            }, []);
            const handle_change = (next: GridCell) => {
                if (save_in_flight_ref.current || edit_admission_is_fenced()) return;
                props.onChange(next);
                // Keep the live overlay in the renderer snapshot without turning
                // every keystroke into a host state write. A close/reload flush reads
                // this snapshot synchronously; ordinary edits publish on commit.
                refresh_live_uncommitted();
            };
            const handle_commit_navigation: NonNullable<
                CsvCellEditorProps['onCommitNavigation']
            > = (navigation) => {
                pending_editor_navigation_ref.current = null;
                const captured = open_overlay_row_ref.current;
                const current = captured?.display_cell
                    ?? grid_selection_ref.current.current?.cell;
                if (!current) return;
                // Resolve the merge-aware target before deciding whether the
                // traversal crossed the outer boundary. A merge anchor can be
                // the last reachable stop without occupying the literal edge.
                const target = move_sequential_cell(
                    current,
                    navigation,
                    row_count_ref.current,
                    display_column_count_ref.current,
                    (r, c) => merge_index_ref.current.is_covered(r, c),
                );
                const append_column = may_append_rows_ref.current
                    ? sequential_append_target_column(
                        current,
                        navigation,
                        row_count_ref.current,
                        display_column_count_ref.current,
                        target,
                    )
                    : undefined;
                if (append_column !== undefined) {
                    append_holding_keys_ref.current(navigation, append_column);
                    return;
                }
                pending_editor_navigation_ref.current = [target[0], target[1]];
            };
            const handle_finished: CsvCellEditorProps['onFinishedEditing'] = (
                next,
                movement,
            ) => {
                if (next === undefined) pending_editor_navigation_ref.current = null;
                const committed = props.onFinishedEditing(next, movement);
                if (committed === false) return false;
                if (next !== undefined) return true;
                // Escape retracts the speculative overlay projection after Glide
                // has closed it. Ordinary commits are published by the dirty-store
                // effect; a document unload does not unmount React effects and
                // therefore leaves the latest per-keystroke projection intact.
                queueMicrotask(() => {
                    const edits = Object.fromEntries(store.snapshot());
                    post_pending_edits(Object.keys(edits).length > 0 ? edits : null);
                });
                return true;
            };
            // Read once: the editor applies them only as it mounts.
            const [held_keys] = useState(() => opening_editor_keys_ref.current);
            return (
                <CsvCellEditor
                    {...props}
                    onChange={handle_change}
                    onFinishedEditing={handle_finished}
                    onCommitNavigation={handle_commit_navigation}
                    commitRef={open_editor_commit_ref}
                    heldKeys={held_keys}
                    retypeHistory={history}
                />
            );
        }
        return TrackingCsvCellEditor;
    }, [
        capture_open_overlay_row,
        edit_syntax,
        edit_admission_is_fenced,
        notify_session_idle,
        post_pending_edits,
        refresh_live_uncommitted,
        release_open_overlay_row,
        save_in_flight_ref,
        say_edits_paused,
        store,
    ]);

    // Custom overlay editor (Enter/Tab advance, Shift/Alt+Enter newline, Esc
    // cancel). Rich Markdown cells adapt through the same text editor so their
    // canvas renderer can remain active while editing.
    /**
     * The editor refuses to open on a formula that cannot render for the
     * current layouts (the cell is read-only); activating it says why.
     */
    const on_cell_activated = useCallback((cell: Item) => {
        if (!editable_cells) {
            if (edits_held_by_pause) on_edit_paused_gesture?.();
            return;
        }
        const [display_column, row] = cell;
        const source_column = source_column_for_display(display_column);
        if (source_column === undefined) return;
        const projected_row = pending_projection.row_at(row);
        let unrenderable: FormulaDisplay | undefined;
        if (projected_row?.kind === 'pending' || projected_row?.kind === 'replacement') {
            const rendered = pending_rendered_rows.get(projected_row.row.id)?.[source_column];
            unrenderable = rendered?.formula === undefined
                ? undefined
                : formula_display_for(
                    rendered.formula,
                    projected_row.row.cells[source_column]?.formulaAnchors,
                );
        } else if (projected_row === undefined || projected_row.kind === 'source') {
            const source_row = commit_source_row(row);
            if (source_row === undefined) return;
            const source_display_row = projected_row?.sourceDisplayRow ?? row;
            unrenderable = unrenderable_formula_for_cell(
                get_row(source_display_row)?.[source_column],
                store.get(cell_key(source_row, source_column)),
            );
        }
        if (unrenderable?.kind !== 'unrenderable') return;
        refuse_formula(`Table Viewer ${unrenderable.reason} while rows or columns are being inserted, `
            + 'deleted, or moved, so this formula can\'t be edited.');
    }, [
        commit_source_row,
        editable_cells,
        edits_held_by_pause,
        formula_display_for,
        get_row,
        on_edit_paused_gesture,
        pending_projection,
        pending_rendered_rows,
        refuse_formula,
        source_column_for_display,
        store,
        unrenderable_formula_for_cell,
    ]);

    // The edits held for a session are opened by a callback made before it
    // was granted, when on_cell_activated still refused every cell.
    const on_cell_activated_ref = useRef(on_cell_activated);
    on_cell_activated_ref.current = on_cell_activated;

    const provide_editor = useCallback<ProvideEditorCallback<GridCell>>(
        (cell) => {
            if (
                save_in_flight_ref.current
                || !editable_cells
                || (cell.kind !== GridCellKind.Text
                    && !(cell.kind === GridCellKind.Custom && is_rich_text_cell(cell)))
            ) {
                // No editor will mount, so nothing is opening any more.
                if (overlay_opening_ref.current) notify_held_typing_end();
                overlay_opening_ref.current = false;
                return undefined;
            }
            // disablePadding/disableStyling: the editor carries its own
            // .cell-editor-input border + background, so suppress Glide's overlay box.
            return { editor: tracking_editor, disablePadding: true, disableStyling: true };
        },
        [editable_cells, save_in_flight_ref, tracking_editor],
    );

    /**
     * Opens the edits typed while the session was acquired, as they would
     * have opened under it: the first at `cell`, each later one at the cell
     * the commit before it selected. Each editor applies its held keys as it
     * mounts, and one with a held Enter or Tab commits at once, so the next
     * key finds it closed and the selection moved. Returns whether the first
     * editor opened.
     */
    const open_held_edits = useCallback((cell: Item, typing: HeldTyping): boolean => {
        let at = cell;
        for (const [index, edit] of typing.edits.entries()) {
            // Set before asking: openOverlay mounts the editor before it
            // returns, and the mount is what clears this.
            // Space and Enter on the grid activate the cell as they open it.
            if (index > 0 && edit.initial === undefined) on_cell_activated_ref.current(at);
            overlay_opening_ref.current = true;
            opening_editor_keys_ref.current = edit.keys;
            let opened = false;
            try {
                opened = grid_ref.current?.openOverlay(at, edit.initial) === true;
            } finally {
                opening_editor_keys_ref.current = undefined;
            }
            if (!opened) {
                overlay_opening_ref.current = false;
                notify_held_typing_end();
                return index > 0;
            }
            const commit = open_editor_commit_ref.current;
            const navigation = edit.commit;
            if (navigation === undefined || commit === null) return true;
            closed_editor_target_ref.current = null;
            flushSync(() => commit(navigation));
            // A commit that appended a row holds the keys typed while the row
            // is added, for its cell. The rest were typed before them.
            const appending = overlay_intent_ref.current;
            if (appending !== null) {
                appending.typing = {
                    edits: [...appending.typing.edits, ...typing.edits.slice(index + 1)],
                    dropping: typing.dropping,
                };
                return true;
            }
            // One the grid refused leaves the editor open: the rest is not
            // replayed.
            const next = grid_selection_ref.current.current?.cell;
            if (
                index === typing.edits.length - 1
                || closed_editor_target_ref.current === null
                || overlay_mounted_ref.current
                || next === undefined
            ) return true;
            at = [next[0], next[1]];
        }
        return true;
    }, []);

    /**
     * Adds the row an Enter or Tab on the last row moves to, from an editor or
     * from the grid. The host takes a moment to admit it, and the grid takes
     * no edit until it has, so keys typed meanwhile are held, as they are
     * while a session is acquired, and open in the new row's cell, as they
     * would in the next cell anywhere else. With `acquire_session`, a Tab on
     * the grid before any session exists, the session is acquired first.
     */
    const append_holding_keys = useCallback((
        navigation: EditorCommitNavigation,
        display_column: number,
        acquire_session = false,
    ) => {
        // The Enter or Tab that adds the row, as if it closed an editor: keys
        // after it start the edits to open in the new row.
        const intent: NonNullable<typeof overlay_intent_ref.current> = {
            cell: grid_selection_ref.current.current?.cell ?? [display_column, 0],
            typing: { edits: [{ initial: undefined, keys: [], commit: navigation }] },
        };
        overlay_intent_ref.current = intent;
        const armed_view = view_identity_ref.current;
        const ticket = take_gesture_ticket();
        const appending = acquire_session
            ? with_edit_session((granted) => granted
                && overlay_intent_ref.current === intent
                && view_identity_ref.current === armed_view
                && may_append_rows_ref.current
                && run_with_ticket(ticket, () => append_and_focus_ref.current(display_column)))
            : append_and_focus_ref.current(display_column);
        void appending.then(async (appended) => {
            if (overlay_intent_ref.current !== intent) {
                // Replaced or cancelled meanwhile; whichever did it says so
                // for its own intent. This one is over either way.
                notify_held_typing_end();
                return;
            }
            let editable = appended && editable_cells_ref.current;
            if (appended && append_in_flight_ref.current) {
                const answered = append_answered_ref.current ?? pending_signal<boolean>();
                append_answered_ref.current = answered;
                editable = await answered.settled;
            }
            if (overlay_intent_ref.current !== intent) {
                notify_held_typing_end();
                return;
            }
            overlay_intent_ref.current = null;
            const typing: HeldTyping = { ...intent.typing, edits: intent.typing.edits.slice(1) };
            if (!editable || typing.edits.length === 0) {
                notify_held_typing_end();
                notify_session_idle();
                return;
            }
            // Glide opens an editor at the selection it has rendered.
            flushSync(() => set_grid_selection(grid_selection_ref.current));
            const cell = grid_selection_ref.current.current?.cell;
            if (cell === undefined || !open_held_edits(cell, typing)) notify_session_idle();
        });
    }, [notify_session_idle, open_held_edits, with_edit_session]);
    append_holding_keys_ref.current = append_holding_keys;

    /**
     * Glide asks before it opens an editor. Under a session it simply opens.
     * Before one exists the request is held here while App acquires the session,
     * and the editor is opened on the grant, with whatever the user typed.
     */
    const on_overlay_open_request = useCallback((
        cell: Item,
        initial: string | undefined,
    ): boolean => {
        // A press of Undo or Redo is waiting: the request is taken and
        // nothing opens, with a session or without. An editor opened now
        // would be folded by the press when it is carried out, and the press
        // would then undo an edit begun after it. Glide asks here before it
        // makes an overlay; answering no editor from `provide_editor` would
        // not do, because Glide then falls back to the cell's own.
        if (refused_for_history_press()) return true;
        if (editable_cells_ref.current || !edit_armed_ref.current) return false;
        const waiting = overlay_intent_ref.current;
        if (waiting !== null) {
            // Keys typed while the session is on its way belong to the edit
            // the first one started. on_key_down holds them before Glide
            // sees them; this catches any that reach Glide anyway.
            if (
                initial !== undefined
                && waiting.typing.edits.length === 1
                && waiting.cell[0] === cell[0]
                && waiting.cell[1] === cell[1]
            ) {
                waiting.typing = hold_key(waiting.typing, {
                    key: initial,
                    shiftKey: false,
                    altKey: false,
                    metaKey: false,
                    ctrlKey: false,
                }) ?? waiting.typing;
            }
            return true;
        }
        const intent: NonNullable<typeof overlay_intent_ref.current> = {
            cell,
            typing: hold_typing(initial),
        };
        overlay_intent_ref.current = intent;
        void with_edit_session((granted) => {
            // Escape cancelled every edit held, so nothing opens, and the
            // session goes back unless a later gesture is using it.
            if (intent.typing.edits.length === 0) {
                notify_held_typing_end();
                notify_session_idle();
                return;
            }
            if (overlay_intent_ref.current !== intent) {
                notify_held_typing_end();
                return;
            }
            overlay_intent_ref.current = null;
            if (!granted || !open_held_edits(intent.cell, intent.typing)) {
                notify_held_typing_end();
                notify_session_idle();
            }
        });
        return true;
    }, [notify_held_typing_end, notify_session_idle, open_held_edits, refused_for_history_press, with_edit_session]);

    // Arm/clear the row-resize strip as the pointer nears a row border. Glide's
    // mouse args give the cell's client `bounds` + in-cell `localEventY`.
    //
    // No `transformed` bail any more; the prop it read is gone with it. Arming
    // the strip was suppressed under a permutation only because the resize it
    // leads to used to persist a display-keyed height; the resize now names
    // display intervals the host maps, so there is nothing left for a
    // permutation to mis-key.
    const arm_row_resize_strip = useCallback((args: GridMouseEventArgs) => {
        if (args.kind !== 'cell') {
            row_resize_ref.current?.set_target(null);
            return;
        }
        // Physical geometry, not the merge-canonicalized location/bounds:
        // inside a vertical merge the event reports the anchor row and the
        // block's full bounds, but the boundary under the pointer belongs to
        // the physical row — dragging a merge's bottom edge must resize its
        // last row, and interior boundaries must stay reachable.
        const row = (args.physicalLocation ?? args.location)[1];
        const bounds = args.physicalBounds ?? args.bounds;
        const hit = row_boundary_hit(
            row,
            bounds.y,
            bounds.height,
            // localEventY is relative to the canonicalized bounds; rebase it
            // onto the physical cell.
            args.localEventY + args.bounds.y - bounds.y,
            ROW_RESIZE_TOLERANCE_PX,
        );
        row_resize_ref.current?.set_target(
            hit
                ? {
                      row: hit.row,
                      boundary_y: hit.boundary_y,
                      // The drawn height, so the guide starts at the border
                      // the grid paints; a drag that ends where it started
                      // writes nothing, so a stored height stays as it was.
                      height: geometry_row_height(effective_row_height(hit.row, false), default_row_height),
                  }
                : null,
        );
    }, [default_row_height, effective_row_height]);

    // The hover half of the row-resize strip (see `on_mouse_move` for the
    // other), and the truncated-cell tooltip: dwell on an overflowing cell
    // surfaces the full displayed value without changing selection or editing state.
    const on_item_hovered = useCallback(
        (args: GridMouseEventArgs) => {
            row_markers.observe_hover(args);
            // Header drag-select: while the primary button that started on a
            // header stays down, sweep the hovered column into the selection.
            // (Glide suppresses hover events during a column resize drag, so
            // this never fires while resizing.)
            const drag = header_drag_ref.current;
            if (drag) {
                if ((args.buttons & 1) === 0) {
                    header_drag_ref.current = null;
                } else if (
                    (args.kind === 'header' || args.kind === 'cell')
                    && args.location[0] >= 0
                ) {
                    // Sweep to the physical column under the pointer: inside a
                    // horizontal merge the canonicalized location snaps to the
                    // anchor, which would yank the sweep to the merge's left edge.
                    const hovered_column = args.kind === 'cell'
                        ? (args.physicalLocation ?? args.location)[0]
                        : args.location[0];
                    const columns = header_drag_columns(
                        drag,
                        hovered_column,
                        display_column_count,
                    );
                    if (!columns.equals(grid_selection_ref.current.columns)) {
                        write_grid_selection({
                            columns,
                            rows: CompactSelection.empty(),
                        });
                    }
                    // Sweeping columns; don't arm the row-resize strip mid-drag.
                    row_resize_ref.current?.set_target(null);
                    hide_cell_tooltip();
                    return;
                }
            }
            if (row_markers.handle_hover_drag(args)) {
                // Sweeping rows; don't arm the row-resize strip mid-drag.
                row_resize_ref.current?.set_target(null);
                hide_cell_tooltip();
                return;
            }
            if (
                args.kind === 'header'
                && args.location[0] >= 0
                && (args.buttons & 1) === 0
            ) {
                schedule_header_tooltip(args.location[0], args.bounds);
            } else if (args.kind !== 'cell' || args.location[0] < 0 || args.location[1] < 0) {
                hide_cell_tooltip();
            } else if ((args.buttons & 1) !== 0) {
                // Primary button down (drag-select / resize) — no tooltip.
                hide_cell_tooltip();
            } else {
                // Deliberately the merge-resolved bounds, not physicalBounds: a
                // merge paints its text across the whole block, so that block is
                // the rectangle overflow must be measured against — a covered
                // cell's own width would pop tooltips for text that fits fine.
                schedule_cell_tooltip(
                    args.location[0],
                    args.location[1],
                    args.bounds,
                );
            }
            arm_row_resize_strip(args);
        },
        [
            arm_row_resize_strip,
            display_column_count,
            hide_cell_tooltip,
            row_markers,
            schedule_cell_tooltip,
            schedule_header_tooltip,
            write_grid_selection,
        ],
    );

    // Glide reports a hover only when the pointer changes cell, so a pointer
    // that reaches a row border from inside the cell it is already over is
    // seen only here. Not while a button is down: a drag owns the pointer
    // then, and the hover handler above decides what it arms.
    const on_mouse_move = useCallback((args: GridMouseEventArgs) => {
        if (args.buttons !== 0) return;
        arm_row_resize_strip(args);
    }, [arm_row_resize_strip]);

    // Snapshot the compact row selection once. Live moves retain that compact
    // representation so even select-all previews stay bounded to the viewport;
    // the final heights are expanded and persisted once on mouseup.
    const handle_row_resize_start = useCallback((row: number, height: number) => {
        const selected_rows = grid_selection_ref.current.rows;
        const commit_rows = selected_rows.hasIndex(row) ? selected_rows : null;
        const preview: RowResizePreview = {
            row,
            commit_rows,
            // Previewing rows above the dragged boundary would move that
            // boundary once per preceding row and make it outrun the pointer.
            // Glide uses this same first-selected-item rule for columns.
            preview_rows: commit_rows?.first() === row ? commit_rows : null,
            start_height: height,
            raw_start_height: effective_row_height(row, false),
            height,
            topology_key: display_rows_key_ref.current,
            // Counted in the capture phase, before this press reached the strip.
            ordinal: window_press_count_ref.current,
            moved: false,
        };
        row_resize_preview_ref.current = preview;
    }, [effective_row_height]);

    const handle_row_resize_drag = useCallback(
        (row: number, height: number) => {
            const current = row_resize_preview_ref.current;
            if (!current || current.row !== row || current.height === height) return;
            const preview = { ...current, height, moved: true };
            row_resize_preview_ref.current = preview;
            set_row_resize_preview(preview);
            const visible = visible_ref.current;
            const first_column = Math.max(0, visible.x);
            const last_column = Math.min(
                display_column_count,
                visible.x + visible.width,
            );
            const cells: { cell: Item }[] = [];
            const first_row = Math.max(0, visible.y);
            const last_row = Math.min(row_count, visible.y + visible.height);
            for (let target_row = first_row; target_row < last_row; target_row++) {
                if (
                    target_row !== preview.row
                    && !preview.preview_rows?.hasIndex(target_row)
                ) continue;
                for (
                    let display_column = first_column;
                    display_column < last_column;
                    display_column++
                ) {
                    cells.push({ cell: [display_column, target_row] });
                }
            }
            if (cells.length > 0) grid_ref.current?.updateCells(cells);
        },
        [display_column_count, row_count],
    );

    const handle_row_resize_end = useCallback((row: number, height: number) => {
        const preview = row_resize_preview_ref.current;
        row_resize_preview_ref.current = null;
        set_row_resize_preview(null);
        if (preview) {
            row_border_presses_ref.current = [
                {
                    row: preview.row,
                    moved: preview.moved || height !== preview.start_height,
                    topology_key: preview.topology_key,
                    ordinal: preview.ordinal,
                },
                ...row_border_presses_ref.current.slice(0, 1),
            ];
        }
        if (!preview || preview.row !== row || height === preview.start_height) return;
        // The drag names rows by display index, the dragged one and the row
        // selection it resizes with, and resolves them only now. If another
        // row can stand at one of those indexes (a row inserted or removed, an
        // insert undone from the keyboard while the border was held), the
        // height was dragged for rows that are not there any more.
        if (preview.topology_key !== display_rows_key_ref.current) return;
        // Handed up as intervals, never as the expanded row list this used to pass.
        // `commit_rows` is the user's whole row selection and can be select-all, so the
        // expansion produced one number per row of the sheet purely to say "all of
        // them" — and the message would then have carried a copy of it across the
        // bridge. Coalescing is `selected_display_row_intervals`', reused rather than
        // rewritten; it is also the clamp against `row_count`.
        //
        // It still walks the selection once (`CompactSelection.toArray` — the class
        // keeps its ranges in a *private* field, so nothing typed can read them), which
        // is the cost the old code paid too. The saving that matters is downstream: what
        // crosses to the host, and what the host counts against
        // `MAX_PERSISTED_ROW_HEIGHTS` before allocating anything.
        const selected = preview.commit_rows
            ? selected_display_row_intervals(
                { columns: CompactSelection.empty(), rows: preview.commit_rows },
                pending_projection_ref.current.rowCount,
            )
            : null;
        // The guide moved from the drawn height; what is saved moves the stored
        // height by as much. Not when the drawn one is capped rather than only
        // rounded, nor when the drag stopped at a limit: then the drawn height
        // is what the drag asked for.
        const rounded_only = preview.raw_start_height <= MAX_ROW_HEIGHT_PX
            && Math.abs(preview.raw_start_height - preview.start_height) <= ROW_HEIGHT_QUANTUM;
        const at_limit = height <= MIN_ROW_HEIGHT_PX || height >= MAX_ROW_HEIGHT_PX;
        const saved = rounded_only && !at_limit
            ? clamp_row_height(preview.raw_start_height + (height - preview.start_height))
            : height;
        apply_row_resize(selected ?? [{ start: row, end: row }], saved, 'gesture');
    }, [apply_row_resize]);

    /**
     * Fit rows to the lines their cells paint, each to its own height:
     * `{ border }` is a double-click on that row's border, which fits the row,
     * or every selected row when the selection holds it; `{ rows }` is the
     * row menu's rows, which it read under `topology_key` and which are not
     * fitted if another row now stands at one of them. Shrinks as well as
     * grows.
     *
     * Measures what the grid paints (`get_cell_content`: edits, formula
     * results, Pending Rows and Columns, Diff and Git compare text), split
     * into lines the way the painters split it once the row is tall enough to
     * wrap, at each column's width. Synchronous from the gate to the write,
     * so the display rows cannot move under it. Only rows whose content is
     * loaded can be measured; the rest are left as they are and counted in a
     * warning, as Copy does.
     */
    const fit_row_heights = useCallback((target: RowFitTarget): void => {
        if (on_row_fit === undefined) return;
        // App folds an open editor first. What the fold commits renders
        // before anything is measured, and the measuring is done by this
        // render's callbacks, which paint it.
        if (size_gesture_may_start !== undefined && !size_gesture_may_start()) return;
        flushSync(() => {});
        fit_rows_now_ref.current(target);
    }, [on_row_fit, size_gesture_may_start]);
    /**
     * Measure the rows of `intervals` with the cells this render paints: each
     * loaded saved row's fitted height by source row (`null` at the default),
     * each rendered Pending Row's by id, and how many rows could not be
     * measured because their content is not loaded. Null without a canvas.
     */
    const measure_row_fits = useCallback((intervals: readonly DisplayRowInterval[]): {
        readonly source_rows: FittedSourceRow[];
        readonly pending_heights: Map<string, number>;
        readonly skipped: number;
    } | null => {
        const projection = pending_projection_ref.current;
        if (!measure_ctx_ref.current) {
            measure_ctx_ref.current = document.createElement('canvas').getContext('2d');
        }
        const ctx = measure_ctx_ref.current;
        if (!ctx) return null;
        const glide_theme = { ...getDefaultTheme(), ...theme };
        const em_by_font = new Map<string, number>();
        const em_of = (font: string): number => {
            let em = em_by_font.get(font);
            if (em === undefined) {
                // Measured with the context's current font, and cached under
                // `font` for the painters too: the font must be this one.
                ctx.font = font;
                em = getEmHeight(ctx, font);
                em_by_font.set(font, em);
            }
            return em;
        };
        const metrics = {
            em_height: em_of(`${glide_theme.baseFontStyle} ${glide_theme.fontFamily}`),
            line_height_ratio: glide_theme.lineHeight,
            cell_vertical_padding: glide_theme.cellVerticalPadding,
            tooltip_line_height: line_height_for_font(font_size_px),
            default_row_height,
        };
        const padding = glide_theme.cellHorizontalPadding;
        const measure_cell = (display_row: number, display_column: number): MeasuredCell => {
            const cell = get_cell_content([display_column, display_row]);
            const width = get_cell_width(display_row, display_column);
            const available = Math.max(0, width - 2 * padding);
            // Whether a cell paints all of its text at the default height. It
            // wraps there only with Auto-fit Columns on (a Text cell also on a
            // line break); otherwise it paints its value on one line, cut at a
            // quarter of its width in characters (both painters do, to bound
            // the work of a huge value) and clipped at the cell's edge.
            if (cell.kind === GridCellKind.Text) {
                const text = cell.displayData;
                if (text === '') return { lines: 1, fits_default: true };
                // The Text cell paints in its own font (bold or italic), and
                // takes its line metric from that font too.
                const font = `${cell.themeOverride?.baseFontStyle ?? glide_theme.baseFontStyle} ${glide_theme.fontFamily}`;
                // Measured in the context's font and direction, as the Text
                // cell paints: right to left for right-to-left text.
                ctx.font = font;
                let lines: number;
                let fits_default: boolean;
                try {
                    ctx.direction = direction(text) === 'rtl' ? 'rtl' : 'inherit';
                    lines = lines_to_last_visible(
                        splitMultiLineText(ctx, text, font, available),
                        (line) => /\S/.test(line),
                    );
                    if (auto_fit_active || has_line_break(text)) {
                        fits_default = lines <= 1;
                    } else {
                        // Glide's truncateString keeps `slice(0, width / 4)`,
                        // and drawTextCell takes the direction from that.
                        const drawn = text.slice(0, width / 4);
                        const visible_past_cut = /\S/g;
                        visible_past_cut.lastIndex = drawn.length;
                        ctx.direction = direction(drawn) === 'rtl' ? 'rtl' : 'inherit';
                        // Drawn from the left padding, clipped at the cell's edge.
                        fits_default = !visible_past_cut.test(text)
                            && ctx.measureText(drawn.trimEnd()).width <= width - padding;
                    }
                } finally {
                    ctx.direction = 'inherit';
                }
                return { lines, fits_default, em_height: em_of(font) };
            }
            if (cell.kind === GridCellKind.Custom && is_rich_text_cell(cell)) {
                // The rich renderer takes its line metric from the base font.
                return rich_cell_fit(ctx, cell.data, width, padding, glide_theme.fontFamily, auto_fit_active);
            }
            return { lines: 1, fits_default: true };
        };
        const fitted_height = (display_row: number): number => {
            const counts: MeasuredCell[] = [];
            let keep_at_least: number | undefined;
            for (let display_column = 0; display_column < display_column_count; display_column += 1) {
                const merge = merge_index.entry_at(display_row, display_column);
                if (merge !== null) {
                    // A vertical merge paints across rows this fit does not
                    // size: the row keeps at least the height it has.
                    if (merge.endRow > merge.startRow) {
                        keep_at_least = effective_row_height(display_row, false);
                        continue;
                    }
                    if (merge.startCol !== display_column) continue;
                }
                counts.push(measure_cell(display_row, display_column));
            }
            return fit_row_height(counts, metrics, keep_at_least);
        };
        // Only loaded rows can be measured; a selection larger than the
        // loader's rows is read through them rather than row by row.
        const targets = row_fit_targets(merge_display_row_intervals(intervals), {
            projection,
            resident_rows: resident_row_ranges,
            row_loaded: (source_display_row) => get_row(source_display_row) !== undefined,
            source_row_of: get_source_row,
            pending_rendered: (id) => pending_rendered_rows.has(id),
        });
        const source_rows: FittedSourceRow[] = targets.sources.map(({ display_row, source_row }) => {
            const height = fitted_height(display_row);
            // At the default, the row keeps no custom height.
            return { source_row, height: height === default_row_height ? null : height };
        });
        const pending_heights = new Map<string, number>();
        for (const { display_row, id } of targets.pending) pending_heights.set(id, fitted_height(display_row));
        return { source_rows, pending_heights, skipped: targets.skipped };
    }, [
        auto_fit_active,
        default_row_height,
        display_column_count,
        effective_row_height,
        font_size_px,
        get_cell_content,
        get_cell_width,
        get_row,
        get_source_row,
        merge_index,
        pending_rendered_rows,
        resident_row_ranges,
        theme,
    ]);
    const measure_row_fits_ref = useRef(measure_row_fits);
    measure_row_fits_ref.current = measure_row_fits;
    /** `fit_row_heights` past its gate, measuring with the cells this render paints. */
    const fit_rows_now = useCallback((target: RowFitTarget): void => {
        if (on_row_fit === undefined) return;
        const projection = pending_projection_ref.current;
        let intervals: readonly DisplayRowInterval[];
        if ('rows' in target) {
            // Checked after the fold, which can insert or commit a row.
            if (target.topology_key !== display_rows_key_ref.current) return;
            intervals = target.rows;
        } else {
            const row = target.border;
            const selected_rows = grid_selection_ref.current.rows;
            intervals = selected_rows.hasIndex(row)
                ? selected_display_row_intervals(
                    { columns: CompactSelection.empty(), rows: selected_rows },
                    projection.rowCount,
                ) ?? [{ start: row, end: row }]
                : [{ start: row, end: row }];
        }
        const measured = measure_row_fits(intervals);
        if (measured === null) return;
        const { source_rows, pending_heights, skipped } = measured;
        if (skipped > 0) {
            host_bridge.postMessage({
                type: 'showWarning',
                message: skipped === 1
                    ? 'Auto-fit skipped 1 row that is not loaded. Scroll to it and try again.'
                    : `Auto-fit skipped ${skipped.toLocaleString('en-US')} rows that are not loaded. Scroll to them and try again.`,
            });
        }
        const runs = source_height_runs(source_rows);
        write_row_heights_with_pending_rows(pending_heights, (on_result) => {
            if (runs.length === 0) return false;
            on_row_fit(runs, on_result);
            return true;
        });
    }, [
        measure_row_fits,
        on_row_fit,
        write_row_heights_with_pending_rows,
    ]);
    const fit_rows_now_ref = useRef(fit_rows_now);
    fit_rows_now_ref.current = fit_rows_now;
    const visible_columns_key = visible_source_columns.join(',');
    const visible_columns_key_ref = useRef(visible_columns_key);
    visible_columns_key_ref.current = visible_columns_key;
    /** The running Auto-fit Rows scan: Cancel and an unmount stop it. */
    const row_fit_scan_ref = useRef<{ cancel: () => void } | null>(null);
    /**
     * Auto-fit Rows' measurement: every saved display row of the view,
     * loaded a chunk of pages at a time, measured with the cells the latest
     * render paints, and released again. Pending Rows are left as they are.
     *
     * Nothing is written here. It answers the saved rows' fitted heights as
     * runs, or why there are none: Cancel or an unmount, a change to which
     * rows or columns the grid shows (the rows it was measuring are no
     * longer the view's), a load the loader gave up on (a reload or sheet
     * switch), or more rows needing a custom height than a worksheet may
     * keep. `on_progress` hears how many display rows are done.
     */
    const scan_row_fits = useCallback(async (
        on_progress?: (done: number, total: number) => void,
    ): Promise<RowFitScanOutcome> => {
        row_fit_scan_ref.current?.cancel();
        let cancelled = false;
        let wake: () => void = () => {};
        const cancel_signal = new Promise<'cancelled'>((resolve) => {
            wake = () => resolve('cancelled');
        });
        const token = {
            cancel: () => {
                cancelled = true;
                wake();
            },
        };
        row_fit_scan_ref.current = token;
        const rows_key = display_rows_key_ref.current;
        const columns_key = visible_columns_key_ref.current;
        const total = pending_projection_ref.current.rowCount;
        const by_source = new Map<number, number | null>();
        let custom = 0;
        const stopped = (): RowFitScanOutcome | undefined => {
            if (cancelled || grid_unmounted_ref.current) return { kind: 'cancelled' };
            if (
                display_rows_key_ref.current !== rows_key
                || visible_columns_key_ref.current !== columns_key
            ) return { kind: 'changed' };
            return undefined;
        };
        try {
            on_progress?.(0, total);
            let repages = 0;
            for (let row = 0; row < total;) {
                const chunk = plan_find_chunk(row, 1, ROW_FIT_SCAN_CHUNK_PAGES);
                const loading = load_find_chunk(chunk);
                const release = await Promise.race([loading, cancel_signal]);
                if (release === 'cancelled') {
                    // Its pins go once its pages have come or the loader gave up.
                    void loading.then((late) => {
                        if (typeof late === 'function') late();
                    });
                    return { kind: 'cancelled' };
                }
                const halted = stopped();
                if (halted !== undefined) {
                    if (typeof release === 'function') release();
                    return halted;
                }
                // The pages shrank mid-load: plan this chunk again at the new size.
                if (release === 'repaged' && ++repages <= MAX_REPAGE_RETRIES) continue;
                if (typeof release !== 'function') return { kind: rows_unavailable() ? 'fileChanged' : 'unloaded' };
                repages = 0;
                let measured: ReturnType<typeof measure_row_fits>;
                try {
                    // The rows that just landed render before they are read,
                    // through this render's measuring callbacks.
                    flushSync(() => {});
                    measured = measure_row_fits_ref.current([chunk]);
                } finally {
                    release();
                }
                if (measured === null) return { kind: 'cancelled' };
                // Every saved row of the chunk was measured: Pending Rows,
                // which are not fitted, are the only ones left out.
                const projection = pending_projection_ref.current;
                let saved_rows = 0;
                for (let at = chunk.start; at <= chunk.end; at += 1) {
                    const kind = projection.row_at(at)?.kind;
                    if (kind === undefined || kind === 'source') saved_rows += 1;
                }
                if (measured.source_rows.length < saved_rows) return { kind: 'unloaded' };
                for (const { source_row, height } of measured.source_rows) {
                    const prior = by_source.get(source_row);
                    if (prior !== undefined && prior !== null) custom -= 1;
                    by_source.set(source_row, height);
                    if (height !== null) custom += 1;
                }
                if (custom > MAX_PERSISTED_ROW_HEIGHTS) return { kind: 'limit' };
                row = chunk.end + 1;
                on_progress?.(row, total);
                // A chunk already resident answers at once: let the window
                // paint and take input (Cancel) between chunks.
                await Promise.race([
                    new Promise<void>((resolve) => setTimeout(resolve, 0)),
                    cancel_signal,
                ]);
                const halted_after = stopped();
                if (halted_after !== undefined) return halted_after;
            }
            return {
                kind: 'fitted',
                runs: source_height_runs(
                    [...by_source].map(([source_row, height]) => ({ source_row, height })),
                ),
            };
        } finally {
            if (row_fit_scan_ref.current === token) row_fit_scan_ref.current = null;
        }
    }, [load_find_chunk, plan_find_chunk, rows_unavailable]);
    const cancel_row_fit_scan = useCallback(() => row_fit_scan_ref.current?.cancel(), []);
    useEffect(() => () => row_fit_scan_ref.current?.cancel(), []);
    // The strip sits where a border was when the pointer last moved. A scroll
    // moves the rows under a still pointer, so the strip would name a row
    // that is no longer there: take it down until the pointer moves again.
    // (Ignored mid-drag: `set_target` is pinned while a border is held.)
    useEffect(() => {
        const grid_root = grid_root_ref.current;
        if (!grid_root) return;
        const clear = (event: Event) => {
            // The grid's own scroller, not an editor's text scrolling inside it.
            if ((event.target as Element | null)?.classList?.contains('dvn-scroller')) {
                row_resize_ref.current?.set_target(null);
            }
        };
        grid_root.addEventListener('scroll', clear, true);
        return () => grid_root.removeEventListener('scroll', clear, true);
        // The root is another element once every column is hidden or shown.
    }, [has_visible_columns]);
    /**
     * A double-click on a row border: fits the row (see `fit_row_heights`).
     * `client_y` is where it landed. Heights can change under a still pointer
     * (an undo, a delivery), leaving the strip where another row's border is
     * now: the fit is taken only while the row's bottom edge is as near the
     * double-click as a hover would need to arm the strip. Otherwise the
     * strip is out of date, and is taken down for the next hover to re-arm.
     */
    const handle_row_border_double_click = useCallback((row: number, client_y: number): void => {
        const double_clicked = row_border_was_double_clicked(
            row_border_presses_ref.current,
            row,
            display_rows_key_ref.current,
        );
        row_border_presses_ref.current = [];
        if (!double_clicked) return;
        // The row marker's cell: never merged, so its bottom is the row's.
        const bounds = grid_ref.current?.getBounds(-1, row);
        if (
            bounds === undefined
            || Math.abs(bounds.y + bounds.height - client_y) > ROW_RESIZE_TOLERANCE_PX
        ) {
            row_resize_ref.current?.set_target(null);
            return;
        }
        // The strip's row height and border position are about to change.
        row_resize_ref.current?.set_target(null);
        fit_row_heights({ border: row });
    }, [fit_row_heights]);

    // Armed by a header mousedown (Glide selects the column and reports it via
    // onGridSelectionChange before any drag movement); consumed by hover events
    // while the primary button stays down to grow the column selection.
    const header_drag_ref = useRef<HeaderDragState | null>(null);

    // A release outside the grid produces no zero-button grid hover, so without
    // this a later press elsewhere could resume a long-finished header drag.
    useEffect(() => {
        // Deferred one macrotask: on touch, pointerup precedes Glide's touchend
        // header selection, which would re-arm the ref right after a synchronous
        // clear. Deferring runs the clear after every completion handler.
        let timer: number | undefined;
        const end_header_drag = () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => {
                header_drag_ref.current = null;
            }, 0);
        };
        window.addEventListener('pointerup', end_header_drag);
        window.addEventListener('blur', end_header_drag);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener('pointerup', end_header_drag);
            window.removeEventListener('blur', end_header_drag);
        };
    }, []);

    const select_rect = useCallback((anchor: Item, range: Rectangle) => {
        write_grid_selection({
            columns: CompactSelection.empty(),
            rows: CompactSelection.empty(),
            current: { cell: anchor, range, rangeStack: [] },
        });
    }, [write_grid_selection]);

    const select_row = useCallback(
        (row: number) => {
            if (display_column_count === 0) return;
            select_rect([0, row], {
                x: 0,
                y: row,
                width: display_column_count,
                height: 1,
            });
        },
        [display_column_count, select_rect],
    );

    const select_column = useCallback(
        (col: number) => {
            if (row_count === 0) return;
            select_rect([col, 0], {
                x: col,
                y: 0,
                width: 1,
                height: row_count,
            });
        },
        [row_count, select_rect],
    );

    const select_all = useCallback(() => {
        if (row_count === 0 || display_column_count === 0) return;
        select_rect([0, 0], {
            x: 0,
            y: 0,
            width: display_column_count,
            height: row_count,
        });
    }, [row_count, display_column_count, select_rect]);

    const on_grid_selection_change = useCallback(
        (sel: GridSelection) => {
            // A grid that takes focus with nothing selected selects its first
            // cell, and Glide decides "nothing selected" from the props of its
            // last render. A selection this shell wrote in the same turn as the
            // focus — select the new row, then focus the grid — has not been
            // rendered yet, so that default would replace it with the first
            // cell. The ref below is written synchronously, so it knows better.
            if (
                focusing_grid_ref.current
                && (grid_selection_ref.current.current !== undefined
                    || grid_selection_ref.current.rows.length > 0
                    || grid_selection_ref.current.columns.length > 0)
            ) return;
            if (row_markers.intercept_selection_change(
                sel,
                display_column_count,
                select_all,
            )) return;
            if (!sel.current) {
                header_drag_ref.current = sel.columns.length > 0
                    ? header_drag_state_for_selection(
                        grid_selection_ref.current.columns,
                        sel.columns,
                    )
                    : null;
                write_grid_selection(sel);
                return;
            }
            header_drag_ref.current = null;
            // No merge snapping needed: the vendored grid canonicalizes every
            // selection (anchor cell + whole-merge range) before echoing it here.
            write_grid_selection(sel);
        },
        [display_column_count, row_markers, select_all, write_grid_selection],
    );

    // --- Context menu: copy + select actions over the paged cache -------------
    const safe_write_to_clipboard = useCallback(async (text: string, html?: string) => {
        try {
            // With HTML too where the clipboard takes it: the app's own paste
            // reads that flavor for each cell's exact text and provenance.
            if (
                html !== undefined
                && navigator.clipboard.write !== undefined
                && typeof ClipboardItem !== 'undefined'
            ) {
                try {
                    await navigator.clipboard.write([new ClipboardItem({
                        'text/plain': new Blob([text], { type: 'text/plain' }),
                        'text/html': new Blob([html], { type: 'text/html' }),
                    })]);
                    return;
                } catch (error) {
                    // Text alone still copies; its paste is then external.
                    console.error('Failed to write HTML to clipboard', error);
                }
            }
            await navigator.clipboard.writeText(text);
        } catch (error) {
            console.error('Failed to write to clipboard', error);
        }
    }, []);

    // Serialize an ordered source-column/row selection from the paged cache and
    // write it to the clipboard. Reads via get_row_ref so the callback stays stable
    // across page loads. When the copy is clipped (non-resident rows or the row
    // cap) the available data is still copied, but the host surfaces a warning.
    /**
     * The column index each display column copies through: its source column,
     * or for a Pending Column a virtual index past the source width that
     * `copy_virtual_column` resolves.
     */
    const copy_columns = useMemo(() => {
        let virtual = sheet_meta.columnCount;
        return projected_columns.map((column) =>
            column.identity.kind === 'source' ? column.identity.sourceColumn : virtual++);
    }, [projected_columns, sheet_meta.columnCount]);
    const copy_virtual_column = useCallback((column: number): PendingColumn | undefined => {
        if (column < sheet_meta.columnCount) return undefined;
        const display = copy_columns.indexOf(column);
        const identity = projected_columns[display]?.identity;
        return identity?.kind === 'pending' ? pending_columns_by_id.get(identity.pendingColumnId) : undefined;
    }, [copy_columns, pending_columns_by_id, projected_columns, sheet_meta.columnCount]);
    const copy_header = useCallback((source_columns: readonly number[]) =>
        sheet_meta.columnNamesShortened ? undefined : source_columns.map((source_column) =>
            copy_virtual_column(source_column)?.header
            || effective_column_names?.[source_column]
            || sheet_meta.columnNames?.[source_column]
            || columns[display_column_for_source(source_column) ?? -1]?.title
            || `Column ${source_column + 1}`,
        ), [
        columns, copy_virtual_column, display_column_for_source, effective_column_names,
        sheet_meta.columnNames, sheet_meta.columnNamesShortened,
    ]);
    const copy_source_selection = useCallback((
        selection: Parameters<typeof format_selection_tsv>[0],
        include_header = false,
        max_rows = max_copy_rows_for_columns(
            selection.source_columns.length,
            undefined,
            undefined,
            row_bytes,
        ),
    ) => {
        // The host answered rows unavailable: the file changed on disk, so the
        // rows on screen are outdated. Copy none of them (the clipboard keeps
        // what it had) and say why, as an operation that loads rows does.
        if (report_rows_unavailable()) return;
        // Snapshot the displayed edit layers once per copy. A row must still be
        // resident before edits are overlaid: one known dirty cell must not make an
        // otherwise-unloaded row look complete or suppress the nonresident warning.
        const dirty = store.snapshot();
        // A pasted copy that no longer clones copies as it shows (`shown_entry`).
        const value_entry = (stored: DirtyEntry | undefined) => {
            const entry = edit_syntax === 'markdown' ? shown_entry(stored, source_digest_ref.current) : stored;
            return entry !== undefined && dirty_entry_value_dimension_present(entry) ? entry : undefined;
        };
        const live = read_live_edit();
        // Pending Columns copy through virtual indexes past the source width
        // (`copy_column_index`); each row reads them by its identity key.
        const virtual_columns = selection.source_columns.flatMap((column) => {
            const pending = copy_virtual_column(column);
            return pending === undefined ? [] : [{ column, pending }];
        });
        const with_pending_columns = (
            cells: (RenderedCell | null)[] | undefined,
            row_key: string | undefined,
        ): (RenderedCell | null)[] | undefined => {
            if (cells === undefined || virtual_columns.length === 0 || row_key === undefined) return cells;
            const displayed = [...cells];
            for (const { column, pending } of virtual_columns) {
                const cell = pending.cells[row_key];
                // An open editor's uncommitted text, as the source and Pending
                // Row paths copy it.
                const value = live?.kind === 'pendingColumn'
                    && live.pendingColumnId === pending.id
                    && live.rowKey === row_key
                    ? live.value
                    : cell === undefined ? undefined : pending_column_cell_text(cell);
                displayed[column] = value === undefined ? null : {
                    raw: value,
                    formatted: value,
                    bold: false,
                    italic: false,
                    rawType: value === '' ? 'empty' : 'string',
                };
            }
            return displayed;
        };
        const get_displayed_row = (
            row_index: number,
        ): (RenderedCell | null)[] | undefined => {
            const projected = pending_projection.row_at(row_index);
            // The key the cell was edited under: `f:` above a promoted Header Row.
            const row_key = pending_column_row_target(row_index)?.key;
            return with_pending_columns(get_displayed_source_row(row_index, projected), row_key);
        };
        const get_displayed_source_row = (
            row_index: number,
            projected: ReturnType<typeof pending_projection.row_at>,
        ): (RenderedCell | null)[] | undefined => {
            if (projected !== undefined && projected.kind !== 'source') {
                const pending_id = projected.kind === 'pending'
                    || projected.kind === 'replacement'
                    ? projected.row.id
                    : undefined;
                const structural_row = projected.kind === 'removal'
                    ? removal_rendered_rows.get(projected.removal.sourceRow)
                    : pending_rendered_rows.get(projected.row.id);
                if (
                    pending_id === undefined
                    || live?.kind !== 'pending'
                    || live.pendingRowId !== pending_id
                ) return structural_row ?? [];
                const displayed = [...(structural_row ?? [])];
                displayed[live.sourceColumn] = {
                    raw: live.value,
                    formatted: live.value,
                    bold: false,
                    italic: false,
                    rawType: live.value === '' ? 'empty' : 'string',
                };
                return displayed;
            }
            // `source_cells` is the row's *cells* (formerly misnamed source_row),
            // renamed so the real source row below can carry that name.
            const source_cells = get_row_ref.current(
                projected?.kind === 'source' ? projected.sourceDisplayRow : row_index,
            );
            if (source_cells === undefined) return undefined;
            // Edit keys are source-keyed, so the dirty/live lookups need this row's
            // canonical identity. Bailing when it is unresolved matches the residency
            // rule above: a row must be resident before edits are overlaid, and a
            // resolved source row is exactly what residency means here.
            const source_row = projected?.kind === 'source'
                ? projected.identity?.sourceRow
                    ?? get_source_row(projected.sourceDisplayRow)
                : get_source_row(row_index);
            if (source_row === undefined) return undefined;
            let displayed_row: (RenderedCell | null)[] | undefined;
            for (const source_column of selection.source_columns) {
                if (source_column >= sheet_meta.columnCount) continue;
                const key = cell_key(source_row, source_column);
                // A link-only entry leaves the cell's value to the file, as
                // the grid shows it: its text is the base it was taken from.
                const entry = value_entry(dirty.get(key));
                // A pending formula copies as it renders for the current layouts.
                const displayed_value = live?.kind === 'source' && live.key === key
                    ? live.value
                    : entry !== undefined
                        && edit_syntax === 'markdown'
                        && xlsx_edit_writes_formula(entry.value, entry.valueRuns?.runs)
                        ? formula_text_for(entry.value, entry.formulaAnchors, entry.valueEditOrder ?? 0)
                        : entry?.value;
                if (displayed_value === undefined) continue;
                displayed_row ??= [...source_cells];
                const source_cell = source_cells[source_column];
                displayed_row[source_column] = {
                    raw: displayed_value,
                    formatted: displayed_value,
                    bold: source_cell?.bold ?? false,
                    italic: source_cell?.italic ?? false,
                    rawType: 'string',
                };
            }
            return displayed_row ?? source_cells;
        };
        // This copy is kept in memory, cell by cell: exact values, which are
        // literal text, and where each came from. The clipboard carries the
        // text and the copy's token, and a paste uses the record only when
        // both still match (see recordTextCopy).
        const literal_cell = (
            display_row: number,
            projected: ReturnType<typeof pending_projection.row_at>,
            source_row: number | undefined,
            row_cells: (RenderedCell | null)[] | undefined,
            column: number,
        ): 0 | 1 | 2 => {
            const kind = (literal: true | 'string' | undefined) => (
                literal === undefined ? 0 : literal === 'string' ? 2 : 1
            );
            if (edit_syntax !== 'markdown') return 0;
            const pending = copy_virtual_column(column);
            if (pending !== undefined) {
                const row_key = pending_column_row_target(display_row)?.key;
                if (row_key === undefined) return 0;
                // An open editor's text is markup in progress.
                if (live?.kind === 'pendingColumn' && live.pendingColumnId === pending.id
                    && live.rowKey === row_key) return 0;
                const cell = pending.cells[row_key];
                return cell === undefined ? 1 : kind(copied_literal(undefined, cell));
            }
            if (projected?.kind === 'pending' || projected?.kind === 'replacement') {
                if (live?.kind === 'pending' && live.pendingRowId === projected.row.id
                    && live.sourceColumn === column) return 0;
                const cell = projected.row.cells[column];
                return cell === undefined ? 1 : kind(copied_literal(undefined, cell));
            }
            if (source_row === undefined || column >= sheet_meta.columnCount) return 0;
            const key = cell_key(source_row, column);
            if (live?.kind === 'source' && live.key === key) return 0;
            return kind(copied_literal(row_cells?.[column], value_entry(dirty.get(key))));
        };
        // What a paste of a saved cell's copy clones (see `copy_clone`).
        const clone_cell = (
            projected: ReturnType<typeof pending_projection.row_at>,
            source_row: number | undefined,
            column: number,
        ): CopyClone | undefined => {
            if (edit_syntax !== 'markdown' || copy_virtual_column(column) !== undefined
                || projected?.kind === 'pending' || projected?.kind === 'replacement'
                || source_row === undefined) return undefined;
            if (live?.kind === 'source' && live.key === cell_key(source_row, column)) return undefined;
            return copy_clone_ref.current(dirty, source_row, column);
        };
        // A shortened name is not the column's name: copy the cells alone.
        const header_left_out = include_header && sheet_meta.columnNamesShortened === true;
        const header_cells = include_header ? copy_header(selection.source_columns) : undefined;
        const copied_values: (readonly string[])[] = [];
        const copied_rows: TextCopyRow[] = [];
        const literal: number[] = [];
        const clones: (CopyClone | undefined)[] = [];
        if (header_cells !== undefined) {
            copied_values.push(header_cells);
            copied_rows.push({ displayRow: -1 });
            // A column name is plain text.
            for (const _ of header_cells) {
                literal.push(edit_syntax === 'markdown' ? 1 : 0);
                clones.push(undefined);
            }
        }
        let row_cells_read: (RenderedCell | null)[] | undefined;
        const result = format_selection_tsv(
            selection,
            (row_index) => {
                row_cells_read = get_displayed_row(row_index);
                return row_cells_read;
            },
            merge_index,
            show_formatting,
            max_rows,
            (display_row, texts) => {
                const projected = pending_projection.row_at(display_row);
                const source_row = row_cells_read === undefined
                    || (projected !== undefined && projected.kind !== 'source')
                    ? undefined
                    : projected?.kind === 'source'
                        ? projected.identity?.sourceRow ?? get_source_row(projected.sourceDisplayRow)
                        : get_source_row(display_row);
                copied_values.push(texts);
                copied_rows.push(
                    projected?.kind === 'pending' || projected?.kind === 'replacement'
                        ? {
                            displayRow: display_row,
                            rowIdentity: { kind: 'pending', pendingRowId: projected.row.id },
                            locationRow: projected.intendedPhysicalRow,
                        }
                        : source_row === undefined
                            ? { displayRow: display_row }
                            : {
                                displayRow: display_row,
                                rowIdentity: { kind: 'source', sourceRow: source_row },
                                locationRow: source_row,
                            },
                );
                for (const column of selection.source_columns) {
                    literal.push(literal_cell(display_row, projected, source_row, row_cells_read, column));
                    clones.push(clone_cell(projected, source_row, column));
                }
            },
            // A Parquet or .dta sheet's row weight can lag its text (rows that
            // share one long value fit every page), so its copy also stops at
            // the copy budget by the bytes it writes, and says when it copied
            // a withheld row's blank stand-in.
            sheet_meta.pagedByMeasuredText
                ? { header: header_cells, max_bytes: DEFAULT_MAX_COPY_SOURCE_BYTES, is_withheld: display_row_withheld }
                : { header: header_cells },
        );
        // The HTML flavor can be several times the text; past its budget the
        // copy is plain text, with no record for the app's own paste.
        const plain_text_only = copy_html_over_budget(copied_values);
        const warning = [
            header_left_out ? SHORTENED_HEADER_COPY_MESSAGE : null,
            copy_truncation_message({ ...result, plainTextOnly: plain_text_only }),
        ].filter((message) => message !== null).join(' ');
        if (warning) {
            host_bridge.postMessage({ type: 'showWarning', message: warning });
        }
        const { text } = result;
        if (plain_text_only) {
            void safe_write_to_clipboard(text);
            return;
        }
        const html = recordTextCopy(
            text,
            clipboard_source,
            copied_values,
            copied_rows,
            selection.source_columns.map((column) => ({
                displayColumn: display_column_for_source(column) ?? column,
                ...(column < sheet_meta.columnCount ? { sourceColumn: column } : {}),
            })),
            Uint8Array.from(literal),
            clones,
        );
        void safe_write_to_clipboard(text, html);
    }, [
        clipboard_source,
        copy_header,
        copy_virtual_column,
        display_column_for_source,
        display_row_withheld,
        edit_syntax,
        formula_text_for,
        get_source_row,
        merge_index,
        pending_column_cell_text,
        pending_column_row_target,
        pending_projection,
        pending_rendered_rows,
        read_live_edit,
        removal_rendered_rows,
        report_rows_unavailable,
        row_bytes,
        sheet_meta.columnCount,
        sheet_meta.columnNamesShortened,
        sheet_meta.pagedByMeasuredText,
        show_formatting,
        safe_write_to_clipboard,
        store,
    ]);

    const copy_rect = useCallback(
        (
            rect: Rectangle,
            include_header = false,
            max_rows = max_copy_rows_for_columns(
                rect.width,
                undefined,
                undefined,
                row_bytes,
            ),
        ) => {
            copy_source_selection({
                y: rect.y,
                height: rect.height,
                source_columns: copy_columns.slice(
                    rect.x,
                    rect.x + rect.width,
                ),
            }, include_header, max_rows);
        },
        [copy_columns, copy_source_selection, row_bytes],
    );

    // A range and the ranges kept beside it (Alt+arrow), copied as Excel
    // copies a multiple selection: closed up into one block when they tile a
    // grid (joinSelectionRanges), else refused with a message. Never one
    // range alone.
    const copy_selection_ranges = useCallback((
        current: NonNullable<GridSelection['current']>,
    ) => {
        const joined = joinSelectionRanges([...current.rangeStack, current.range]);
        if (joined === undefined) {
            host_bridge.postMessage({ type: 'showWarning', message: multiple_selections_message('copy') });
            return;
        }
        const { rowSpans, columnSpans } = joined;
        const source_columns = columnSpans.flatMap((span) =>
            copy_columns.slice(span.x, span.x + span.width));
        const [row_span] = rowSpans;
        if (row_span === undefined) return;
        if (rowSpans.length === 1) {
            copy_source_selection({ y: row_span.y, height: row_span.height, source_columns });
            return;
        }
        copy_source_selection({
            row_indices: display_row_indices(rowSpans.map((span) =>
                ({ start: span.y, end: span.y + span.height - 1 }))),
            row_count: rowSpans.reduce((total, span) => total + span.height, 0),
            source_columns,
        });
    }, [copy_columns, copy_source_selection]);

    const copy_display_rows = useCallback((intervals: readonly DisplayRowInterval[]) => {
        const row_count_total = intervals.reduce(
            (total, interval) => total + interval.end - interval.start + 1,
            0,
        );
        copy_source_selection({
            row_indices: display_row_indices(intervals),
            row_count: row_count_total,
            source_columns: copy_columns,
        });
    }, [copy_source_selection, visible_source_columns]);

    // What the menu-driven Copy command acts on: the dragged cell rectangle
    // when there is one, else a row-marker selection. Mirrors what Glide's own
    // Ctrl+C would have copied, for hosts whose native menu swallows that key.
    const copy_selection = useCallback(() => {
        const selection = grid_selection_ref.current;
        if (selection.current) {
            copy_selection_ranges(selection.current);
            return;
        }
        const rows = selected_display_row_intervals(selection, row_count);
        if (rows) copy_display_rows(rows);
    }, [copy_display_rows, copy_selection_ranges, row_count]);

    /**
     * Copy the grid's selection through the guarded path, as Ctrl/Cmd+C
     * does: whole columns, else whole rows, else the cell range. The copy is
     * capped and reads only the rows it emits, so a selection of a million
     * rows costs what the cap allows. False when nothing is selected that
     * this path copies.
     */
    const copy_grid_selection = useCallback((): boolean => {
        const selection = grid_selection_ref.current;
        if (selection.columns.length > 0) {
            const source_columns = Array.from(
                selection.columns,
                (display_column) => copy_columns[display_column],
            ).filter((source_column): source_column is number =>
                source_column !== undefined);
            copy_source_selection({
                y: 0,
                height: row_count,
                source_columns,
            }, true);
            return true;
        }
        if (selection.rows.length > 0) {
            copy_source_selection({
                row_indices: selection.rows,
                row_count: selection.rows.length,
                source_columns: copy_columns,
            });
            return true;
        }
        if (selection.current) {
            copy_selection_ranges(selection.current);
            return true;
        }
        return false;
    }, [copy_columns, copy_selection_ranges, copy_source_selection, row_count]);

    // A copy or cut that arrives as the browser's own event (a host's Edit
    // menu, which no key handler sees) is Glide's: it keeps the cells' rich
    // form and formula origins for Paste. Its row branch reads no more rows
    // than this copy would, and a cut it cannot take whole is refused.
    // At least one row: a limit of none would write an empty copy over the
    // clipboard (there are no columns to copy only when every one is hidden).
    const native_copy_row_limit = Math.max(1, max_copy_rows_for_columns(
        copy_columns.length,
        undefined,
        undefined,
        row_bytes,
    ));
    const on_multiple_selections_refused = useCallback((action: 'copy' | 'cut') => {
        host_bridge.postMessage({ type: 'showWarning', message: multiple_selections_message(action) });
    }, []);
    const on_copy_rows_limited = useCallback((event: {
        readonly action: 'copy' | 'cut';
        readonly selected: number;
        readonly copied: number;
    }) => {
        // Only a cut is refused here; a clipped copy is said in on_copy_rows.
        if (event.action !== 'cut') return;
        host_bridge.postMessage({
            type: 'showWarning',
            message: `Nothing was cut: ${event.selected.toLocaleString('en-US')} rows are more than a cut can take `
                + `(${native_copy_row_limit.toLocaleString('en-US')}). Select fewer rows, or copy them instead.`,
        });
    }, [native_copy_row_limit]);
    // Glide reads a cell of an unloaded row as a blank unless an edit gives
    // its value. A native cut of any unloaded row is refused: pasted, its
    // blanks would overwrite the destination (and, where the row kept its
    // identity, clear the source), and the cut must fill the clipboard inside
    // its event, so it cannot wait for rows to load. A native copy says when a
    // copied cell read that blank, as the guarded copy does. That includes a
    // merge whose anchor page was evicted: the label it paints comes from a
    // paint-only sample, never copied. Covered merge cells copy blank anyway.
    const on_copy_rows = useCallback((event: {
        readonly action: 'copy' | 'cut';
        readonly rows: readonly { readonly start: number; readonly end: number }[];
        readonly columns: readonly number[];
        readonly copied: number;
        readonly selected: number;
    }): boolean => {
        // First, before anything is read: the host answered rows unavailable
        // (the file changed on disk), so every row on screen is outdated.
        // Nothing is copied or cut, and the guarded copy's message says why.
        if (report_rows_unavailable()) return false;
        const cut = event.action === 'cut';
        let non_resident = false;
        // A withheld Parquet or .dta row reads as a blank stand-in.
        let withheld = false;
        for (const { start, end } of event.rows) {
            for (let row = start; row <= end && !non_resident && !(cut && withheld); row++) {
                const projected = pending_projection.row_at(row);
                if (projected !== undefined && projected.kind !== 'source') continue;
                const source_display_row = projected?.kind === 'source' ? projected.sourceDisplayRow : row;
                if (get_row_ref.current(source_display_row) !== undefined) {
                    withheld ||= is_row_withheld(source_display_row);
                    continue;
                }
                if (cut) {
                    non_resident = true;
                    break;
                }
                const source_row = projected?.kind === 'source'
                    ? projected.identity?.sourceRow ?? get_source_row(source_display_row)
                    : get_source_row(source_display_row);
                const covered = merge_index.row_lookup(row);
                non_resident = event.columns.some((column) => {
                    if (covered(column)) return false;
                    const source_column = source_column_for_display(column);
                    // A Pending Column's cell is read by its row's key.
                    if (source_column === undefined) return pending_column_row_target(row) === undefined;
                    const entry = source_row === undefined
                        ? undefined
                        : store.get(cell_key(source_row, source_column));
                    return entry === undefined || !dirty_entry_value_dimension_present(entry);
                });
            }
            if (non_resident || (cut && withheld)) break;
        }
        if (cut) {
            if (!non_resident && !withheld) return true;
            host_bridge.postMessage({
                type: 'showWarning',
                message: non_resident ? NATIVE_CUT_UNLOADED_MESSAGE : NATIVE_CUT_WITHHELD_MESSAGE,
            });
            return false;
        }
        const message = copy_truncation_message({
            rowCapped: event.copied < event.selected,
            nonResident: non_resident,
            rowCap: event.copied,
            withheld,
        });
        if (message !== null) host_bridge.postMessage({ type: 'showWarning', message });
        return true;
    }, [
        get_source_row, is_row_withheld, merge_index, pending_column_row_target, pending_projection,
        report_rows_unavailable, source_column_for_display, store,
    ]);

    // Whole visible sheet with a header row (delegates to copy_rect, so the same
    // clipboard-failure and truncation handling applies). Because this copies
    // rows the user may never have scrolled into view — "Copy sheet" can target
    // a sheet that was just switched to, whose pages are still in flight — load
    // the full range (bounded by the copy cap) before serializing, so the copy
    // doesn't come back blank with a "scroll to load" warning it can't act on.
    // Measured-text sheets are read-only, with no merges or edits to overlay.
    const copied_line_bytes = useCallback((display_row: number, has_previous: boolean): number => {
        const projected = pending_projection.row_at(display_row);
        const cells = get_row(projected?.kind === 'source' ? projected.sourceDisplayRow : display_row);
        return tsv_line_bytes(copy_columns.map((column) => {
            const cell = cells?.[column];
            return cell == null ? '' : copied_cell_text(cell, show_formatting);
        }), has_previous);
    }, [copy_columns, get_row, pending_projection, show_formatting]);
    const copy_sheet = useCallback(async () => {
        if (row_count === 0 || display_column_count === 0) return;
        // A page carries every source column even when most are hidden, so the
        // load budget must use the resident row width as well as the TSV width.
        // The row weight is read when it is used: a Parquet or .dta sheet's can
        // rise while its rows load.
        const row_limit = () => max_copy_rows_for_columns(Math.max(
            display_column_count,
            sheet_meta.columnCount,
        ), undefined, undefined, get_row_bytes());
        // Restarts in a row that made the pages no smaller; every repage does,
        // so this only guards against a loop.
        let stalled = 0;
        for (;;) {
            const revision = repage_count();
            const page_size = get_page_size();
            const copy_row_limit = row_limit();
            const copy_row_count = Math.min(row_count, copy_row_limit);
            // Keep an operation-owned hold through synchronous serialization. Two
            // concurrent copies can have their load waiters settle together; without
            // separate pins, the first copy's trim could evict the second's rows.
            const residency_pins: symbol[] = [];
            // The source-display rows behind display rows [start, end]: after a
            // move they are not the numeric prefix, and can lie far apart.
            // Resolves false when the load was cleared (a sheet switch or
            // reload) or its pages shrank.
            const load = async (start: number, end: number): Promise<boolean> => {
                const intervals = pending_projection.source_display_intervals([{ start, end }]);
                residency_pins.push(...intervals.map((interval) => pin_rows(interval.start, interval.end)));
                return (await Promise.all(intervals.map((interval) =>
                    ensure_rows_loaded(interval.start, interval.end, 'abandon')))).every(Boolean);
            };
            let repaged = false;
            try {
                let rows_to_copy: number | undefined = copy_row_count;
                if (sheet_meta.pagedByMeasuredText) {
                    // A Parquet or .dta row weight can lag its text (rows that
                    // share one long value fit every page), so the rows are
                    // loaded a few pages at a time and loading stops once what
                    // they copy reaches the copy budget.
                    rows_to_copy = undefined;
                    const header = copy_header(copy_columns);
                    let bytes = header === undefined ? 0 : tsv_line_bytes(header, false);
                    const chunk_rows = Math.max(1, page_size * COPY_SHEET_CHUNK_PAGES);
                    for (let start = 0; start < copy_row_count && rows_to_copy === undefined; start += chunk_rows) {
                        const end = Math.min(copy_row_count, start + chunk_rows) - 1;
                        if (!await load(start, end)) break;
                        for (let row = start; row <= end; row++) {
                            bytes += copied_line_bytes(row, header !== undefined || row > 0);
                            if (bytes > DEFAULT_MAX_COPY_SOURCE_BYTES) {
                                rows_to_copy = Math.max(1, row);
                                break;
                            }
                        }
                        if (end === copy_row_count - 1) rows_to_copy ??= copy_row_count;
                    }
                } else if (!await load(0, copy_row_count - 1)) {
                    rows_to_copy = undefined;
                }
                // A sheet switch or reload cleared the cache mid-load: abandon the
                // copy rather than overwrite the clipboard with a now-empty grid.
                if (rows_to_copy === undefined) {
                    repaged = repage_count() !== revision;
                    if (!repaged && report_rows_unavailable()) return;
                } else {
                    // A raise that kept the page size leaves these rows
                    // loaded; the copy still keeps to the raised budget.
                    copy_rect({
                        x: 0,
                        y: 0,
                        width: display_column_count,
                        height: row_count,
                    }, true, Math.min(rows_to_copy, row_limit()));
                }
            } finally {
                // The TSV is materialized synchronously before the clipboard promise
                // starts, so bulk-loaded pages no longer need waiter protection.
                for (const pin of residency_pins) unpin_rows(pin);
                trim_rows();
            }
            if (!repaged) return;
            stalled = get_page_size() < page_size ? 0 : stalled + 1;
            if (stalled > MAX_REPAGE_RETRIES) {
                host_bridge.postMessage({
                    type: 'showWarning',
                    message: 'Nothing was copied: this sheet\'s rows kept proving heavier than expected while they loaded. '
                        + 'Copy the sheet again.',
                });
                return;
            }
        }
    }, [
        copied_line_bytes,
        copy_columns,
        copy_header,
        copy_rect,
        display_column_count,
        ensure_rows_loaded,
        get_page_size,
        get_row_bytes,
        pending_projection,
        pin_rows,
        repage_count,
        row_count,
        sheet_meta.columnCount,
        sheet_meta.pagedByMeasuredText,
        trim_rows,
        unpin_rows,
    ]);

    // Publish sheet-tab actions to App, mirroring the grid_focus_ref bridge. The
    // sheet_index lets App reject a stale handle during a keyed remount.
    useEffect(() => {
        if (!grid_actions_ref) return;
        const handle: GridActionsHandle = {
            sheet_index,
            select_all,
            copy_sheet,
            copy_selection,
            find,
            cancel_find,
            scan_row_fits,
            cancel_row_fit_scan,
        };
        grid_actions_ref.current = handle;
        return () => {
            if (grid_actions_ref.current === handle) grid_actions_ref.current = null;
        };
    }, [
        cancel_find,
        cancel_row_fit_scan,
        copy_selection,
        copy_sheet,
        find,
        grid_actions_ref,
        scan_row_fits,
        select_all,
        sheet_index,
    ]);

    const hide_source_column = useCallback((source_column: number) => {
        if (display_column_count === 1) {
            // The projection update removes Glide entirely, so ContextMenu's normal
            // grid restoration has no target.
            suppress_menu_restore_ref.current = true;
            on_hide_column(source_column);
            window.setTimeout(on_focus_columns, 0);
            return;
        }
        on_hide_column(source_column);
    }, [display_column_count, on_focus_columns, on_hide_column]);

    const discard_edit = useCallback(
        (row: number, display_column: number, source_column: number) => {
            if (edit_admission_is_fenced() || save_in_flight_ref.current
                || (gestures_admitted !== undefined && !gestures_admitted())) return;
            const projected = pending_projection.row_at(row);
            // A Pending Tail Removal is a review snapshot, not the source row
            // currently occupying the same numeric display coordinate. Under a
            // transform that coordinate can resolve to an unrelated retained
            // row, so no mutating cell action may fall through to source lookup.
            if (projected?.kind === 'removal') return;
            const row_identity: RowIdentity | undefined = projected?.kind === 'pending'
                || projected?.kind === 'replacement'
                ? { kind: 'pending', pendingRowId: projected.row.id }
                : (() => {
                    // Source-keyed, so resolve the row's identity. A dirty cell was
                    // resident when committed, but its page may since be evicted.
                    const source_display_row = projected?.kind === 'source'
                        ? projected.sourceDisplayRow
                        : row;
                    const source_row = get_source_row(source_display_row);
                    return source_row === undefined
                        ? undefined
                        : { kind: 'source', sourceRow: source_row };
                })();
            if (row_identity === undefined) return;
            if (refuse_waiting_paste_rows([
                row_identity.kind === 'pending' ? row_identity.pendingRowId : undefined,
            ])) return;
            const before = pending_store.snapshot();
            const plan = plan_pending_move_discard(
                store.snapshot(),
                before,
                [{ rowIdentity: row_identity, sourceColumn: source_column }],
            );
            if (plan.count === 0) return;
            const after = pending_changes_after_move_discard(before, plan);
            const source_staging = store.stage_writes(
                edit_session_id,
                [...plan.sourceKeys].map((key) => ({ key, entry: undefined })),
                true,
            );
            const pending_staging = pending_store.stage_replace(
                edit_session_id,
                before,
                after,
                true,
            );
            if (source_staging === undefined || pending_staging === undefined) return;
            const staged: StagedMutation[] = [source_staging, pending_staging];
            // Preserve the existing undoable single-pending-cell behavior. A
            // cross-store cut discard is deliberately not recorded until cell
            // history can restore both stores as one action; recording only the
            // structural half would recreate the data-loss state this closure
            // prevents.
            if (plan.sourceKeys.size === 0 && history_capture !== undefined) {
                const changes = pending_row_history_changes(
                    history_capture.worksheet,
                    before,
                    after,
                );
                if (changes.length > 0) {
                    staged.push(history_capture.history.stage_record({
                        label: 'Discard cell edit',
                        changes,
                    }));
                }
            }
            if (!commit_staged_transaction(staged)) return;
            const damage = plan.cells.flatMap((cell) => {
                const display_row = pending_projection.display_row_for_identity(cell.rowIdentity);
                const display_col = display_column_for_source(cell.sourceColumn);
                return display_row === undefined || display_col === undefined
                    ? []
                    : [{ cell: [display_col, display_row] as Item }];
            });
            grid_ref.current?.updateCells(damage.length > 0
                ? damage
                : [{ cell: [display_column, row] }]);
        },
        [
            display_column_for_source,
            edit_admission_is_fenced,
            edit_session_id,
            get_source_row,
            gestures_admitted,
            history_capture,
            pending_projection,
            pending_store,
            save_in_flight_ref,
            store,
        ],
    );

    /** The cell whose hyperlink is being edited, snapshotted at menu-click time
     *  along with the link the dialog opens with. Null when no dialog is up. */
    const [hyperlink_dialog, set_hyperlink_dialog] = useState<{
        row: number;
        display_col: number;
        source_col: number;
        row_identity: RowIdentity;
        edit_session_id: string;
        initial: CellHyperlink | null;
    } | null>(null);

    const release_hyperlink_dialog_pin = useCallback(() => {
        const pin = hyperlink_dialog_pin_ref.current;
        if (pin === null) return;
        hyperlink_dialog_pin_ref.current = null;
        unpin_rows_ref.current(pin);
    }, []);
    useEffect(() => () => release_hyperlink_dialog_pin(), [release_hyperlink_dialog_pin]);

    const open_hyperlink_dialog = useCallback(
        (row: number, display_col: number, source_col: number) => {
            const projected = pending_projection.row_at(row);
            if (projected?.kind === 'removal') return;
            const row_identity: RowIdentity | undefined = projected?.kind === 'pending'
                || projected?.kind === 'replacement'
                ? projected.identity
                : projected?.kind === 'source'
                    ? projected.identity
                    : (() => {
                        const source_row = get_source_row(row);
                        return source_row === undefined
                            ? undefined
                            : { kind: 'source' as const, sourceRow: source_row };
                    })();
            if (row_identity === undefined || edit_session_id === undefined) return;
            release_hyperlink_dialog_pin();
            if (row_identity.kind === 'source') {
                const loader_row = projected?.kind === 'source'
                    ? projected.sourceDisplayRow
                    : row;
                hyperlink_dialog_pin_ref.current = pin_rows_ref.current(loader_row, loader_row);
            }
            set_hyperlink_dialog({
                row,
                display_col,
                source_col,
                row_identity,
                edit_session_id,
                initial: cell_hyperlink(display_col, row) ?? null,
            });
        },
        [
            cell_hyperlink,
            edit_session_id,
            get_source_row,
            pending_projection,
            release_hyperlink_dialog_pin,
        ],
    );

    const close_hyperlink_dialog = useCallback(() => {
        release_hyperlink_dialog_pin();
        set_hyperlink_dialog(null);
        grid_ref.current?.focus();
    }, [release_hyperlink_dialog_pin]);

    const restore_focus_after_hyperlink_unmount = useCallback(() => {
        const epoch = ++hyperlink_focus_restore_epoch_ref.current;
        // Child layout cleanup runs before this commit installs the replacement
        // session's refs. A microtask observes that committed state without
        // guessing how long rendering takes.
        window.queueMicrotask(() => {
            if (hyperlink_focus_restore_epoch_ref.current !== epoch) return;
            if (!editable_cells_ref.current) return;
            const active = document.activeElement;
            const has_surviving_target = active instanceof HTMLElement
                && active !== document.body
                && active !== document.documentElement
                && active.isConnected;
            if (!has_surviving_target) focus_grid();
        });
    }, [focus_grid]);
    useEffect(() => () => {
        hyperlink_focus_restore_epoch_ref.current += 1;
    }, []);

    const hyperlink_dialog_admitted = editing_session_held
        && csv_editable
        && edit_session_id !== undefined
        && hyperlink_dialog?.edit_session_id === edit_session_id
        && !close_barrier_active;

    // A stable GridShell can outlive the edit session that opened this dialog.
    // Remove the stale draft only when that admission actually ends; temporary
    // save/highlight locks must preserve it until request_save can fold it.
    useEffect(() => {
        if (hyperlink_dialog_admitted) return;
        release_hyperlink_dialog_pin();
        set_hyperlink_dialog(null);
    }, [hyperlink_dialog_admitted, release_hyperlink_dialog_pin]);

    const apply_hyperlink = useCallback(
        (next: CellHyperlink | null) => {
            const target = hyperlink_dialog;
            // Same admission gate as every other mutation path here. Past the
            // close barrier `post_pending_edits` refuses to publish, so a link
            // committed after it would sit in the store and never reach the
            // host — a silently dropped edit rather than a refused one.
            if (
                !target
                || target.edit_session_id !== edit_session_id_ref.current
                || !editable_cells_ref.current
                || edit_admission_is_fenced()
                || save_in_flight_ref.current
                || (gestures_admitted !== undefined && !gestures_admitted())
            ) return false;
            const pending_row_id = target.row_identity.kind === 'pending'
                ? target.row_identity.pendingRowId
                : undefined;
            if (refuse_waiting_paste_rows([pending_row_id])) return false;
            const pending_before = pending_row_id === undefined
                ? undefined
                : pending_store.snapshot();
            const refusal_before = envelope_refusal_sequence_ref.current;
            const committed = pending_row_id === undefined
                ? commit_hyperlinks([{
                    source_row: (target.row_identity as Extract<
                        RowIdentity,
                        { kind: 'source' }
                    >).sourceRow,
                    source_col: target.source_col,
                    movedLink: moved_links.get(cell_key(
                        (target.row_identity as Extract<RowIdentity, { kind: 'source' }>).sourceRow,
                        target.source_col,
                    )),
                    value: next,
                }])
                : (() => {
                    const row = stored_pending_rows(pending_store.snapshot()).find(
                        (candidate) => candidate.id === pending_row_id,
                    );
                    if (!row) return false;
                    return pending_store.set_hyperlink(
                        edit_session_id,
                        row.id,
                        target.source_col,
                        next,
                    );
                })();
            if (!committed) {
                if (envelope_refusal_sequence_ref.current !== refusal_before) {
                    show_pending_size_warning();
                }
                return false;
            }
            if (pending_before !== undefined) {
                record_pending_row_gesture(
                    next === null ? 'Remove hyperlink' : 'Edit hyperlink',
                    pending_before,
                    pending_store.snapshot(),
                );
            }
            release_hyperlink_dialog_pin();
            set_hyperlink_dialog(null);
            grid_ref.current?.focus();
            // Damage explicitly: a link change on an already-dirty cell leaves
            // the dirty key set unchanged, so the tint effect below sees no
            // transition and would never repaint the new link presentation.
            // Through the same source-keyed pipeline as every other such
            // repaint, so one source row showing at several display rows — and
            // a merge whose anchor is off-screen — are handled here too.
            const cells = target.row_identity.kind === 'source'
                ? source_key_damage(
                    new Set([`${target.row_identity.sourceRow}:${target.source_col}`]),
                    visible_ref.current,
                    display_column_for_source,
                    source_row_for_projected_display,
                    merged_ranges,
                ).map(({ cell }) => ({ cell: cell as Item }))
                : [{ cell: [target.display_col, target.row] as Item }];
            if (cells.length > 0) grid_ref.current?.updateCells(cells);
            return true;
        },
        [
            refuse_waiting_paste_rows,
            commit_hyperlinks,
            moved_links,
            display_column_for_source,
            edit_admission_is_fenced,
            gestures_admitted,
            source_row_for_projected_display,
            hyperlink_dialog,
            merged_ranges,
            pending_store,
            record_pending_row_gesture,
            release_hyperlink_dialog_pin,
            save_in_flight_ref,
            show_pending_size_warning,
        ],
    );

    const apply_column_sort = useCallback((
        source_column: number,
        direction: SortDirection,
        append: boolean,
    ) => {
        if (!transform_sections || transform_choice_pending || inserted_rows_lock) return;
        on_transform_change({
            ...requested_transform_state,
            sort: append
                ? append_sort(requested_transform_state.sort, source_column, direction)
                : replace_sort(source_column, direction),
        });
    }, [
        inserted_rows_lock,
        on_transform_change,
        requested_transform_state,
        transform_choice_pending,
        transform_sections,
    ]);

    const clear_filter_on_column = useCallback((source_column: number) => {
        if (!transform_sections || transform_choice_pending) return;
        on_transform_change({
            ...requested_transform_state,
            filters: requested_transform_state.filters.filter((entry) =>
                entry.colIndex !== source_column),
        });
    }, [
        on_transform_change,
        requested_transform_state,
        transform_choice_pending,
        transform_sections,
    ]);

    const hide_source_columns_multi = useCallback((source_columns: number[]) => {
        if (source_columns.length >= display_column_count) {
            // Hiding every visible column removes Glide, so ContextMenu's normal
            // grid restoration has no target (mirrors hide_source_column).
            suppress_menu_restore_ref.current = true;
            on_hide_columns(source_columns);
            window.setTimeout(on_focus_columns, 0);
            return;
        }
        on_hide_columns(source_columns);
    }, [display_column_count, on_focus_columns, on_hide_columns]);

    // Multi-column sort: replace the entire sort with one key per selected
    // column, in display order, all in the same direction.
    const apply_multi_column_sort = useCallback((
        source_columns: number[],
        direction: SortDirection,
    ) => {
        if (!transform_sections || transform_choice_pending || inserted_rows_lock) return;
        if (source_columns.length === 0) return;
        on_transform_change({
            ...requested_transform_state,
            sort: source_columns.map((colIndex) => ({ colIndex, direction })),
        });
    }, [
        inserted_rows_lock,
        on_transform_change,
        requested_transform_state,
        transform_choice_pending,
        transform_sections,
    ]);

    // A Pending Column has no source column: focusing it leaves sort and
    // filter shortcuts with none to act on.
    const focus_header_column = useCallback((display_column: number) => {
        const source_column = source_column_for_display(display_column);
        if (source_column !== undefined || projected_columns[display_column]?.identity.kind === 'pending') {
            focused_source_column_ref.current = source_column;
        }
    }, [projected_columns, source_column_for_display]);

    const select_header_column = useCallback((display_column: number) => {
        const source_column = source_column_for_display(display_column);
        if (source_column === undefined && projected_columns[display_column]?.identity.kind !== 'pending') return;
        focused_source_column_ref.current = source_column;
        write_grid_selection({
            columns: CompactSelection.fromSingleSelection(display_column),
            rows: CompactSelection.empty(),
        });
    }, [projected_columns, source_column_for_display, write_grid_selection]);

    const on_header_context_menu = useCallback((
        display_column: number,
        event: HeaderClickedEventArgs,
    ) => {
        event.preventDefault();
        header_drag_ref.current = null;
        const source_column = source_column_for_display(display_column);
        if (source_column === undefined && projected_columns[display_column]?.identity.kind !== 'pending') return;
        suppress_menu_restore_ref.current = false;
        const x = event.bounds.x + event.localEventX;
        const y = event.bounds.y + event.localEventY;
        // Right-clicking inside a multi-column selection keeps it and opens the
        // range menu (mirrors the row-marker menu); outside, collapse to the
        // clicked column as before.
        if (grid_selection_contains_column(grid_selection_ref.current, display_column)) {
            const display_cols = [...grid_selection_ref.current.columns]
                .filter((column) => column >= 0 && column < projected_columns.length);
            if (display_cols.length > 1) {
                const { source_cols } = selected_source_columns(
                    grid_selection_ref.current,
                    source_column_for_display,
                );
                if (source_column !== undefined) focused_source_column_ref.current = source_column;
                hide_cell_tooltip();
                set_context_menu({
                    kind: 'multi-column',
                    x,
                    y,
                    display_cols,
                    source_cols,
                    structure: resolve_column_structure_selection(projected_columns, display_cols),
                });
                return;
            }
        }
        select_header_column(display_column);
        hide_cell_tooltip();
        set_context_menu({
            kind: 'header',
            x,
            y,
            display_col: display_column,
            source_col: source_column,
            structure: resolve_column_structure_selection(projected_columns, [display_column]),
        });
    }, [hide_cell_tooltip, projected_columns, select_header_column, source_column_for_display]);

    // Glide gives no clientX/clientY — derive them from the cell bounds plus the
    // in-cell offset. Right-clicking outside the current selection collapses it to
    // the clicked cell (merge-snapped), matching native grid behavior.
    const on_cell_context_menu = useCallback(
        (cell: Item, event: CellClickedEventArgs) => {
            event.preventDefault();
            const [col, row] = cell;
            if (col < 0) {
                row_markers.on_context_menu(row, event);
                return;
            }
            const { cell: anchor, range: anchor_range } = expand_glide_selection(
                cell,
                { x: col, y: row, width: 1, height: 1 },
                merges,
            );
            const [anchor_col, anchor_row] = anchor;

            const inside = grid_selection_contains_cell(
                grid_selection_ref.current,
                col,
                row,
            );
            if (!inside) {
                // Use the merge-expanded range so right-clicking any covered cell
                // selects (and highlights) the whole merge block, not just 1x1.
                select_rect(anchor, anchor_range);
            }

            hide_cell_tooltip();
            set_context_menu({
                kind: 'cell',
                x: event.bounds.x + event.localEventX,
                y: event.bounds.y + event.localEventY,
                row: anchor_row,
                display_col: anchor_col,
                source_col: source_column_for_display(anchor_col),
            });
        },
        [hide_cell_tooltip, merges, row_markers, select_rect, source_column_for_display],
    );

    const dismiss_context_menu = useCallback(() => set_context_menu(null), []);

    // A menu on a sheet whose menus carry editing items — rows and columns to
    // insert, delete, or move; a link or a header to change — acquires the
    // session as it opens, so those items act on the first click. Quietly: the
    // user asked for a menu, and a refusal only leaves the items unavailable.
    const menu_open = context_menu !== null;
    const menu_offers_edits = structural_support !== undefined || edit_syntax === 'markdown';
    // Its items are those the session permits, shown from the moment it opens:
    // an item the grant would add mid-menu moves the rest under the pointer.
    // Until the grant lands they are disabled; a refusal leaves them so.
    const menu_session_coming = menu_lists_edit_armed && menu_offers_edits;
    const menu_edits_shown = menu_lists_editable_cells || menu_session_coming;
    const transform_menu_sections = transform_sections || transform_waits_for_claim;
    // Which items a menu offers follows the rules asked for. Whether the sort
    // and filter items are disabled is `transform_choice_pending`: a replay or
    // a restore in flight, not the person's own request or a hide.
    const menu_transform_state = requested_transform_state;
    // Hide rows is a choice of the view action like a sort or filter: held
    // only by a replay or a restore in flight, not by the person's own request.
    const hide_rows_disabled_reason = inserted_rows_lock
        ? INSERTED_ROWS_TRANSFORM_MESSAGE
        : transform_choice_pending ? STRUCTURE_BUSY_MESSAGE : undefined;
    // Asked again when a sort or filter settles: one in flight is refused.
    useEffect(() => {
        if (menu_open && edit_armed && menu_offers_edits && !transform_pending) {
            // The menu may close before the grant lands, when the request
            // still counts as busy: ask again once it settles.
            void ensure_edit_session(true).finally(notify_session_idle);
        }
    }, [edit_armed, ensure_edit_session, menu_offers_edits, menu_open, notify_session_idle, transform_pending]);

    // Surfaces that hold the session open with nothing unsaved behind them.
    // When the last one closes, App is told the session may be empty.
    const session_surface_open = menu_open
        || hyperlink_dialog !== null
        || rename_column !== null
        || rename_pending_column !== null
        || append_dock_open
        || composer_open;
    useLayoutEffect(() => {
        session_surface_open_ref.current = session_surface_open;
    }, [session_surface_open]);
    useEffect(() => {
        if (!session_surface_open) notify_session_idle();
    }, [notify_session_idle, session_surface_open]);

    /** The cell's external-link URL, pre-validated for immediate feedback
     *  (the host re-validates before anything reaches the OS opener).
     *  Internal links are render-only in v1, so they yield null here too. */
    const external_link_url = useCallback(
        (display_column: number, row: number): string | null => {
            const link = cell_hyperlink(display_column, row);
            if (link?.kind !== 'external') return null;
            return parse_http_external_url(link.target);
        },
        [cell_hyperlink],
    );

    const open_external_url = useCallback((url: string) => {
        host_bridge.postMessage({ type: 'openExternal', url });
    }, []);

    // Ctrl/Cmd+click on a linked cell opens the link; everything else falls
    // through to the row-marker click logic this wraps.
    const on_cell_clicked = useCallback(
        (cell: Item, event: CellClickedEventArgs) => {
            const [display_column, row] = cell;
            if (
                display_column >= 0
                && (event.ctrlKey || event.metaKey)
                && !event.shiftKey
                && event.button === 0
            ) {
                const url = external_link_url(display_column, row);
                if (url !== null) {
                    event.preventDefault();
                    open_external_url(url);
                    return;
                }
            }
            row_markers.on_cell_clicked(cell, event);
        },
        [external_link_url, open_external_url, row_markers],
    );

    // What Glide calls for the paste it is running, run as that paste: under
    // the ticket it took when its event arrived (`admit_paste`). A paste made
    // before a press of Undo or Redo is then admitted at each of its steps,
    // and one made while a press waits is refused at the first.
    const on_cells_edited_for_glide = useCallback(
        (items: readonly EditListItem[], source: CellEditSource, paste_id?: PasteId): boolean | 'refused' | 'stopped' => {
            if (source !== 'paste') return on_cells_edited(items, source);
            const running = paste_ticket_for(paste_id);
            const admitted = running?.admitted;
            // First: the host answered rows unavailable while the paste waited
            // (the file changed on disk), so the rows it vetted are outdated.
            if (admitted !== undefined && report_rows_unavailable()) return 'stopped';
            if (
                admitted !== undefined
                && (admitted.changed
                    || store.snapshot() !== admitted.edits
                    || pending_store.snapshot() !== admitted.pending)
            ) {
                host_bridge.postMessage({ type: 'showWarning', message: NATIVE_PASTE_CHANGED_MESSAGE });
                return 'stopped';
            }
            const edits_before = store.snapshot();
            const pending_before = pending_store.snapshot();
            const history_before = history_store?.snapshot();
            let result: boolean | 'refused';
            const warnings_before = warnings_posted_count();
            // Its own appended rows are the ones this write records.
            committing_paste_ref.current = running;
            try {
                result = run_with_ticket(running?.ticket, () => on_cells_edited(items, source));
            } catch (error) {
                // Glide rolls back the paste's appended rows when this throws,
                // so it throws only for a paste that applied nothing. One whose
                // edits or Undo entry landed first is kept, and the error is
                // reported apart.
                if (store.snapshot() !== edits_before || history_store?.snapshot() !== history_before) {
                    if (running !== undefined) running.edited = true;
                    queueMicrotask(() => { throw error; });
                    return true;
                }
                // Nothing landed: undo what it set on pending rows on the way.
                if (pending_store.snapshot() !== pending_before) {
                    const restore = pending_store.stage_replace(edit_session_id, pending_store.snapshot(), pending_before);
                    if (restore?.valid()) {
                        restore.commit();
                        restore.notify();
                    }
                }
                throw error;
            } finally {
                committing_paste_ref.current = undefined;
            }
            // Refused, and already said why: Glide rolls back without a
            // message of its own, which would say the table is busy.
            if (result === 'refused' && warnings_posted_count() !== warnings_before) return 'stopped';
            // Taken (or a paste of what the cells already hold): not unrecorded.
            if (result !== 'refused' && running !== undefined) running.edited = true;
            return result;
        },
        [
            edit_session_id, history_store, on_cells_edited, paste_ticket_for, pending_store,
            report_rows_unavailable, run_with_ticket, store,
        ],
    );
    // Glide writes nothing to a cell of an unloaded row (it has no source
    // identity, so it reads as refused), and only a cut counts that missing
    // write as an incomplete paste. So the whole rectangle is admitted here,
    // before Glide appends a row or writes a cell: every existing destination
    // row it covers, and every row a cut moves from, must be loaded with its
    // cells. Rows the paste appends are not checked (they do not exist yet),
    // nor are rows whose destination cells are all covered merge cells, which
    // take no write. Pending rows live in the store, so they are loaded.
    // Admitted, the rows it vetted are pinned until the paste ends: Glide can
    // await the host for appended rows before it writes, and an eviction in
    // that wait would drop part of the paste.
    const loaded_paste_rows = useCallback((
        target: Item,
        values: readonly (readonly string[])[],
        cut_sources: readonly PasteCutSource[] | undefined,
        running: PasteTicket | undefined,
    ): boolean => {
        // First: the host answered rows unavailable (the file changed on
        // disk), so every resident source row is outdated.
        if (report_rows_unavailable()) return false;
        const projection = pending_projection_ref.current;
        const page_size = get_page_size();
        const max_pages = get_max_resident_pages();
        // The loader rows (source-display rows) the paste reads or writes.
        const loader_rows = new Set<number>();
        const pages = new Set<number>();
        let unloaded: string | undefined;
        let withheld = false;
        // The display rows of the source-backed rows it depends on, and their span.
        const depended_rows = new Set<number>();
        let first_row = Infinity;
        let last_row = -Infinity;
        // Note a source-backed row the paste depends on; false for a pending
        // or removed row (the store holds it, or it takes no write).
        const depend_on = (row: number, unloaded_message: string): boolean => {
            const projected = projection.row_at(row);
            if (projected !== undefined && projected.kind !== 'source') return false;
            const source_display_row = projected?.kind === 'source' ? projected.sourceDisplayRow : row;
            loader_rows.add(source_display_row);
            depended_rows.add(row);
            first_row = Math.min(first_row, row);
            last_row = Math.max(last_row, row);
            pages.add(Math.floor(source_display_row / page_size));
            // First: a workbook's heavy row is a resident page that stops
            // short of it, which reads as no row but will never load.
            if (is_row_withheld(source_display_row)) withheld = true;
            else if (get_row_ref.current(source_display_row) === undefined) unloaded ??= unloaded_message;
            return true;
        };
        // More pages than the cache keeps, and no view that keeps them all:
        // no scrolling loads them together. The loader never evicts the pages
        // of the rows in view (whole pages, so rows just outside it can be
        // kept too), nor those of the anchors of merges reaching into it
        // (`load_view_rows`, which keeps only so many for heavy rows).
        const view_rows = visible_ref.current.height;
        const heavy = (sheet_meta.estimatedRowBytes ?? 0) > 0;
        const anchor_cap = heavy ? MAX_HEAVY_VIEW_ANCHORS : vertical_merged_ranges.length;
        const loader_page_of = (display_row: number): number | undefined => {
            const at = projection.row_at(display_row);
            const loader_row = at === undefined ? display_row : at.kind === 'source' ? at.sourceDisplayRow : undefined;
            return loader_row === undefined ? undefined : Math.floor(loader_row / page_size);
        };
        /**
         * Whether the view of `view_rows` rows from `start` keeps every page
         * the paste needs, given the merges anchored above `start` that
         * reach into it.
         */
        const view_keeps = (start: number, reaching: Iterable<{ readonly y: number }>): boolean => {
            const kept = new Set<number>();
            const end = Math.min(projection.rowCount, start + view_rows);
            for (let row = start; row < end; row++) {
                const page = loader_page_of(row);
                if (page !== undefined) kept.add(page);
            }
            const anchor_pages = new Set<number>();
            for (const merge of reaching) {
                paste_fit_counters.merges_visited += 1;
                const page = loader_page_of(merge.y);
                if (page !== undefined && !kept.has(page)) anchor_pages.add(page);
            }
            if (anchor_pages.size > anchor_cap) return false;
            for (const page of pages) {
                if (!kept.has(page) && !anchor_pages.has(page)) return false;
            }
            return true;
        };
        const fits_one_view = (): boolean => {
            if (view_rows <= 0) return false;
            // More pages than any view keeps (one per row, one per anchor).
            if (pages.size > view_rows + anchor_cap) return false;
            const tallest_merge = vertical_merged_ranges.reduce((tallest, merge) => Math.max(tallest, merge.height), 1);
            // Every view that could reach a row of the paste, through a page or
            // a merge. Past a bound of work, not proved not to fit: said as
            // rows to scroll through, never as a range too large.
            const first_start = Math.max(0, first_row - view_rows - page_size - tallest_merge);
            const last_start = last_row;
            if ((last_start - first_start + 1) * view_rows > 2_000_000) return true;
            // The merges reaching into each view, swept once as its start
            // moves down: those anchored above it that span it.
            const near = vertical_merged_ranges
                .filter((merge) => merge.y < last_start && merge.y + merge.height > first_start)
                .sort((left, right) => left.y - right.y);
            const reaching = new Set<(typeof near)[number]>();
            let next = 0;
            for (let start = first_start; start <= last_start; start++) {
                while (next < near.length && near[next].y < start) reaching.add(near[next++]);
                for (const merge of reaching) {
                    if (merge.y + merge.height <= start) reaching.delete(merge);
                }
                if (view_keeps(start, reaching)) return true;
            }
            return false;
        };
        const too_many = () => pages.size > max_pages && !fits_one_view();
        // Settled for good once its pages are more than any view keeps: one
        // page per row in view and one per anchor. Pages only grow.
        const settled_too_many = () => pages.size > max_pages && pages.size > view_rows + anchor_cap;
        const first_column = Math.max(0, target[0]);
        const end_row = Math.min(projection.rowCount, target[1] + values.length);
        // Stops once the outcome is fixed: a held-back row, or an unloaded one
        // among more rows than can be loaded together.
        for (
            let row = Math.max(0, target[1]);
            row < end_row && !withheld && !(unloaded !== undefined && settled_too_many());
            row++
        ) {
            // This row's own clipboard cells, as Glide writes them: a short
            // row (or the empty one after a final line break) writes fewer.
            const end_column = Math.min(display_column_count, target[0] + values[row - target[1]].length);
            const covered = merge_index.row_lookup(row);
            let writes = false;
            for (let column = first_column; column < end_column && !writes; column++) {
                writes = !covered(column);
            }
            if (writes) depend_on(row, NATIVE_PASTE_UNLOADED_MESSAGE);
        }
        const seen = new Set<string>();
        for (const { rowIdentity, gridLocation } of cut_sources ?? []) {
            if (withheld) break;
            const key = rowIdentity.kind === 'source'
                ? `source:${rowIdentity.sourceRow}`
                : `pending:${rowIdentity.pendingRowId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            // A source row is found by identity only while it is resident, so
            // an evicted one is not found: where the cut left it, an unloaded
            // row is taken as it. A row the cut no longer finds otherwise is
            // refused, and said, when the move is applied (`on_cells_edited`).
            const row = projection.display_row_for_identity(rowIdentity);
            if (row !== undefined) {
                depend_on(row, NATIVE_PASTE_CUT_UNLOADED_MESSAGE);
                continue;
            }
            if (rowIdentity.kind !== 'source') continue;
            const at = projection.row_at(gridLocation[1]);
            const source_display_row = at?.kind === 'source' ? at.sourceDisplayRow : undefined;
            if (source_display_row !== undefined && get_row_ref.current(source_display_row) === undefined) {
                depend_on(gridLocation[1], NATIVE_PASTE_CUT_UNLOADED_MESSAGE);
            }
        }
        const failure = withheld
            ? NATIVE_PASTE_WITHHELD_MESSAGE
            : unloaded !== undefined && too_many()
                ? NATIVE_PASTE_TOO_MANY_ROWS_MESSAGE
                : unloaded;
        if (failure !== undefined) {
            host_bridge.postMessage({ type: 'showWarning', message: failure });
            return false;
        }
        if (running !== undefined) {
            running.admitted = {
                edits: store.snapshot(),
                pending: pending_store.snapshot(),
                changed: false,
            };
        }
        if (running !== undefined && loader_rows.size > 0) {
            const sorted = [...loader_rows].sort((a, b) => a - b);
            let run_start = sorted[0];
            for (let i = 1; i <= sorted.length; i++) {
                if (i < sorted.length && sorted[i] === sorted[i - 1] + 1) continue;
                (running.pins ??= []).push(pin_rows(run_start, sorted[i - 1]));
                run_start = sorted[i];
            }
        }
        return true;
    }, [
        display_column_count, get_max_resident_pages, get_page_size, is_row_withheld,
        merge_index, pending_store, pin_rows, report_rows_unavailable, sheet_meta.estimatedRowBytes, store,
        vertical_merged_ranges,
    ]);
    /**
     * Where the running paste's destination is now (`PasteDestination`), or
     * undefined when it can no longer be found whole: a row or column it named
     * is gone, they are no longer side by side in order, a row it would have
     * appended is now another row, or (for rows it could not name) the layout
     * moved. Glide asks once the clipboard is read and again once its new
     * rows are in; `allow_paste_for_glide` asks with the paste's size.
     */
    const paste_target_for_glide = useCallback((gesture_target: Item, paste_id?: PasteId): Item | undefined => {
        const running = paste_ticket_for(paste_id);
        const destination = running?.destination;
        if (destination === undefined) return gesture_target;
        const projection = pending_projection_ref.current;
        const unmoved = paste_topology_key_ref.current === destination.topologyKey;
        // The row it named is still there, as itself and not marked removed:
        // looking a removed source row up can find the row that replaced it.
        const still_there = (display_row: number, identity: RowIdentity): boolean => {
            const at = projection.row_at(display_row);
            const state = projection.row_state(display_row);
            return at !== undefined
                && at.kind !== 'removal'
                && state !== 'removed'
                && state !== 'tail-removal'
                && at.identity !== undefined
                && row_identities_equal(at.identity, identity);
        };
        const row = destination.rows.length > 0
            ? projection.display_row_for_identity(destination.rows[0])
            : unmoved ? destination.anchorRow : undefined;
        if (row !== undefined && destination.rows.length > 0 && !still_there(row, destination.rows[0])) return undefined;
        const column = projected_columns.findIndex((candidate) => candidate.key === destination.columns[0]);
        if (row === undefined || column < 0) return undefined;
        // A column marked removed stays in view, under its key, and takes no
        // write: a paste over it would land in part.
        if (projected_columns[column].state === 'removed') return undefined;
        const size = destination.size;
        if (size !== undefined) {
            const width = Math.min(size.columns, destination.columns.length);
            for (let offset = 1; offset < width; offset++) {
                const at = projected_columns[column + offset];
                if (at?.key !== destination.columns[offset] || at.state === 'removed') return undefined;
            }
            // Clipped at the right edge at its gesture: still clipped there,
            // not now writing into a column shown since.
            if (size.columns > destination.columns.length
                && column + destination.columns.length !== display_column_count) return undefined;
            const existing = Math.min(size.rows, destination.rowCount - destination.anchorRow);
            if (existing > destination.rows.length) return undefined;
            for (let offset = 1; offset < existing; offset++) {
                if (projection.display_row_for_identity(destination.rows[offset]) !== row + offset) return undefined;
                if (!still_there(row + offset, destination.rows[offset])) return undefined;
            }
            // Below them, rows it appends: none yet, its own, or ones the
            // pastes queued ahead of it appended.
            const own = running === undefined ? undefined : paste_appends_ref.current.get(running)?.rowIds;
            const appended_here = (id: string) => own?.has(id) === true
                || destination.ahead.some((earlier) => earlier.appendedRowIds?.has(id) === true);
            for (let offset = existing; offset < size.rows && row + offset < projection.rowCount; offset++) {
                const below = projection.row_at(row + offset)?.identity;
                if (below?.kind !== 'pending' || !appended_here(below.pendingRowId)) return undefined;
            }
        }
        return [column, row];
    }, [display_column_count, paste_ticket_for, projected_columns]);
    const allow_paste_for_glide = useCallback(
        (
            target: Item,
            values: readonly (readonly string[])[],
            cut_sources?: readonly PasteCutSource[],
            paste_id?: PasteId,
        ): boolean => run_with_ticket(paste_ticket_for(paste_id)?.ticket, () => {
            const running = paste_ticket_for(paste_id);
            // A paste the grid has no ticket for: its event was not aimed at
            // the grid (focus came in only after it), or its grid went away.
            // Nothing guards where it would land, so it does not.
            if (paste_id !== undefined && running === undefined) return false;
            const destination = running?.destination;
            if (destination !== undefined) {
                destination.size = {
                    rows: values.length,
                    columns: values.reduce((widest, row) => Math.max(widest, row.length), 0),
                };
                // Rows it could not name at its gesture (not loaded then),
                // named now if nothing has moved since.
                const existing = Math.min(values.length, destination.rowCount - destination.anchorRow);
                const unmoved = paste_topology_key_ref.current === destination.topologyKey;
                if (unmoved) {
                    const projection = pending_projection_ref.current;
                    while (destination.rows.length < existing) {
                        const identity = projection.row_at(destination.anchorRow + destination.rows.length)?.identity;
                        if (identity === undefined) break;
                        destination.rows.push(identity);
                    }
                }
                // Still unnamed while nothing moved: a row not loaded, which
                // the checks below refuse, saying so.
                const now = unmoved && destination.rows.length < existing
                    ? target
                    : paste_target_for_glide(target, paste_id);
                if (now === undefined || now[0] !== target[0] || now[1] !== target[1]) {
                    host_bridge.postMessage({ type: 'showWarning', message: NATIVE_PASTE_LAYOUT_CHANGED_MESSAGE });
                    return false;
                }
            }
            // Without appends, a paste wider than the columns is clipped, as before.
            return (on_append_rows === undefined || allow_rectangular_paste(target, values))
                && loaded_paste_rows(target, values, cut_sources, running);
        }),
        [
            allow_rectangular_paste, loaded_paste_rows, on_append_rows, paste_target_for_glide,
            paste_ticket_for, run_with_ticket,
        ],
    );

    // Controlled keyboard nav. Tab/Shift+Tab use row-major wrapping and
    // view-mode hjkl keeps merge-aware movement; arrows (and range extension,
    // shortcuts) stay native to Glide, which steps past merges itself.
    const on_key_down = useCallback(
        (args: GridKeyEventArgs) => {
            // An editor is waiting for the session to open, so a key typed now
            // belongs to it, or to the edit a held Enter or Tab leads on to.
            // Left to the grid, Space would activate the cell, Shift+Space
            // select the row, Backspace clear it, and Tab or an arrow move
            // the selection out from under the edit.
            const waiting = overlay_intent_ref.current;
            if (waiting !== null && !is_editable_target(args.rawEvent?.target ?? null)) {
                const typing = hold_key(waiting.typing, args);
                if (typing !== undefined) {
                    waiting.typing = typing;
                    // Escape cancelled the edit before it opened. The grid
                    // takes the next key as it would after the editor closed.
                    if (typing.edits.length === 0) {
                        overlay_intent_ref.current = null;
                        notify_held_typing_end();
                    }
                    args.cancel();
                    args.preventDefault();
                    return;
                }
            }
            // Alt+Shift+Up/Down move whole selected rows. Neither the
            // transform shortcuts (letters and digits) nor Find use arrows.
            if (
                args.altKey && args.shiftKey && !args.ctrlKey && !args.metaKey
                && (args.key === 'ArrowUp' || args.key === 'ArrowDown')
                && !is_editable_target(args.rawEvent?.target ?? null)
                && move_rows_by_keyboard_ref.current(args.key === 'ArrowUp' ? 'backward' : 'forward')
            ) {
                args.cancel();
                args.preventDefault();
                return;
            }
            // Alt+Shift+Left/Right move whole selected columns.
            if (
                args.altKey && args.shiftKey && !args.ctrlKey && !args.metaKey
                && (args.key === 'ArrowLeft' || args.key === 'ArrowRight')
                && !is_editable_target(args.rawEvent?.target ?? null)
                && move_columns_by_keyboard_ref.current(args.key === 'ArrowLeft' ? 'backward' : 'forward')
            ) {
                args.cancel();
                args.preventDefault();
                return;
            }
            const shortcut = transform_shortcut({
                shiftKey: args.shiftKey,
                altKey: args.altKey,
                metaKey: args.metaKey,
                ctrlKey: args.ctrlKey,
                key: args.key,
                code: args.rawEvent?.code ?? '',
            });
            if (
                shortcut
                && transform_sections
                && !transform_choice_pending
                && !is_editable_target(args.rawEvent?.target ?? null)
            ) {
                if (inserted_rows_lock) {
                    args.cancel();
                    args.preventDefault();
                    host_bridge.postMessage({ type: 'showWarning', message: INSERTED_ROWS_TRANSFORM_MESSAGE });
                    return;
                }
                const source_column = focused_source_column_ref.current;
                args.cancel();
                args.preventDefault();
                if (shortcut.kind === 'sort' && source_column !== undefined) {
                    apply_column_sort(source_column, shortcut.direction, false);
                } else if (shortcut.kind === 'clearSorts') {
                    on_transform_change({ ...requested_transform_state, sort: [] });
                } else if (shortcut.kind === 'editFilter' && source_column !== undefined) {
                    const display_column = display_column_for_source(source_column);
                    const bounds = display_column === undefined
                        ? undefined
                        : grid_ref.current?.getBounds(display_column, -1);
                    on_open_filter(
                        source_column,
                        {
                            left: bounds?.x ?? 100,
                            top: bounds ? bounds.y + bounds.height : 100,
                        },
                        () => grid_ref.current?.focus(),
                    );
                } else if (shortcut.kind === 'clearFilter' && source_column !== undefined) {
                    clear_filter_on_column(source_column);
                } else if (shortcut.kind === 'clearFilters') {
                    on_transform_change({ ...requested_transform_state, filters: [] });
                }
                return;
            }
            // Route Ctrl/Cmd+C through the guarded copy path so a large or
            // partly-scrolled selection can't be silently copied as blank cells
            // by Glide's native copy. copy_rect caps the row count and surfaces a
            // warning for non-resident rows. (Header-only selections with no
            // current range fall through to Glide's native copy.)
            if (
                is_copy_key({
                    key: args.key,
                    ctrl: args.ctrlKey,
                    meta: args.metaKey,
                    shift: args.shiftKey,
                    alt: args.altKey,
                })
            ) {
                if (copy_grid_selection()) {
                    args.cancel();
                    args.preventDefault();
                }
                return;
            }
            const keys = {
                key: args.key,
                shift: args.shiftKey,
                ctrl: args.ctrlKey,
                meta: args.metaKey,
                alt: args.altKey,
            };
            if (
                edits_held_by_pause
                && grid_selection_ref.current.current !== undefined
                && !is_editable_target(args.rawEvent?.target ?? null)
                && is_edit_key(keys)
            ) {
                on_edit_paused_gesture?.();
            }
            const decision = resolve_nav({
                ...keys,
                // Typing edits wherever a cell would accept it, session or not;
                // a pause doesn't turn letters into vim navigation.
                editable: cells_accept_edits || edits_held_by_pause,
            });
            if (!decision) return;
            const cur = grid_selection_ref.current.current?.cell;
            if (!cur) return;
            if (display_column_count === 0) return;
            const [cur_col, cur_row] = cur;
            const target = decision.kind === 'sequential'
                ? move_sequential_cell(
                    cur,
                    decision.navigation,
                    row_count,
                    display_column_count,
                    (row, col) => merge_index.is_covered(row, col),
                )
                : (() => {
                    const next = move_active_cell(
                        cur_row,
                        cur_col,
                        decision.direction,
                        row_count,
                        display_column_count,
                        merges,
                    );
                    return [next.col, next.row] as Item;
                })();
            args.cancel();
            args.preventDefault();
            // Before any session, a Tab past the last cell adds a row too,
            // once the session it asks for is granted.
            const acquire_session = !may_append_rows_ref.current && may_append_rows_armed_ref.current;
            if (
                decision.kind === 'sequential'
                && (decision.navigation === 'next' || decision.navigation === 'below')
                && (may_append_rows_ref.current || acquire_session)
            ) {
                const append_column = sequential_append_target_column(
                    cur,
                    decision.navigation,
                    row_count,
                    display_column_count,
                    target,
                );
                if (append_column !== undefined) {
                    append_holding_keys_ref.current(decision.navigation, append_column, acquire_session);
                    return;
                }
            }
            select_active_display_cell([target[0], target[1]]);
        },
        [
            apply_column_sort,
            clear_filter_on_column,
            copy_grid_selection,
            display_column_count,
            display_column_for_source,
            cells_accept_edits,
            edits_held_by_pause,
            inserted_rows_lock,
            merge_index,
            merges,
            on_edit_paused_gesture,
            on_open_filter,
            on_transform_change,
            row_count,
            select_active_display_cell,
            requested_transform_state,
            source_column_for_display,
            transform_choice_pending,
            transform_sections,
            visible_source_columns,
        ],
    );

    /** The source published a row weight, so its pages hold fewer than 100 rows. */
    const heavy_rows = (sheet_meta.estimatedRowBytes ?? 0) > 0;
    /** Ask for the rows a view shows: its source intervals and the anchors
     * of merged blocks visible in it. */
    const load_view_rows = useCallback(
        (range: Rectangle) => {
            const start = range.y;
            const end = range.y + range.height - 1;
            const source_end = Math.min(end, pending_projection.sourceRowCount - 1);
            // Moved rows can put far-apart source rows on screen together:
            // load their intervals, not the span between them.
            const visible = start <= source_end
                ? pending_projection.source_display_intervals([{ start, end: source_end }])
                : [];
            // A merged block can be visible while its anchor row sits above the
            // viewport; the grid paints the block from the anchor's content, so
            // that row is part of what the loader keeps resident for the view,
            // even when pages are a single row. One interval per distinct
            // anchor row, and only for merges actually on screen horizontally,
            // so a scroll event costs one pass over the (capped) merge list.
            // Each anchor row with the merged area on screen it paints.
            const anchor_rows = new Map<number, { area: number; columns: number[] }>();
            for (const m of vertical_merged_ranges) {
                if (m.y >= start || m.y + m.height <= start) continue;
                if (m.x >= range.x + range.width || m.x + m.width <= range.x) continue;
                const area = (Math.min(m.y + m.height - 1, end) - start + 1)
                    * (Math.min(m.x + m.width, range.x + range.width) - Math.max(m.x, range.x));
                const entry = anchor_rows.get(m.y) ?? { area: 0, columns: [] };
                entry.area += area;
                entry.columns.push(m.x);
                anchor_rows.set(m.y, entry);
            }
            // Anchors in the loader's row space, with the merged area each paints.
            const anchors: { start: number; end: number; area: number; columns: number[] }[] = [];
            for (const [row, { area, columns }] of anchor_rows) {
                const projected = pending_projection.row_at(row);
                if (projected?.kind === 'source') {
                    anchors.push({ start: projected.sourceDisplayRow, end: projected.sourceDisplayRow, area, columns });
                }
            }
            // Where row weight shrank the pages, each page an anchor needs
            // beyond the view's own holds heavy rows resident: keep the pages of
            // the largest merged areas only. Anchors on the view's pages, or
            // sharing a kept page, cost nothing more. Ordinary sheets keep every anchor.
            const overflow: { row: number; column: number }[] = [];
            let kept = anchors;
            if (heavy_rows && anchors.length > MAX_HEAVY_VIEW_ANCHORS) {
                const page_size = Math.max(1, get_page_size());
                const page_of = (row: number) => Math.floor(row / page_size) * page_size;
                const view_pages = new Set<number>();
                for (const interval of visible) {
                    for (let page = page_of(interval.start); page <= interval.end; page += page_size) view_pages.add(page);
                }
                const page_areas = new Map<number, number>();
                for (const anchor of anchors) {
                    const page = page_of(anchor.start);
                    if (!view_pages.has(page)) page_areas.set(page, (page_areas.get(page) ?? 0) + anchor.area);
                }
                const kept_pages = new Set([...page_areas]
                    .sort(([left_page, left_area], [right_page, right_area]) =>
                        right_area - left_area || right_page - left_page)
                    .slice(0, MAX_HEAVY_VIEW_ANCHORS)
                    .map(([page]) => page));
                kept = anchors.filter((anchor) => {
                    const page = page_of(anchor.start);
                    if (view_pages.has(page) || kept_pages.has(page)) return true;
                    for (const column of anchor.columns) overflow.push({ row: anchor.start, column });
                    return false;
                });
                overflow.sort((a, b) => page_areas.get(page_of(b.row))! - page_areas.get(page_of(a.row))!);
            }
            // The view's own rows first: the loader requests in this order.
            if (visible.length > 0 || kept.length > 0) {
                const intervals = [...visible, ...kept.map(({ start, end }) => ({ start, end }))];
                if (overflow.length) ensure_row_intervals(intervals, overflow);
                else ensure_row_intervals(intervals);
            }
        },
        [ensure_row_intervals, get_page_size, heavy_rows, pending_projection, vertical_merged_ranges],
    );

    const on_visible_region_changed = useCallback(
        (range: Rectangle) => {
            visible_ref.current = range;
            if (!preview_mode) {
                const scroller = grid_root_ref.current?.querySelector<HTMLElement>(
                    '.dvn-scroller',
                );
                if (scroller) {
                    on_scroll_position_change({
                        left: scroller.scrollLeft,
                        top: scroller.scrollTop,
                    });
                }
            }
            // Scroll moves cells under the cursor; drop any open tooltip so it
            // can't float over the wrong content mid-scroll.
            hide_cell_tooltip();
            load_view_rows(range);
            const start = range.y;
            const restored_preview = preview_mode && restore_pending_preview_row();
            // While a retained target is waiting for Glide readiness, its remount
            // callback commonly reports row 0. Keep that bootstrap viewport local;
            // the pending sequence is the authoritative preview position.
            if (
                preview_mode
                && !restored_preview
                && !pending_preview_scroll
                && last_preview_row.current !== start
            ) {
                last_preview_row.current = start;
                on_preview_visible_row_change(start);
                host_bridge.postMessage({ type: 'visibleRowChanged', row: start });
            }
        },
        [
            hide_cell_tooltip,
            load_view_rows,
            on_preview_visible_row_change,
            on_scroll_position_change,
            pending_preview_scroll,
            preview_mode,
            restore_pending_preview_row,
        ],
    );

    // Kick off the first page before the initial region callback arrives.
    // Once Glide has reported a view, a new projection reloads that view
    // instead: Glide reports no change for an unchanged rectangle, and
    // re-seeding rows 0-40 would leave the shown rows unprotected.
    useEffect(() => {
        if (!has_visible_columns) return;
        const shown = visible_ref.current;
        if (shown.width > 0 && shown.height > 0) {
            load_view_rows(shown);
            return;
        }
        const intervals = pending_projection.source_display_intervals([{
            start: 0,
            end: Math.min(40, pending_projection.sourceRowCount - 1),
        }]);
        if (intervals.length > 0) ensure_row_intervals(intervals);
    }, [ensure_row_intervals, has_visible_columns, load_view_rows, pending_projection]);

    // Full-region repaint on the discrete events that change content or
    // editability of *every* already-painted cell: a page landing (version
    // bump), the formatting toggle (raw ↔ formatted), a session arriving or
    // leaving (which changes what each cell answers to), and a font-size or edit-tint change
    // (each cell carries both in its theme override). A parent re-render alone
    // does not reliably invalidate Glide's per-cell cache, so damage explicitly.
    // (Sheet/merge changes remount via the grid key.)
    useEffect(() => {
        const grid = grid_ref.current;
        if (!grid) return;
        const r = visible_ref.current;
        if (r.width === 0 || r.height === 0) return;
        const cells: { cell: Item }[] = [];
        for (let row = r.y; row < r.y + r.height; row++) {
            const end_column = Math.min(
                r.x + r.width,
                display_column_count,
            );
            for (let col = r.x; col < end_column; col++) {
                cells.push({ cell: [col, row] });
            }
        }
        if (cells.length > 0) grid.updateCells(cells);
    }, [
        version,
        pending_payload_revision,
        show_formatting,
        editable_cells,
        display_column_count,
        font_size_px,
        // A theme switch re-derives the tints; without these, already-painted
        // dirty/conflicted cells keep the previous theme's color until they
        // happen to be damaged for some other reason.
        dirty_bg,
        conflict_bg,
        // The Diff toggle (and its theme colors) change what dirty cells
        // paint, so flipping it must damage the already-painted ones too.
        diff_mode,
        diff_colors,
    ]);

    // Targeted tint repaint: damage only the cells whose dirty/conflict tint
    // actually changed, not the whole viewport. Single-cell edits/discards
    // already damage their own cell inline; this covers the bulk transitions
    // (save-clear of saved keys, "Discard Conflicted"/"Discard All", and reload
    // drift flipping cells in/out of the conflicted set) without rebuilding
    // every visible cell on each keystroke.
    const prev_dirty_keys_ref = useRef<Set<string>>(new Set());
    const prev_conflicted_keys_ref = useRef<Set<string>>(new Set());
    const prev_pending_formula_impact_ref = useRef<GridFormulaImpact>();
    const prev_formula_results_ref = useRef<ReadonlyMap<string, string>>(new Map());
    const prev_result_key_ref = useRef<typeof formula_result_key_for>();
    const prev_source_formula_results_ref = useRef<ReadonlyMap<string, string>>(new Map());
    useEffect(() => {
        const next_dirty = new Set(dirty_cells.keys());
        const changed = changed_tint_keys(
            prev_dirty_keys_ref.current,
            next_dirty,
            prev_conflicted_keys_ref.current,
            conflicted_keys,
        );
        const previous_formula_impact = prev_pending_formula_impact_ref.current;
        if (previous_formula_impact !== pending_formula_impact) {
            for (const { row, column } of previous_formula_impact?.cells() ?? []) {
                if (pending_formula_impact?.has(row, column) !== true) {
                    changed.add(`${row}:${column}`);
                }
            }
            for (const { row, column } of pending_formula_impact?.cells() ?? []) {
                if (previous_formula_impact?.has(row, column) !== true) {
                    changed.add(`${row}:${column}`);
                }
            }
            prev_pending_formula_impact_ref.current = pending_formula_impact;
        }
        // A changed owner can be offscreen. Compare only the visible
        // source cells (plus visible merges' anchors), never enumerate
        // the area of the arrays. Newly loaded pages read the live ref.
        const before = previous_formula_impact?.follower;
        const after = pending_formula_impact?.follower;
        const previous_key = prev_result_key_ref.current;
        const previous_results = prev_formula_results_ref.current;
        const current_key = formula_results_prospective ? formula_result_key_for : undefined;
        const projected_results_changed = (current_key || previous_key)
            && (previous_results.size || formula_results?.size)
            && (previous_results !== formula_results || previous_key !== current_key);
        if (before !== after || projected_results_changed) {
            const compare = (row: number, column: number) => {
                if (!!before?.(row, column) !== !!after?.(row, column)) {
                    changed.add(`${row}:${column}`);
                } else if (projected_results_changed) {
                    const old_key = previous_key ? previous_key(row, column) : `${row}:${column}`;
                    const new_key = formula_result_key_for(row, column);
                    if ((old_key === undefined ? undefined : previous_results.get(old_key))
                        !== (new_key === undefined ? undefined : formula_results?.get(new_key))) {
                        changed.add(`${row}:${column}`);
                    }
                }
            };
            const visible = visible_ref.current;
            for (let y = visible.y; y < visible.y + visible.height; y++) {
                const row = source_row_for_projected_display(y);
                if (row === undefined) continue;
                for (let x = visible.x; x < visible.x + visible.width; x++) {
                    const column = source_column_for_display(x);
                    if (column !== undefined) compare(row, column);
                }
            }
            for (const m of merged_ranges) {
                if (m.x < visible.x + visible.width && m.x + m.width > visible.x
                    && m.y < visible.y + visible.height && m.y + m.height > visible.y) compare(m.y, m.x);
            }
        }
        prev_result_key_ref.current = current_key;
        let results_changed = !!projected_results_changed;
        if (previous_results !== formula_results) {
            // In a prospective plan the visible comparison above has
            // already mapped result keys back to their source cells.
            if (!projected_results_changed) {
                const mark = (key: string) => {
                    changed.add(key);
                    results_changed = true;
                };
                for (const [key, value] of previous_results) {
                    if (formula_results?.get(key) !== value) mark(key);
                }
                for (const [key, value] of formula_results ?? []) {
                    if (previous_results.get(key) !== value) mark(key);
                }
            }
            prev_formula_results_ref.current = formula_results ?? new Map();
        }
        if (prev_source_formula_results_ref.current !== source_formula_results) {
            for (const [key, value] of prev_source_formula_results_ref.current) {
                if (source_formula_results?.get(key) !== value) changed.add(key);
            }
            for (const [key, value] of source_formula_results ?? []) {
                if (prev_source_formula_results_ref.current.get(key) !== value) changed.add(key);
            }
            prev_source_formula_results_ref.current = source_formula_results ?? new Map();
        }
        prev_dirty_keys_ref.current = next_dirty;
        // conflicted_keys is a fresh useMemo Set (new identity each change, never
        // mutated in place), so it can be stashed as the snapshot directly — no copy.
        prev_conflicted_keys_ref.current = conflicted_keys;
        const grid = grid_ref.current;
        if (!grid || (changed.size === 0 && !projected_results_changed)) return;
        // Dirty keys are source-keyed, so a changed key's row is a source row and
        // cannot be used as a display coordinate. source_key_damage maps source →
        // display over the visible range (handling one source row appearing at
        // several display rows) and repairs merges whose off-screen anchor holds
        // the block's tint.
        const cells = source_key_damage(
            changed,
            visible_ref.current,
            display_column_for_source,
            source_row_for_projected_display,
            merged_ranges,
        ).map(({ cell }) => ({ cell: cell as Item }));
        if (results_changed) {
            // Pending rows and columns have no source key to map back.
            const visible = visible_ref.current;
            for (let y = visible.y; y < visible.y + visible.height; y++) {
                const row = pending_projection.row_at(y);
                const pending = projected_results_changed && (row?.kind === 'pending' || row?.kind === 'replacement');
                for (let x = visible.x; x < visible.x + visible.width; x++) {
                    if (pending || projected_columns[x]?.identity.kind === 'pending') cells.push({ cell: [x, y] });
                }
            }
        }
        if (!projected_results_changed) {
            for (const key of changed) {
                const coordinate = parse_cell_key(key);
                if (!coordinate) continue;
                const display_row = pending_display_row_by_physical.get(coordinate.sourceRow);
                const display_column = display_column_for_source(coordinate.sourceColumn);
                if (display_row !== undefined && display_column !== undefined) {
                    cells.push({ cell: [display_column, display_row] });
                }
            }
        }
        if (cells.length > 0) grid.updateCells(cells);
    }, [
        dirty_cells,
        conflicted_keys,
        pending_formula_impact,
        projected_columns,
        formula_results,
        source_formula_results,
        formula_results_prospective,
        formula_result_key_for,
        source_column_for_display,
        display_column_for_source,
        pending_display_row_by_physical,
        pending_projection,
        source_row_for_projected_display,
        merged_ranges,
    ]);

    const previous_highlights_ref = useRef<SheetCellHighlightState['cells']>();
    useEffect(() => {
        const previous = previous_highlights_ref.current;
        const next = cell_highlights?.cells;
        previous_highlights_ref.current = next;
        const changed = changed_highlight_keys(previous, next);
        if (changed.size === 0) return;
        // Same source-keyed pipeline as the tint effect above (visible-cell scan
        // plus the off-screen-anchor merge repair).
        const cells = source_key_damage(
            changed,
            visible_ref.current,
            display_column_for_source,
            source_row_for_projected_display,
            merged_ranges,
        ).map(({ cell }) => ({ cell: cell as Item }));
        if (cells.length > 0) grid_ref.current?.updateCells(cells);
    }, [
        cell_highlights,
        display_column_for_source,
        source_row_for_projected_display,
        merged_ranges,
    ]);

    /**
     * A press on a column border. Glide reports one on every mouse-down
     * there, whether or not the border is then dragged.
     */
    const handle_column_resize_start = useCallback(
        (_column: GridColumn, size: number, display_column: number) => {
            column_resize_ref.current = {
                press: { display_column, start_width: size, ordinal: window_press_count_ref.current },
                moved: false,
                source: new Map(),
                pending: new Map(),
                keys: projected_columns_ref.current.map((column) => column.key),
                discarded: false,
            };
        },
        [],
    );
    /**
     * Whether `display_column` still holds the column it held when `gesture`
     * began. One that does not ends the gesture with nothing: its drafts are
     * dropped and its end commits no width.
     */
    const column_resize_still_names = useCallback(
        (gesture: ColumnResizeGesture, display_column: number): boolean => {
            if (gesture.discarded) return false;
            if (projected_columns_ref.current[display_column]?.key === gesture.keys[display_column]) return true;
            gesture.discarded = true;
            if (gesture.source.size > 0) {
                gesture.source.clear();
                set_source_column_draft_revision((revision) => revision + 1);
            }
            if (gesture.pending.size > 0) {
                gesture.pending.clear();
                set_pending_column_width_drafts((current) => current.size === 0 ? current : new Map());
            }
            return false;
        },
        [],
    );
    /** Whether every display index still holds the column it held when `gesture` began. */
    const column_resize_keys_unchanged = useCallback((gesture: ColumnResizeGesture): boolean => {
        const columns = projected_columns_ref.current;
        return columns.length === gesture.keys.length
            && columns.every((column, index) => column.key === gesture.keys[index]);
    }, []);
    /**
     * A column's width while a border is dragged, or a fit's result. Drawn at
     * once and stored nowhere until the gesture ends.
     */
    const handle_column_resize = useCallback(
        (_column: GridColumn, new_size: number, display_column: number) => {
            let gesture = column_resize_ref.current;
            if (gesture === null) {
                // A resize with no press open is a fit. Glide asks for one
                // more often than a person double-clicks a border; one that
                // is not taken ends with no gesture open.
                if (!border_was_double_clicked(
                    border_presses_ref.current,
                    display_column,
                    projected_columns_ref.current[display_column]?.key,
                )) return;
                border_presses_ref.current = [];
                gesture = {
                    moved: false,
                    source: new Map(),
                    pending: new Map(),
                    keys: projected_columns_ref.current.map((column) => column.key),
                    discarded: false,
                };
                column_resize_ref.current = gesture;
            }
            if (!column_resize_still_names(gesture, display_column)) return;
            if (
                gesture.press !== undefined
                && gesture.press.display_column === display_column
                && new_size !== gesture.press.start_width
            ) gesture.moved = true;
            const source_column = source_column_for_display(display_column);
            if (source_column !== undefined) {
                if (gesture.source.get(source_column) === new_size) return;
                gesture.source.set(source_column, new_size);
                set_source_column_draft_revision((revision) => revision + 1);
                return;
            }
            // A Pending Column carries its own width: shown live while the
            // drag runs, stored once it ends.
            const identity = projected_columns[display_column]?.identity;
            if (identity?.kind !== 'pending') return;
            gesture.pending.set(identity.pendingColumnId, new_size);
            set_pending_column_width_drafts((current) =>
                current.get(identity.pendingColumnId) === new_size
                    ? current
                    : new Map(current).set(identity.pendingColumnId, new_size));
        },
        [column_resize_still_names, projected_columns, source_column_for_display],
    );
    /**
     * The end of a column-width gesture: one commit, with every column it
     * resized.
     *
     * Glide calls this once per selected column, the pressed one first, after
     * it has made every resize call of the gesture; the first call takes the
     * whole gesture and the rest find none open.
     *
     * A press that did not move the pressed column is not a gesture. Glide
     * ends a resize on every mouse-up on a border and, when the border is
     * inside a column selection, first fans the pressed column's own width
     * out to the other selected columns; committing that would make a plain
     * click set the whole selection to one width.
     */
    const handle_column_resize_end = useCallback(
        () => {
            const gesture = column_resize_ref.current;
            if (gesture === null) return;
            column_resize_ref.current = null;
            if (gesture.press !== undefined) {
                border_presses_ref.current = [
                    {
                        display_column: gesture.press.display_column,
                        // The column pressed, which a release with the
                        // columns moved under it no longer finds there.
                        key: gesture.keys[gesture.press.display_column],
                        // A drag discarded because the columns moved under it
                        // was still a drag, not a click: it is no half of a
                        // double-click.
                        dragged: gesture.moved || gesture.discarded,
                        ordinal: gesture.press.ordinal,
                    },
                    ...border_presses_ref.current.slice(0, 1),
                ];
            }
            if (gesture.source.size > 0) {
                set_source_column_draft_revision((revision) => revision + 1);
            }
            if (gesture.pending.size > 0) {
                set_pending_column_width_drafts((current) => current.size === 0 ? current : new Map());
            }
            if (gesture.press !== undefined && !gesture.moved) return;
            // The columns changed places under the held border: the widths
            // were dragged for the columns that stood there before. Any
            // column, not only the pressed one: the gesture also sized the
            // rest of a column selection, by display index. One pass, here
            // and not per call, which Glide makes once per selected column.
            if (gesture.discarded || !column_resize_keys_unchanged(gesture)) return;
            // Every saved column the gesture sized is reported, whatever
            // width this window shows for it: its copy can be behind what
            // another window stored, and a column left out for looking right
            // here would keep that other width. Whether anything changed, and
            // so whether there is a step, is the host's answer.
            const source_changes: { column: number; width: number }[] = [];
            for (const [column, draft] of gesture.source) {
                source_changes.push({ column, width: clamp_column_width(draft) });
            }
            source_changes.sort((left, right) => left.column - right.column);
            const before = pending_store.snapshot();
            const pending_columns = before.pendingColumns ?? [];
            const pending_changes = new Map<string, number>();
            for (const [id, draft] of gesture.pending) {
                const column = pending_columns.find((candidate) => candidate.id === id);
                const width = clamp_column_width(draft);
                if (column !== undefined && column.viewerWidth !== width) pending_changes.set(id, width);
            }
            if (source_changes.length === 0 && pending_changes.size === 0) return;
            // Asked once for the whole gesture, before anything is stored.
            if (size_gesture_may_start !== undefined && !size_gesture_may_start()) return;
            if (pending_changes.size > 0) {
                // View state, like a Pending Row's height: stored without a
                // history entry, and not tied to the saved columns' write.
                // Read again: admission may have committed an open editor.
                const current = pending_store.snapshot();
                const staged = pending_store.stage_replace(edit_session_id, current, {
                    ...current,
                    pendingColumns: (current.pendingColumns ?? []).map((column) => {
                        const width = pending_changes.get(column.id);
                        return width === undefined ? column : { ...column, viewerWidth: width };
                    }),
                });
                if (staged !== undefined && staged.valid()) {
                    staged.commit();
                    staged.notify();
                }
            }
            if (source_changes.length > 0) on_columns_resized(source_changes);
        },
        [column_resize_keys_unchanged, edit_session_id, on_columns_resized, pending_store, size_gesture_may_start],
    );

    /**
     * The worksheet's state for the open menu's structure items, read while
     * rendering: from this render's own admission answer, since the ref still
     * holds the last commit's and a menu opened as the session arrived would
     * stay disabled. Undefined with no menu open, or where the menus offer no
     * structure items.
     */
    const structure_menu_state: StructureMenuState | undefined = context_menu !== null
        && structure_items_offered
        && structural_support !== undefined
        ? {
            support: structural_support,
            ready: editable_cells && structure_admission_open(),
            changes: pending_rows,
            context: structure_context,
            columns: projected_columns,
            ...(may_append_rows ? {} : {
                append_refusal: !can_request_append_rows
                    ? 'Rows can\'t be appended to this sheet right now.'
                    : stored_pending_rows(pending_rows).length >= MAX_PENDING_APPENDED_ROWS
                        ? TOO_MANY_PENDING_ROWS_MESSAGE
                        : 'Appending another row would exceed the worksheet row limit.',
            }),
        }
        : undefined;
    const structure_gestures = useMemo((): StructureGestures => ({
        insert_rows: insert_rows_gesture,
        append_rows: append_rows_gesture,
        delete_rows: delete_rows_gesture,
        restore_rows: restore_rows_gesture,
        move_rows: move_rows_gesture,
        insert_columns: insert_columns_gesture,
        delete_columns: delete_columns_gesture,
        restore_columns: restore_columns_gesture,
        move_columns: move_columns_gesture,
    }), [
        append_rows_gesture,
        delete_columns_gesture,
        delete_rows_gesture,
        insert_columns_gesture,
        insert_rows_gesture,
        move_columns_gesture,
        move_rows_gesture,
        restore_columns_gesture,
        restore_rows_gesture,
    ]);
    /** The structure items for a selection captured when its menu opened. */
    const structure_items = (target: StructureMenuTarget | undefined): StructureMenuItems | undefined =>
        target === undefined || structure_menu_state === undefined
            ? undefined
            : structure_menu_items(target, structure_menu_state, structure_gestures);
    // The rows and columns the cell menu's Insert and Delete items act on:
    // those the selection spans, or the clicked cell's own row beside a
    // column selection and its own column beside a row selection.
    const cell_menu_structure = useMemo(() => {
        if (context_menu?.kind !== 'cell' || !structure_items_offered) return undefined;
        const rows = grid_selection.columns.length > 0
            ? null
            : selected_display_row_intervals(grid_selection, row_count);
        const columns = grid_selection.rows.length > 0
            ? []
            : selected_display_columns(grid_selection, projected_columns.length);
        return {
            rows: resolve_row_structure_selection(
                pending_projection,
                rows ?? [{ start: context_menu.row, end: context_menu.row }],
                row_structure_selection_options,
            ),
            columns: resolve_column_structure_selection(
                projected_columns,
                columns.length > 0 ? columns : [context_menu.display_col],
            ),
        };
    }, [
        context_menu,
        grid_selection,
        pending_projection,
        projected_columns,
        row_count,
        row_structure_selection_options,
        structure_items_offered,
    ]);

    // Snapshot the cell menu's effective selection while rendering so every model
    // callback targets the same rows and range that supplied its labels.
    let cell_menu_items = null;
    if (context_menu?.kind === 'cell') {
        const { row, display_col, source_col } = context_menu;
        const current_selection = grid_selection.current;
        const range = current_selection?.range;
        const has_explicit_column_selection = grid_selection.columns.length > 0;
        const has_explicit_row_selection = grid_selection.rows.length > 0;
        const selected_rows = selected_display_row_intervals(grid_selection, row_count);
        // The cell menu shows Insert and Delete only: no Move dry runs.
        const row_structure = structure_items(cell_menu_structure
            && { axis: 'rows', selection: cell_menu_structure.rows, without_move: true });
        const column_structure = structure_items(cell_menu_structure
            && { axis: 'columns', selection: cell_menu_structure.columns, without_move: true });
        // Columns the selection spans; hide targets all of them (falls back to
        // the clicked column when the selection maps to nothing usable). A
        // Pending Column has no source column to hide until it is saved.
        const selected_column_displays = selected_display_columns(
            grid_selection,
            display_column_count,
        );
        const selected_column_sources = selected_column_displays
            .map(source_column_for_display)
            .filter((column): column is number => column !== undefined);
        const hide_column_targets = selected_column_sources.length > 0
            ? selected_column_sources
            : source_col === undefined ? [] : [source_col];
        const hide_spans_pending_column = (
            selected_column_displays.length > 0 ? selected_column_displays : [display_col]
        ).some((display) => source_column_for_display(display) === undefined);
        const selected_row_count = selected_rows?.reduce(
            (total, interval) => total + interval.end - interval.start + 1,
            0,
        ) ?? 1;
        const selection_has_structural_rows = (selected_rows ?? [{ start: row, end: row }])
            .some((interval) => {
                for (
                    let candidate = Math.max(
                        interval.start,
                        pending_projection.deletedBandStart,
                    );
                    candidate <= interval.end;
                    candidate += 1
                ) {
                    const projected = pending_projection.row_at(candidate);
                    if (projected !== undefined && projected.kind !== 'source') return true;
                }
                return pending_projection.inline_pending_display_rows(interval.start, interval.end).length > 0;
            });
        const highlight_target = current_highlight_selection();
        const highlight_selection = highlight_target?.selection ?? null;
        const pending_column_selection_has_highlight = highlight_target !== null
            && highlight_target.pendingColumnIds.some((id) => {
                const highlights = pending_columns_by_id.get(id)?.highlights;
                return highlights !== undefined && Object.keys(highlights).length > 0;
            });
        const pending_selection_has_highlight = pending_column_selection_has_highlight
            || highlight_selection?.displayRows.some(
            (interval) => {
                for (
                    let candidate = Math.max(interval.start, pending_projection.pendingBandStart);
                    candidate <= interval.end;
                    candidate += 1
                ) {
                    const projected = pending_projection.row_at(candidate);
                    if (
                        (projected?.kind === 'pending' || projected?.kind === 'replacement')
                        && highlight_selection.sourceColumns.some(
                            (column) => projected.row.highlights?.[column] !== undefined,
                        )
                    ) return true;
                }
                return pending_projection.inline_pending_display_rows(interval.start, interval.end)
                    .some((candidate) => {
                        const projected = pending_projection.row_at(candidate);
                        return projected?.kind === 'pending'
                            && highlight_selection.sourceColumns.some(
                                (column) => projected.row.highlights?.[column] !== undefined,
                            );
                    });
            },
        ) === true;
        const highlight_cell_count = highlight_selection
            ? highlight_selection.displayRows.reduce(
                (total, interval) => total + interval.end - interval.start + 1,
                0,
            ) * (highlight_selection.sourceColumns.length + highlight_target!.pendingColumnIds.length)
            : 0;
        // Source-keyed dirty probe. An unresolved source row reports `false` rather
        // than guessing: it is also the case where discard_edit would have no key to
        // remove, so hiding "Discard edit" is the consistent answer.
        const menu_projected_row = pending_projection.row_at(row);
        const menu_source_row = menu_projected_row?.kind === 'source'
            ? menu_projected_row.identity?.sourceRow
                ?? get_source_row(menu_projected_row.sourceDisplayRow)
            : menu_projected_row === undefined
                ? get_source_row(row)
                : undefined;
        const menu_dirty_key = menu_source_row === undefined || source_col === undefined
            ? undefined
            : cell_key(menu_source_row, source_col);
        const pending_menu_cell = source_col !== undefined
            && (menu_projected_row?.kind === 'pending'
                || menu_projected_row?.kind === 'replacement')
            ? menu_projected_row.row.cells[source_col]
            : undefined;
        const menu_row_identity: RowIdentity | undefined = pending_menu_cell !== undefined
            && (menu_projected_row?.kind === 'pending'
                || menu_projected_row?.kind === 'replacement')
            ? { kind: 'pending', pendingRowId: menu_projected_row.row.id }
            : menu_source_row === undefined
                ? undefined
                : { kind: 'source', sourceRow: menu_source_row };
        // Edits in a Pending Column belong to the column; only source columns
        // carry a cell edit to discard.
        const discard_edit_cell_count = menu_row_identity === undefined || source_col === undefined
            ? 0
            : plan_pending_move_discard(
                dirty_cells,
                pending_rows,
                [{ rowIdentity: menu_row_identity, sourceColumn: source_col }],
            ).count;
        const menu_link_url = external_link_url(display_col, row);
        // Hyperlinks are a workbook concept: offered on the sheets that edit as
        // markdown (Excel), never on CSV/TSV, and only where the cell is
        // actually editable and its source identity resolved — the same gate
        // the commit path needs to have a durable key.
        const may_edit_hyperlink = menu_edits_shown
            && edit_syntax === 'markdown'
            && source_col !== undefined
            && menu_projected_row?.kind !== 'removal'
            && (menu_source_row !== undefined
                || menu_projected_row?.kind === 'pending'
                || menu_projected_row?.kind === 'replacement');
        cell_menu_items = cell_context_menu_items({
            ...(menu_link_url !== null
                ? {
                    on_open_link: () => open_external_url(menu_link_url),
                    on_copy_link: () => void safe_write_to_clipboard(menu_link_url),
                }
                : {}),
            ...(may_edit_hyperlink
                ? {
                    on_edit_hyperlink: () =>
                        open_hyperlink_dialog(row, display_col, source_col),
                    edit_hyperlink_disabled: !editable_cells,
                    has_hyperlink: cell_hyperlink(display_col, row) !== undefined,
                }
                : {}),
            dirty: discard_edit_cell_count > 0,
            discard_edit_cell_count,
            has_distinct_copy_selection: has_explicit_column_selection
                || has_explicit_row_selection
                // Ranges kept beside the cursor (Alt+arrow) are part of the selection.
                || (current_selection?.rangeStack.length ?? 0) > 0
                || has_distinct_copy_selection(
                    range,
                    merge_index.is_anchor(row, display_col),
                ),
            preview_mode,
            can_highlight: highlight_selection !== null,
            // Hiding rows is offered while a session is held: it is a transform like any
            // other, and the host admits it from the panel holding the session.
            // Preview keeps its refusal — natural source order is a trust
            // boundary there.
            can_hide_rows: !!selected_rows
                && transform_sections
                && !transform_choice_pending
                && !preview_mode
                && !selection_has_structural_rows
                && !inserted_rows_lock,
            show_disabled_hide_rows: selection_has_structural_rows
                || (!!selected_rows
                    && transform_menu_sections
                    && (inserted_rows_lock || !preview_mode)),
            ...(hide_rows_disabled_reason === undefined ? {} : { hide_rows_disabled_reason }),
            selected_row_count,
            selected_column_count: hide_column_targets.length,
            ...(hide_spans_pending_column
                ? { hide_columns_disabled_reason: PENDING_COLUMN_HIDE_MESSAGE }
                : {}),
            can_clear_highlight: pending_selection_has_highlight
                || highlight_selection_may_have_renderable_highlight(
                    highlight_selection,
                    cell_highlights?.cells,
                    (display_row) => {
                        const projected = pending_projection.row_at(display_row);
                        if (projected?.kind === 'source') {
                            return projected.identity?.sourceRow
                                ?? get_source_row(projected.sourceDisplayRow);
                        }
                        if (projected !== undefined) return undefined;
                        const raw = pending_projection.source_display_intervals([{
                            start: display_row,
                            end: display_row,
                        }])[0]?.start;
                        return raw === undefined ? undefined : get_source_row(raw);
                    },
                    // In the layout every saved row knows its source row, so
                    // a selection is read by its runs. A sorted or filtered
                    // view reads row by row, stopping at the first row not
                    // loaded, so at most the rows the loader holds.
                    pending_projection.layoutMode
                        ? {
                            deleted_band_start: pending_projection.deletedBandStart,
                            source_row_runs: pending_projection.source_row_runs,
                        }
                        : undefined,
                ),
            highlight_cell_count,
            on_discard_edit: () => {
                if (source_col !== undefined) discard_edit(row, display_col, source_col);
            },
            on_copy_cell: () => copy_rect({
                x: display_col,
                y: row,
                width: 1,
                height: 1,
            }),
            on_copy_selection: () => {
                if (has_explicit_column_selection) {
                    copy_source_selection({
                        y: 0,
                        height: row_count,
                        source_columns: selected_column_displays
                            .map((display) => copy_columns[display]!),
                    }, true);
                } else if (has_explicit_row_selection) {
                    if (selected_rows) copy_display_rows(selected_rows);
                } else if (current_selection) {
                    copy_selection_ranges(current_selection);
                }
            },
            on_highlight: (color) => mutate_highlight_selection({ type: 'set', color }),
            on_clear_highlight: () => mutate_highlight_selection({ type: 'clear' }),
            on_hide_rows: () => {
                if (selected_rows) {
                    on_hide_rows(pending_projection.source_display_intervals(selected_rows));
                }
            },
            on_hide_columns: () => {
                if (hide_column_targets.length === 1) {
                    hide_source_column(hide_column_targets[0]);
                } else {
                    hide_source_columns_multi(hide_column_targets);
                }
            },
            on_select_row: () => select_row(row),
            on_select_column: () => select_column(display_col),
            on_select_all: select_all,
            ...(row_structure === undefined || column_structure === undefined
                ? {}
                : { structure: { rows: row_structure, columns: column_structure } }),
        });
    }

    if (!has_visible_columns) {
        return (
            <div ref={grid_root_ref} className="grid-shell-root">
                <div className="all-columns-hidden" role="status">
                    {sheet_meta.columnCount === 0
                        ? 'This sheet contains no columns.'
                        : 'All columns are hidden. Show one or more columns to resume the table.'}
                </div>
            </div>
        );
    }

    return (
        <div
            ref={grid_root_ref}
            className="grid-shell-root"
            // Whether the editing session is held. Nothing shows it, by design,
            // so a test that must wait for it reads it here.
            data-edit-session={editing_session_held ? 'held' : 'none'}
            onPointerDownCapture={row_markers.on_pointer_down_capture}
        >
            <DataEditor
                ref={grid_ref}
                className="glide-grid"
                width="100%"
                height="100%"
                rows={row_count}
                getRowAccessibilityLabel={get_row_accessibility_label}
                columns={columns}
                maxColumnWidth={MAX_COLUMN_WIDTH_PX}
                maxColumnAutoWidth={MAX_AUTO_FIT_COLUMN_WIDTH_PX}
                overscrollX={LAST_COLUMN_RESIZE_GUTTER_PX}
                overscrollY={may_offer_append_dock || may_offer_armed_dock ? APPEND_DOCK_OVERSCROLL_PX : 0}
                mergedRanges={merged_ranges}
                getCellContent={get_cell_content}
                rowHeight={uniform_row_height ?? get_row_height}
                rowMarkers={row_marker_options}
                // A drag from a marker inside the selected block moves the
                // block; any other marker press keeps drag-to-select.
                {...(row_moves_offered
                    ? {
                        onRowMoved: on_row_moved,
                        canMoveRows: can_drag_rows,
                        onRowProposeMove: propose_row_move,
                    }
                    : {})}
                // Likewise a drag from a header inside the selected columns
                // moves them; any other header press keeps drag-to-select.
                {...(column_structure_offered
                    ? {
                        onColumnMoved: on_columns_moved,
                        canMoveColumns: can_drag_columns,
                        onColumnProposeMove: propose_column_move,
                    }
                    : {})}
                getColumnAccessibilityLabel={get_column_accessibility_label}
                theme={theme}
                smoothScrollX
                smoothScrollY
                scrollOffsetX={initial_scroll_position?.left}
                scrollOffsetY={initial_scroll_position?.top}
                getCellsForSelection={true}
                maxCopyRows={native_copy_row_limit}
                onCopyRowsLimited={on_copy_rows_limited}
                onCopyRows={on_copy_rows}
                onMultipleSelectionsRefused={on_multiple_selections_refused}
                onBeforeCut={restore_saved}
                gridSelection={grid_selection}
                onGridSelectionChange={on_grid_selection_change}
                drawHeader={draw_header}
                drawCell={draw_pending_divider}
                onHeaderClicked={focus_header_column}
                onHeaderContextMenu={on_header_context_menu}
                onVisibleRegionChanged={on_visible_region_changed}
                onColumnResizeStart={handle_column_resize_start}
                onColumnResize={handle_column_resize}
                onColumnResizeEnd={handle_column_resize_end}
                onItemHovered={on_item_hovered}
                onMouseMove={on_mouse_move}
                onCellsEdited={on_cells_edited_for_glide}
                onPaste={editable_cells ? allow_paste_for_glide : false}
                // A paste before a session exists waits here for one, and is
                // then assembled against the grid that holds it. Passed with
                // a session too: the hook is where a paste takes its ticket,
                // when its event arrives.
                onPasteAdmission={admit_paste}
                onPasteTarget={paste_target_for_glide}
                // Glide asks before it opens an editor. With no session the
                // request is held for one; with or without, it is refused
                // while a press of Undo or Redo is waiting.
                onOverlayOpenRequest={cells_accept_edits ? on_overlay_open_request : undefined}
                onPasteRowsNeeded={can_request_append_rows
                    ? append_rows_for_paste
                    : undefined}
                pasteTopologyKey={paste_topology_key}
                cutValidationKey={cut_validation_key}
                clipboardSource={clipboard_source}
                clipboardProjectionGeneration={mapping_generation}
                onClipboardPasteError={(message) => {
                    // A paste that outlived its grid: nothing shown to warn on.
                    if (grid_unmounted_ref.current) return;
                    host_bridge.postMessage({ type: 'showWarning', message });
                }}
                // Do not expose Glide's drag-to-fill affordance. It is easy to
                // trigger accidentally and duplicates values rather than helping
                // with Table Viewer's viewing and lightweight editing workflow.
                fillHandle={false}
                onCellClicked={on_cell_clicked}
                customRenderers={custom_renderers}
                onCellContextMenu={on_cell_context_menu}
                onKeyDown={on_key_down}
                onCellActivated={on_cell_activated}
                provideEditor={provide_editor}
            />
            {(may_offer_append_dock || may_offer_armed_dock) && (
                <AppendDock
                    style={{
                        '--append-slot-width': `${typeof row_marker_options === 'string'
                            ? 32
                            : row_marker_options.width}px`,
                        '--append-slot-height': `${default_row_height}px`,
                    } as React.CSSProperties}
                    open={may_offer_append_dock && append_dock_open}
                    on_open_change={may_offer_append_dock ? set_append_dock_open : open_armed_dock}
                    remaining_capacity={remaining_append_capacity}
                    busy={append_in_flight}
                    on_add_rows={add_rows_from_dock}
                    secondary_open={composer_open}
                    secondary_actions={(
                        <AppendComposer
                            column_labels={composer_column_labels}
                            source_columns={composer_source_columns}
                            first_row_number={composer_first_row_number}
                            draft={composer_draft}
                            on_draft_change={set_composer_draft}
                            remaining_capacity={remaining_append_capacity}
                            busy={append_in_flight}
                            open={composer_open}
                            on_open_change={set_composer_open}
                            on_stage_rows={stage_composed_rows}
                            on_stage_success={() => {
                                set_composer_open(false);
                                set_append_dock_open(false);
                            }}
                        />
                    )}
                />
            )}
            {append_in_flight && (
                <span className="sr-only" role="status" aria-live="polite">
                    Adding rows. Editing is temporarily unavailable.
                </span>
            )}
            <span
                className="sr-only"
                role="status"
                aria-live="polite"
                data-testid="structure-announcement"
            >
                {/* A trailing no-break space on alternate announcements makes a
                    repeated message a change the live region reads again. */}
                {structure_announcement === null
                    ? ''
                    : `${structure_announcement.message}${structure_announcement.sequence % 2 === 0 ? '\u00a0' : ''}`}
            </span>
            {/*
              * Mounted unconditionally. It used to be withheld under a permutation,
              * because the height a drag committed was persisted at the display row it
              * was dragged on and that named the wrong source row — so the affordance
              * was removed rather than allowed to corrupt durable state. The drag now
              * reports display intervals and the host maps them through the very
              * permutation the user was looking at, which makes a permuted view an
              * ordinary case.
              */}
            <RowResizeOverlay
                ref={row_resize_ref}
                on_resize_start={handle_row_resize_start}
                on_resize={handle_row_resize_drag}
                on_resize_end={handle_row_resize_end}
                on_fit={on_row_fit === undefined ? undefined : handle_row_border_double_click}
            />
            {cell_tooltip && (
                <div
                    ref={cell_tooltip_el_ref}
                    className="cell-overflow-tooltip"
                    role="tooltip"
                    style={{
                        left: cell_tooltip.left,
                        top: cell_tooltip.top,
                    }}
                >
                    {cell_tooltip.text}
                </div>
            )}
            {hyperlink_dialog && hyperlink_dialog_admitted && (
                <HyperlinkDialog
                    // Remount on a different cell so the draft state starts
                    // from that cell's link rather than the previous one's.
                    key={[
                        hyperlink_dialog.edit_session_id,
                        hyperlink_dialog.row_identity.kind,
                        hyperlink_dialog.row_identity.kind === 'source'
                            ? hyperlink_dialog.row_identity.sourceRow
                            : hyperlink_dialog.row_identity.pendingRowId,
                        hyperlink_dialog.source_col,
                    ].join(':')}
                    ref={hyperlink_dialog_ref}
                    initial={hyperlink_dialog.initial}
                    disabled={!editable_cells}
                    on_commit={apply_hyperlink}
                    on_cancel={close_hyperlink_dialog}
                    on_focused_unmount={restore_focus_after_hyperlink_unmount}
                />
            )}
            {rename_column && (
                <RenameColumnDialog
                    initial={rename_column.initial}
                    column_names={effective_column_names ?? []}
                    source_column={rename_column.sourceColumn}
                    vacated_names={header_vacated_names(rename_column.sourceColumn)}
                    on_commit={apply_column_rename}
                    on_cancel={() => {
                        set_rename_column(null);
                        window.setTimeout(() => grid_ref.current?.focus(), 0);
                    }}
                />
            )}
            {rename_pending_column && (
                <RenameColumnDialog
                    initial={rename_pending_column.initial}
                    column_names={rename_pending_column.names}
                    source_column={rename_pending_column.self}
                    removed_names={rename_pending_column.removed}
                    vacated_names={header_vacated_names()}
                    on_commit={apply_pending_column_rename}
                    on_cancel={() => {
                        set_rename_pending_column(null);
                        window.setTimeout(() => grid_ref.current?.focus(), 0);
                    }}
                />
            )}
            {context_menu?.kind === 'cell' && (
                <ContextMenu
                    x={context_menu.x}
                    y={context_menu.y}
                    items={cell_menu_items ?? []}
                    on_dismiss={dismiss_context_menu}
                    restore_focus={() => grid_ref.current?.focus()}
                />
            )}
            {context_menu?.kind === 'row' && (() => {
                const row_menu = context_menu;
                const selected_pending_ids = new Set(row_menu.pending_row_ids);
                const selected_removal_rows = new Set(
                    row_menu.tail_removal_source_rows,
                );
                const selected_row_count = row_menu.selected_row_count;
                const only_pending = selected_pending_ids.size === selected_row_count;
                const only_removals = selected_removal_rows.size === selected_row_count;
                const has_structural_rows = selected_pending_ids.size > 0
                    || selected_removal_rows.size > 0;
                const structure = structure_items(row_menu.structure
                    && { axis: 'rows', selection: row_menu.structure });
                const reset_row_count = custom_height_row_count(
                    row_heights,
                    row_height_overlay,
                    row_menu.source_display_rows,
                );
                return (
                    <ContextMenu
                        x={row_menu.x}
                        y={row_menu.y}
                        aria_label={selected_row_count === 1
                            ? `Row actions for row ${row_menu.row_number}`
                            : `Row actions for ${selected_row_count} selected rows`}
                        items={row_context_menu_items({
                            selected_row_count,
                            // Offered while editing, refused in preview; see the
                            // cell menu's can_hide_rows above.
                            can_hide_rows: transform_sections
                                && !transform_choice_pending
                                && !preview_mode
                                && !has_structural_rows
                                && !inserted_rows_lock,
                            show_disabled_hide_rows: has_structural_rows
                                || (transform_menu_sections
                                    && (inserted_rows_lock || !preview_mode)),
                            ...(hide_rows_disabled_reason === undefined
                                ? {}
                                : { hide_rows_disabled_reason }),
                            // The sort/filter restriction is about row order —
                            // promoting a row hides the rows above it, which only
                            // means anything in natural order — and README
                            // documents the action as available only when nothing
                            // is reordering the view. Whether a held session
                            // locks the header row is App's to say: this menu
                            // holds one itself while it is open.
                            // Only a file row can become the header: a Pending Row
                            // has no row in the file to name, and its grid row is
                            // not a host display row.
                            can_promote_row_to_header: can_promote_row_to_header
                                && transform_menu_sections
                                && !preview_mode
                                && row_menu.source_display_rows.length > 0
                                && selected_pending_ids.size === 0
                                && menu_transform_state.sort.length === 0
                                && !menu_transform_state.filters.some((filter) => filter.enabled),
                            promote_row_disabled: !transform_sections
                                || transform_pending
                                || promote_row_to_header_waits,
                            on_hide_rows: () => on_hide_rows(row_menu.source_display_rows),
                            // Offered when a saved row of the selection shows a
                            // custom height, and counts the rows that do: the
                            // rows the reset changes, as its step in undo
                            // history counts them. Pending Rows keep theirs.
                            ...(reset_row_count > 0
                                ? {
                                    reset_row_count,
                                    // The menu's rows are the host's display
                                    // rows already, as Hide rows posts them.
                                    on_reset_row_heights: () => {
                                        if (
                                            size_gesture_may_start !== undefined
                                            && !size_gesture_may_start()
                                        ) return;
                                        on_row_resize(row_menu.source_display_rows, null, { gesture: true });
                                    },
                                }
                                : {}),
                            // The grid rows it read, as a double-click on a
                            // border fits them; nothing if they have moved.
                            ...(row_menu.can_fit_rows
                                ? { on_auto_fit_rows: () => fit_row_heights(row_menu.display_rows) }
                                : {}),
                            ...(only_pending ? {
                                pending_row_count: selected_pending_ids.size,
                                on_remove_pending_rows: () => {
                                    remove_pending_rows([...selected_pending_ids]);
                                },
                            } : selected_pending_ids.size > 0 ? {
                                pending_row_count: selected_pending_ids.size,
                                show_disabled_remove_pending_rows: true,
                            } : {}),
                            ...(structure === undefined ? {} : { structure }),
                            ...(only_removals ? {
                                on_cancel_row_removals: () => {
                                    const before = pending_store.snapshot();
                                    cancel_tail_removals(before.tailRemovals.flatMap(
                                        (removal) => selected_removal_rows.has(removal.sourceRow)
                                            ? [removal.appendHistoryId]
                                            : [],
                                    ));
                                },
                            } : {}),
                            on_promote_row_to_header: () => {
                                const display_row = row_menu.source_display_rows[0]?.start;
                                if (display_row !== undefined) on_promote_row_to_header(display_row);
                            },
                            on_copy_rows: () => {
                                // The rows the menu opened on, by their
                                // intervals: the copy reads only as many as
                                // the clipboard cap lets through. The menu
                                // closes when those rows move; should it not,
                                // it copies nothing, as Auto-fit fits nothing.
                                if (
                                    row_menu.display_rows.topology_key
                                    !== display_rows_key_ref.current
                                ) return;
                                copy_display_rows(row_menu.display_rows.rows);
                            },
                        })}
                        on_dismiss={dismiss_context_menu}
                        restore_focus={() => grid_ref.current?.focus()}
                    />
                );
            })()}
            {context_menu?.kind === 'multi-column' && (() => {
                const has_pending = context_menu.source_cols.length < context_menu.display_cols.length;
                const structure = structure_items({ axis: 'columns', selection: context_menu.structure });
                return (
                <MultiColumnContextMenu
                    x={context_menu.x}
                    y={context_menu.y}
                    column_count={context_menu.display_cols.length}
                    transform_sections={transform_menu_sections}
                    transform_disabled={!transform_sections || transform_choice_pending || inserted_rows_lock || has_pending}
                    {...(inserted_rows_lock
                        ? { transform_disabled_reason: INSERTED_ROWS_TRANSFORM_MESSAGE }
                        : has_pending
                            ? { transform_disabled_reason: PENDING_COLUMN_TRANSFORM_MESSAGE }
                            : {})}
                    {...(has_pending ? { hide_disabled_reason: PENDING_COLUMN_HIDE_MESSAGE } : {})}
                    {...(structure === undefined ? {} : { structure })}
                    on_copy={() => copy_source_selection({
                        y: 0,
                        height: row_count,
                        source_columns: context_menu.display_cols.map((display) => copy_columns[display]!),
                    }, true)}
                    on_hide={() => hide_source_columns_multi(context_menu.source_cols)}
                    on_sort={(direction) =>
                        apply_multi_column_sort(context_menu.source_cols, direction)}
                    on_dismiss={dismiss_context_menu}
                    restore_focus={() => {
                        if (!suppress_menu_restore_ref.current) {
                            grid_ref.current?.focus();
                        }
                    }}
                />
                );
            })()}
            {context_menu?.kind === 'header' && context_menu.source_col === undefined && (() => {
                // A Pending Column: no source column to sort, filter, or hide by.
                const pending_structure = structure_items({ axis: 'columns', selection: context_menu.structure });
                return (
                    <ColumnContextMenu
                        x={context_menu.x}
                        y={context_menu.y}
                        column_name={columns[context_menu.display_col]?.title ?? 'New column'}
                        transform_sections={transform_menu_sections}
                        transform_disabled
                        transform_disabled_reason={PENDING_COLUMN_TRANSFORM_MESSAGE}
                        active_direction={null}
                        any_sorted={false}
                        other_columns_sorted={false}
                        has_filter={false}
                        any_filtered={false}
                        on_copy={() => copy_rect({
                            x: context_menu.display_col,
                            y: 0,
                            width: 1,
                            height: row_count,
                        }, true)}
                        on_hide={() => {}}
                        hide_disabled_reason={PENDING_COLUMN_HIDE_MESSAGE}
                        {...(menu_edits_shown && column_structure_offered
                            ? {
                                on_rename: () => {
                                    suppress_menu_restore_ref.current = true;
                                    open_pending_column_rename(context_menu.display_col);
                                },
                                rename_disabled: !editable_cells || header_texts_shortened,
                                ...(header_texts_shortened
                                    ? { rename_disabled_reason: SHORTENED_HEADER_RENAME_MESSAGE }
                                    : {}),
                            }
                            : {})}
                        {...(pending_structure === undefined ? {} : { structure: pending_structure })}
                        on_sort={() => {}}
                        on_clear_column_sort={() => {}}
                        on_clear_all_sorts={() => {}}
                        on_edit_filter={() => {}}
                        on_clear_column_filter={() => {}}
                        on_clear_all_filters={() => {}}
                        on_dismiss={dismiss_context_menu}
                        restore_focus={() => {
                            if (!suppress_menu_restore_ref.current) {
                                grid_ref.current?.focus();
                            }
                        }}
                    />
                );
            })()}
            {context_menu?.kind === 'header' && context_menu.source_col !== undefined && (() => {
                const source_column = context_menu.source_col;
                const active_sort = menu_transform_state.sort.find((key) =>
                    key.colIndex === source_column);
                const existing_filter = menu_transform_state.filters.find((entry) =>
                    entry.colIndex === source_column);
                const structure = structure_items({ axis: 'columns', selection: context_menu.structure });
                // A column with a structure change other than a removal renames
                // only as a Pending Column does; renaming a source column's
                // header stays the `.xlsx` header edit it was.
                const source_rename_offered = menu_edits_shown
                    && edit_syntax === 'markdown'
                    && sheet_meta.excelFirstRowHeader?.active === true;
                return (
                    <ColumnContextMenu
                        x={context_menu.x}
                        y={context_menu.y}
                        column_name={columns[context_menu.display_col]?.title
                            ?? `Column ${source_column + 1}`}
                        transform_sections={transform_menu_sections}
                        transform_disabled={!transform_sections || transform_choice_pending || inserted_rows_lock}
                        {...(inserted_rows_lock
                            ? { transform_disabled_reason: INSERTED_ROWS_TRANSFORM_MESSAGE }
                            : {})}
                        {...(structure === undefined ? {} : { structure })}
                        active_direction={active_sort?.direction ?? null}
                        any_sorted={menu_transform_state.sort.length > 0}
                        other_columns_sorted={menu_transform_state.sort.some((key) =>
                            key.colIndex !== source_column)}
                        has_filter={existing_filter !== undefined}
                        any_filtered={menu_transform_state.filters.length > 0}
                        on_copy={() => copy_rect({
                            x: context_menu.display_col,
                            y: 0,
                            width: 1,
                            height: row_count,
                        }, true)}
                        on_hide={() => hide_source_column(source_column)}
                        {...(!source_rename_offered && menu_edits_shown && column_structure_offered
                            ? {
                                // CSV and TSV rename only new columns.
                                on_rename: () => {},
                                rename_disabled: true,
                                rename_disabled_reason: RENAME_ONLY_NEW_COLUMNS_MESSAGE,
                            }
                            : {})}
                        {...(source_rename_offered
                            ? {
                                rename_disabled: !editable_cells || header_texts_shortened
                                    || !header_column_can_be_renamed(
                                        sheet_meta,
                                        source_column,
                                    ),
                                ...(header_texts_shortened
                                    ? { rename_disabled_reason: SHORTENED_HEADER_RENAME_MESSAGE }
                                    : {}),
                                on_rename: () => {
                                    suppress_menu_restore_ref.current = true;
                                    set_rename_column({
                                        sourceColumn: source_column,
                                        initial: dirty_cells.get(
                                            `${header_source_row}:${source_column}`,
                                        )?.value
                                            ?? sheet_meta.columnHeaderEditTexts?.[source_column]
                                            ?? effective_column_names?.[source_column]
                                            ?? '',
                                    });
                                },
                            }
                            : {})}
                        on_sort={(direction, append) =>
                            apply_column_sort(source_column, direction, append)}
                        on_clear_column_sort={() => on_transform_change({
                            ...requested_transform_state,
                            sort: requested_transform_state.sort.filter((key) =>
                                key.colIndex !== source_column),
                        })}
                        on_clear_all_sorts={() => on_transform_change({
                            ...requested_transform_state,
                            sort: [],
                        })}
                        on_edit_filter={() => {
                            suppress_menu_restore_ref.current = true;
                            on_open_filter(
                                source_column,
                                { left: context_menu.x, top: context_menu.y },
                                () => grid_ref.current?.focus(),
                            );
                        }}
                        on_clear_column_filter={() => clear_filter_on_column(source_column)}
                        on_clear_all_filters={() => on_transform_change({
                            ...requested_transform_state,
                            filters: [],
                        })}
                        on_dismiss={dismiss_context_menu}
                        restore_focus={() => {
                            if (!suppress_menu_restore_ref.current) {
                                grid_ref.current?.focus();
                            }
                        }}
                    />
                );
            })()}
        </div>
    );
}
