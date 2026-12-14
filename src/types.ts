import type {
    ExcelHeaderOverride,
    WorkbookMeta,
    RenderedCell,
    PackedFormulaDependencies,
    PackedStructuredFormulaReferences,
    PackedFormulaCells,
    PackedPendingFormulaCells,
} from './data-source/interface';
import type { CompareRowStatus } from './diff-compare/compare-source';
import type { XlsxCellFormatFields, XlsxNumberFormat } from './spreadsheet-format';
import type {
    SnapshotDisposition,
    WorkbookSnapshot,
    WorkbookSnapshotIdentity,
} from './viewer-snapshot';
import { is_xlsx_formula_text } from './xlsx-formula';
import {
    hyperlinks_equal,
    is_matching_rich_text,
    rich_text_equal,
    rich_text_from_plain,
    type CellHyperlink,
    type RichCellFields,
    type RichText,
} from './cell-content';
import { sha256_hex } from './sha256';
import { text_units } from './data-source/row-text-weight';
import {
    has_pending_structural_changes,
    assert_pending_changes_encoded_bound,
    assert_pending_user_changes_encoded_bound,
    assert_json_encoded_bound,
    MAX_PENDING_USER_CHANGES_ENCODED_BYTES,
    is_valid_hyperlink,
    MAX_PENDING_APPENDED_ROWS,
    own_pending_structural_changes,
    own_pending_formula_reference_bases,
    own_formula_anchors,
    own_pending_row_cells,
    pending_cells_carry_formula_anchors,
    pending_structure_carries_formula_anchors,
    type PendingChangesFormat,
    own_saved_appended_row_snapshot,
    pending_changes_carry_layout,
    pending_rows,
    MAX_STRUCTURAL_CONFLICT_MESSAGE_LENGTH,
    PENDING_STRUCTURAL_CONFLICT_REASONS,
    type PendingAppendedRow,
    type PendingAppendBasis,
    type PendingColumn,
    type PendingRowCell,
    type StructuralBasis,
    type PendingRowFormatTemplate,
    type SavedAppendedRowSnapshot,
    type PendingTailRemoval,
    type PendingStructuralChanges,
    type PendingStructuralConflict,
    type PendingStructuralConflictReason,
    type PendingFormulaReferenceBasis,
    type RowIdentity,
} from './pending-changes';
import { current_worksheet_id } from './worksheet-identity';
export { worksheet_identity_key } from './worksheet-identity';
import type { FormulaAnchors } from './formula-anchors';
import type { ColumnIdentity } from './worksheet-layout';
import { is_plain_record } from './plain-record';
import { own_stored_cell_restore, stored_cell_restores_equal, stored_cells_match, type StoredCellRestore } from './stored-cell';
import type { WorksheetStoredCellKeys, WorksheetStoredCellWrites } from './stored-cell-receipt';
import { is_canonical_cell_key } from './cell-key';
import { MAX_SHEET_COLUMNS } from './spreadsheet-safety';
import {
    CELL_HIGHLIGHT_COLORS,
    type CellHighlightColor,
} from './cell-highlight-colors';
export { CELL_HIGHLIGHT_COLORS, type CellHighlightColor } from './cell-highlight-colors';
// Type-only, and deliberately so: `history-replay-protocol.ts` imports this
// module's sanitizers, so a value import here would close a runtime cycle. The
// `import type` is erased, and the protocol module stays the one place that
// knows how to validate its own payloads.
import type {
    AbandonHistoryReplayRequest,
    CommitHistoryReplayRequest,
    HistoryReplayCommitRefused,
    HistoryReplayCommitted,
    HistoryReplayPrepareRefused,
    HistoryReplayPrepared,
    PrepareHistoryReplayRequest,
} from './history-replay-protocol';
import type {
    FormulaCalculationAddress,
    FormulaCalculationEdit,
    FormulaCalculationLayout,
    FormulaCalculationResult,
} from './formula-calculation';
import type {
    FormulaDivergenceReview,
    FormulaImpact,
    FormulaImpactState,
} from './formula-divergence-review';

export interface WorkbookData {
    sheets: SheetData[];
    hasFormatting: boolean;
}

export interface SheetData {
    name: string;
    /** Stable format-neutral worksheet identity when the source exposes one. */
    worksheetId?: string;
    rows: (CellData | null)[][];
    merges: MergeRange[];
    columnCount: number;
    rowCount: number;
    formulaDependencies?: PackedFormulaDependencies;
    /** 3D-reference records the formula graph keeps only where they fit the caps. */
    optionalFormulaDependencies?: PackedFormulaDependencies;
    formulaCache?: import('./xlsx-formula-cache').FormulaCacheDependencies;
    structuredFormulaReferences?: PackedStructuredFormulaReferences;
    formulaCells?: PackedFormulaCells;
    pendingFormulaCells?: PackedPendingFormulaCells;
}

export interface CellData extends RichCellFields, XlsxCellFormatFields {
    raw: string | number | boolean | null;
    formatted: string;
    /** Effective A1 formula, including the leading `=` used by the editor. */
    formula?: string;
    /** The formula has no cached result that Table Viewer can display. */
    formulaResultPending?: true;
    /** Underlying finite numeric scalar when display-safe `raw` is text. */
    numericRaw?: number;
    bold: boolean;
    italic: boolean;
    rawType?: 'string' | 'number' | 'boolean' | 'date' | 'error' | 'empty';
}

export interface MergeRange {
    startRow: number;
    startCol: number;
    endRow: number;
    endCol: number;
}

/** Inclusive interval in the installed display-row coordinate space. */
export interface DisplayRowInterval {
    start: number;
    end: number;
}

export type SortDirection = 'asc' | 'desc';
export type TransformIntent = 'restore' | 'user' | 'cancel';

export interface SortKey {
    colIndex: number;
    direction: SortDirection;
}

const FILTER_OPERATORS = [
    'contains', 'notContains', 'equals', 'notEquals', 'startsWith', 'endsWith',
    'greaterThan', 'greaterThanOrEqual', 'lessThan', 'lessThanOrEqual', 'between',
    'notBetween', 'isEmpty', 'isNotEmpty', 'isOneOf',
] as const;

export type FilterOperator = typeof FILTER_OPERATORS[number];

export type RangeFilterOperator = 'between' | 'notBetween';

export function is_range_filter_operator(
    operator: FilterOperator,
): operator is RangeFilterOperator {
    return operator === 'between' || operator === 'notBetween';
}

export interface FilterEntry {
    id: string;
    colIndex: number;
    operator: FilterOperator;
    value?: string;
    secondValue?: string;
    /** `isOneOf` only: exact canonical identities that must NOT match. `null`
     * excludes blanks. Ordinary scalar identities are their raw values unless
     * they need escaping out of a source-owned internal identity namespace. */
    excludedValues?: (string | null)[];
    caseSensitive: boolean;
    enabled: boolean;
}

const STATA_BINARY_FILTER_IDENTITY =
    /^stata-binary:sha256:[0-9a-f]{64}:(?:0|[1-9]\d*)$/;
const ESCAPED_RAW_FILTER_IDENTITY_PREFIX = 'table-viewer:raw:';

/** True only for the exact internal identity format emitted by binary Stata strLs. */
export function is_stata_binary_filter_identity(value: string): boolean {
    return STATA_BINARY_FILTER_IDENTITY.test(value);
}

/**
 * Give ordinary raw strings a namespace disjoint from binary Stata identities.
 * The escape namespace escapes itself as well, keeping this mapping injective
 * without rewriting the overwhelmingly common persisted raw values.
 */
export function canonical_filter_identity_for_raw(value: string): string {
    return is_stata_binary_filter_identity(value)
        || value.startsWith(ESCAPED_RAW_FILTER_IDENTITY_PREFIX)
        ? `${ESCAPED_RAW_FILTER_IDENTITY_PREFIX}${value}`
        : value;
}

/** Recover the ordinary raw string represented by an escaped canonical identity. */
export function raw_value_from_escaped_filter_identity(
    value: string,
): string | undefined {
    return value.startsWith(ESCAPED_RAW_FILTER_IDENTITY_PREFIX)
        ? value.slice(ESCAPED_RAW_FILTER_IDENTITY_PREFIX.length)
        : undefined;
}

/** Checklist entries above either cap are never offered; a partial value list
 *  must not masquerade as complete. Blanks count as one entry. */
export const FILTER_DISTINCT_VALUE_LIMIT = 1_000;
export const FILTER_DISTINCT_VALUE_BYTE_LIMIT = 1024 * 1024;

export interface HistogramBin {
    lo: number;
    hi: number;
    count: number;
}

/** One categorical filter option. `value` is the canonical matching identity.
 * `rawValue` is a display-only raw preview when that identity is not safe to
 * show directly; `label` is source formatting and may duplicate another label. */
export interface FilterValueOption {
    value: string | null;
    rawValue?: string;
    label?: string;
}

export type FilterColumnKind = 'numeric' | 'orderedText' | 'text' | 'unknown';

export interface SheetTransformState {
    sort: SortKey[];
    filters: FilterEntry[];
    /** Sorted unique canonical source-row indices excluded from the view;
     *  positional annotations (like cellHighlights) — never re-associated on
     *  content change. */
    hiddenRows?: number[];
    /** Fingerprint of sheet identity + available column names. Prevents a saved
     *  transform from silently attaching to a reordered/replaced sheet. */
    schema?: string;
    /** Compare mode: keep only rows that are added, deleted, moved, or have a
     *  changed cell. A purely moved row has no changed cell and is not
     *  one-sided, so it has to be included deliberately — it is precisely the
     *  kind of row someone using this filter is looking for. Which rows those
     *  are is the compare source's answer, supplied to the transform rather
     *  than derived here — see PanelCore. */
    onlyChangedRows?: boolean;
}

/**
 * What an installed view was computed against. A record whose basis differs from an
 * incoming snapshot's describes rows that no longer exist.
 *
 * `generation` and `sourceGeneration` are between them sufficient: an Excel header
 * promotion reaches the view only through `PanelCore.adopt_source`, which bumps
 * both, so a changed header row cannot arrive on an unchanged basis. `schema` is not
 * redundant with them — it is the fingerprint `SheetTransformState.schema` is matched
 * against, so keeping it on the record lets one be checked against a sheet directly
 * rather than via the generations.
 */
export type ViewBasis = {
    generation: number;
    sourceGeneration: number;
    schema: string;
};

/**
 * Everything the webview needs to know about a view the host actually installed,
 * in one value. Only `transformInstalled` carries it, so holding one is proof that
 * an install happened — a refusal has no way to produce one.
 *
 * **Every field must be a fact about the rows this view contains.** That is what
 * makes the webview's same-basis retention sound: "same rows" is the only question a
 * delivery asks about a held record, so it can only license keeping fields that
 * "same rows" is evidence about. A field tracking anything else — the user's durable
 * intent, the pending-edit map, what has already been asked of the host — does not
 * belong here, because basis equality says nothing about it and the retention will
 * therefore go on holding a stale copy indefinitely, with no later delivery able to
 * correct it.
 *
 * Three review findings on this PR were that one pattern, which is why the rule is
 * now a *shape* rather than a paragraph readers have to remember. `rowCount` was
 * separately stored and could be invalidated apart from `permuted`; then
 * `hiddenEditedCellKeys` turned out to be edit-derived (fixed by the host
 * re-answering it on every delivery, not only at an install — see below); then
 * `rules` turned out to be a copy of durable intent for views that install nothing,
 * so a sibling panel's change to a *disabled* filter definition — which moves no row,
 * hence installs nothing and bumps no generation — left the copy stale, and Cancel
 * re-persisted it over the sibling's update.
 *
 * That third one was mitigated by prose specifying which reader was entitled to read
 * what, and reader discipline is exactly what had already failed twice. So the
 * discriminant does the work instead: **`permuted` is the union tag, and the two
 * row-describing fields exist only on the arm where they describe rows.** An active
 * rule set is precisely the set the host built the permutation from, and the hidden
 * keys are precisely the rows that permutation left out; when the host applied
 * nothing there is no permutation, hence no rules describing it and nothing it fails
 * to show, and a retained non-permuted record therefore has no `rules` for a later
 * reader to mistake for the user's current intent. Anything asking "what does the
 * user currently want?" reads durable state live.
 *
 * `permuted` is a sound tag for both fields and not just for `rules`: the host sets
 * it from whether it holds an index permutation at all, and it holds one exactly when
 * `compute_transform` found the rules active — a row-dropping filter and a bare
 * `hiddenRows` list included. So `permuted` means "this view drops and/or reorders
 * rows", which is the same condition under which a key can be out of sight.
 *
 * The durable-rule acknowledgement the install handler needs did not disappear with
 * the field; it moved to `transformInstalled.rules`, beside the record rather than in
 * it, because a message is read once and never retained. Anyone adding a field here
 * should expect the same question of it — and if the answer is "it is not about these
 * rows", the message is where it goes.
 *
 * The display-keyed row-height projection PR 4 added is the worked example of that last
 * sentence, and it is instructive because it looks like it belongs here. It is a fact
 * about these rows in the sense that its keys are this view's display rows. But it is a
 * *join* of the permutation with durable intent, and the durable half moves with no
 * generation bump at all — a `setRowHeights`, a sibling panel's write, an excel-header
 * plan edit — so a retained record's projection goes stale on an unchanged basis, which
 * is precisely the failure mode this shape exists to make impossible. What earned
 * `hiddenEditedCellKeys` its exemption does not transfer: those keys are correctable
 * because the webview holds a live dirty map to intersect them against, and there is no
 * live value to correct a height projection with. So it rides the deliveries instead —
 * `WorkbookSnapshot.rowHeightProjection` and `transformInstalled.rowHeights`, beside the
 * record exactly as `rules` is.
 */
export type SheetViewRecord =
    | {
        basis: ViewBasis;
        permuted: true;
        /**
         * The rules the host built this permutation from — not the durable intent,
         * which a sibling panel can change with no row movement at all. Non-optional:
         * the host writes `transform_indices` and `transform_states` in the same
         * statement pair, and only ever writes indices for a state
         * `transform_is_active` accepted, so a permutation always has rules.
         */
        rules: SheetTransformState;
        /** Effective row count, post-filter. */
        rowCount: number;
        /**
         * Canonical `"sourceRow:sourceColumn"` keys of the durable pending-edit *cells*
         * whose source row this view does not contain.
         *
         * Computed on the host because that is the only place both halves of the
         * question exist at once — the permutation and the durable dirty map.
         * Membership moves only at an install: an installed filter never recomputes
         * as the user types (an install reads saved values, or for a view choice or a
         * Reapply the unsaved ones its `cellValues` carry), and the user can only type into rows
         * the view is showing.
         *
         * Keys rather than a bare count, and this is the refinement worth keeping
         * straight. Membership moves only at an install, but the *count* is a function
         * of two things — membership and the set of edits — and the second moves on any
         * `pendingEditsChanged`, discard or successful save, none of which install
         * anything. A count sent from here therefore went stale the moment a
         * filtered-out edit was discarded, with no later install to correct it. Keys do
         * not: the webview intersects them with its live dirty map, which subtracts
         * every entry that left it, exactly and with no message from the host.
         *
         * Subtraction is only half of it, though, and the other half is why every
         * *delivery* carries these keys too and not only `transformInstalled` (see
         * `WorkbookSnapshot.hiddenEditedCellKeys`). "A new edit can only be typed into
         * a row the view is showing" is true of an installed view and false across an
         * install: an edit typed while a hiding transform was still computing is in no
         * durable map when the install reads one, and the install then excludes its
         * row, so that install's answer omits a genuinely hidden edit and no later
         * install will correct it. Nothing the webview holds can add it back. So the
         * host re-answers on the same-basis refresh `pendingEditsChanged` already
         * triggers, the webview takes the fresh keys onto the record it is keeping, and
         * the two directions are complete: deliveries add, the live intersection
         * subtracts. Both the number the webview renders and the acknowledgement
         * identity it derives come from that one value, which is why they cannot
         * disagree (see `stale_view_signature`).
         *
         * Unbounded in principle and deliberately uncapped: the set is a subset of the
         * dirty map's keys, and the whole dirty map — keys plus values plus bases —
         * already crosses this protocol on every persist, so this is strictly smaller
         * than traffic the design already accepts.
         *
         * `commit_transform_reconciliation` is the one other writer of a permutation,
         * and it is not an exception so much as a non-event: it publishes no record at
         * all, so a reconciliation leaves the membership half exactly as stale as the
         * `rowCount` beside it, and the same later `transformInstalled` refreshes both.
         * That is the argument for carrying this on the record rather than beside it —
         * one fact about one installed view cannot drift out of step with itself.
         *
         * Cells, not rows, because two edits in one hidden row are two pieces of
         * unsaved work the user cannot see.
         */
        hiddenEditedCellKeys: readonly string[];
    }
    | {
        basis: ViewBasis;
        permuted: false;
        /**
         * The sheet's own row count. The host applied nothing, so this is every row the
         * metadata has — which is also why this arm has no `hiddenEditedCellKeys`: a
         * view containing every row cannot fail to show an edited one.
         */
        rowCount: number;
    };

/** Allocation/persistence guard shared by webview sanitization and host plans. */
export const MAX_PERSISTED_HIDDEN_ROWS = 1_000_000;
/** Said by the host's transform admission and by the window's Hide rows, past that guard. */
export const TOO_MANY_HIDDEN_ROWS_MESSAGE = 'Too many hidden rows to persist.';

/**
 * Cap on one sheet's durable custom row heights.
 *
 * **This bound is a deliberate behaviour regression, said plainly here because it is the
 * kind of thing a reader deserves to find at the constant rather than in a bug report.**
 * Before heights became source-keyed the webview wrote `PerFileState.rowHeights` itself
 * and nothing counted the entries, so a select-all row resize on a sheet of *any* size
 * was persisted. From this change on, a select-all resize on a sheet with more than this
 * many rows is refused outright: nothing is written, no row keeps its new height, and the
 * user is warned with the limit named (`ROW_HEIGHT_LIMIT_WARNING`, `viewer-controller`).
 * Sheets at or under the bound are unaffected.
 *
 * The refusal is the price of the projection. A row resize commits the user's whole row
 * selection, which can be select-all, so `setRowHeights` can legitimately name every row
 * of the sheet. That is intended and supported up to this bound; past it the cost is not
 * the persisted bytes but the work every later delivery does. The host allocates two
 * `Uint32Array`s the size of the request in `map_display_rows_to_source`, and then
 * re-derives the display-keyed projection once per sheet per delivery — an O(overrides)
 * walk whose `overrides` would be the row count from then on, for the life of the file.
 * An uncapped map makes every snapshot O(rows), which is the cost this renderer exists
 * to have stopped paying.
 *
 * The nearest relative is `MAX_HIGHLIGHTED_CELLS_PER_FILE` (100_000), not
 * `MAX_PERSISTED_HIDDEN_ROWS` (1_000_000). Highlights are the other durable, host-owned,
 * key/value collection built one user gesture at a time, re-counted whole on every
 * mutation, and refused as a whole with a warning that names the limit — the same shape
 * in every respect. Hidden rows are the poor comparison: a sorted integer array, consumed
 * once when a permutation is computed, produced by a gesture whose entire point is to
 * name many rows at once.
 *
 * An order of magnitude below the highlight cap because a height is re-projected on
 * *every delivery* where a highlight is not, and because ten thousand hand-resized rows
 * is already far past any real gesture except select-all on a small sheet. Select-all on
 * a large one is the case this exists to bound, and refusing it is the accepted cost.
 */
export const MAX_PERSISTED_ROW_HEIGHTS = 10_000;

/**
 * The one sentence a refused `setRowHeights` says, whichever bound it hit, and
 * a refused row auto-fit with it (the window says it: see `setSourceRowHeights`).
 *
 * There are two enforcement points and they cannot be merged — one counts the rows a
 * single request names, before `map_display_rows_to_source` allocates against them; the
 * other counts the map the file would end up holding, which only the durable state can
 * answer. But they are the same bound and the same disappointment, so they say the same
 * thing: a user who reached the limit by one select-all and a user who reached it by a
 * hundred small drags have the identical problem and the identical remedy.
 *
 * Names the number, on `MAX_HIGHLIGHTED_CELLS_PER_FILE`'s wording ("A file may contain
 * at most …"), because "too many" alone is a dead end — it tells the user they are over
 * a line without telling them where the line is, and there is no UI that shows them how
 * many custom heights the sheet already holds. Locale is pinned so the message is
 * stable in tests and in every host's log.
 */
export const ROW_HEIGHT_LIMIT_WARNING =
    'Too many resized rows to persist: a sheet may keep at most '
    + `${MAX_PERSISTED_ROW_HEIGHTS.toLocaleString('en-US')} custom row heights.`;

/** A run of consecutive canonical source rows and one height. `null`: no custom height. */
export interface SourceRowHeightRun {
    readonly start: number;
    readonly end: number;
    readonly height: number | null;
}

/** What a row-height write changed: the height it set, and what the changed rows held. */
export interface RowHeightsChange {
    readonly height: number | null;
    /** Ascending, disjoint runs of the source rows whose stored height changed. */
    readonly before: readonly SourceRowHeightRun[];
}

/** One source column's stored width before and after a write. `null`: none stored. */
export interface ColumnWidthChange {
    readonly column: number;
    readonly before: number | null;
    readonly after: number | null;
}

/** The columns of one worksheet whose stored width a write changed, ascending. */
export interface ColumnWidthsSheetChange {
    readonly sheetIndex: number;
    readonly columns: readonly ColumnWidthChange[];
}

/** The widths one `setColumnWidths` asks for on one worksheet. */
export interface ColumnWidthsSheetRequest {
    readonly sheetIndex: number;
    readonly sheetName: string;
    readonly widths: readonly { readonly column: number; readonly width: number | null }[];
}

export interface SheetColumnVisibilityState {
    /** Canonical visibility stores exactly one side, choosing the smaller list. */
    hiddenColumns?: number[];
    visibleColumns?: number[];
    /** Uses the same sheet identity fingerprint as transform descriptors. */
    schema?: string;
}

/** Compact rectangular-union selection: display-row runs crossed with sorted
 * canonical source columns. Adjacent row runs must be coalesced by the sender. */
export interface CellHighlightSelection {
    displayRows: DisplayRowInterval[];
    sourceColumns: number[];
}

export type CellHighlightMutation =
    | { type: 'set'; color: CellHighlightColor }
    | { type: 'clear' };

export interface SheetCellHighlightState {
    /** Same sheet/column identity fingerprint used by transforms and visibility. */
    schema: string;
    /** Canonical `"sourceRow:sourceColumn"` keys. */
    cells: Record<string, CellHighlightColor>;
}

/**
 * One cell whose highlight a gesture moved.
 *
 * Names a sheet INDEX rather than a worksheet identity, because that is what both
 * sides of the host's compare-and-set agree on; a renderer resolves it against
 * the sheet list it holds. Computed by `highlight_state_deltas`.
 */
export interface HighlightCellDelta {
    readonly sheetIndex: number;
    readonly sourceRow: number;
    readonly sourceColumn: number;
    /** `null` for "no highlight" on either side. */
    readonly before: CellHighlightColor | null;
    readonly after: CellHighlightColor | null;
}

export interface CellHighlightState {
    /** Most recent physical file content observed for these positional annotations. */
    sourceDigest: string;
    sheets: (SheetCellHighlightState | undefined)[];
}

export const EMPTY_TRANSFORM: SheetTransformState = {
    sort: [],
    filters: [],
};

export function transform_is_active(state: SheetTransformState | undefined): boolean {
    return !!state && (
        state.sort.length > 0
        || state.filters.some((entry) => entry.enabled)
        || (state.hiddenRows?.length ?? 0) > 0
        || state.onlyChangedRows === true
    );
}

export function transform_has_entries(state: SheetTransformState | undefined): boolean {
    return !!state && (
        state.sort.length > 0
        || state.filters.length > 0
        || (state.hiddenRows?.length ?? 0) > 0
        || state.onlyChangedRows === true
    );
}

/**
 * Columns whose *values* the installed transform reads: sort keys plus the
 * columns of enabled filters. `hiddenRows` contributes nothing — hiding is by row
 * identity, not by value, so no edit can change whether a row is hidden.
 *
 * That exclusion is about this question only, and it is easy to mistake for a
 * general claim that `hiddenRows` never matters to the stale-view notice. It does:
 * hiding a row takes any unsaved edit in it out of sight, which is a different
 * question — not "can an edit change membership?" but "which unsaved cells is the
 * user not being shown?". `SheetViewRecord.hiddenEditedCellKeys` answers that one,
 * over `hiddenRows` and enabled filters alike, and `stale_view_signature` folds
 * both answers in. Neither belongs in the other.
 *
 * Lives here rather than in `table-transform.ts` because both bundles need it:
 * the host computes permutations from it (`needed_columns` delegates), and the
 * webview decides from it whether an edit lands in a column the displayed order
 * depends on. `table-transform.ts` is host-only.
 */
export function transform_read_columns(
    state: SheetTransformState | undefined,
): Set<number> {
    const columns = new Set<number>();
    if (!state) return columns;
    for (const key of state.sort) columns.add(key.colIndex);
    for (const entry of state.filters) {
        if (entry.enabled) columns.add(entry.colIndex);
    }
    return columns;
}

/**
 * A sheet's header names, or its header edit texts, costing more than this
 * many characters as JSON (six for one JSON writes as `\uXXXX`, two for a
 * quote, a backslash or a short escape) are shortened in the webview's snapshot: every snapshot
 * carries them, and one is posted on each column hide. No real header row
 * comes near it (256 columns of 2,000 characters); a small workbook can
 * reach it by repeating one shared string.
 */
export const HEADER_TEXTS_SHORTENED_ABOVE = 512 * 1024;
/** Each shortened header text keeps this many characters. */
export const HEADER_PREVIEW_CHARACTERS = 1_024;

const header_units = new WeakMap<readonly string[], number>();

/** The JSON cost of a sheet's header texts, in `text_units`. */
export function header_texts_units(texts: readonly string[] | undefined): number {
    if (texts === undefined) return 0;
    let total = header_units.get(texts);
    if (total === undefined) {
        total = 0;
        // Quotes, backslashes and the short escapes cost two characters too.
        // eslint-disable-next-line no-control-regex
        for (const text of texts) total += text_units(text) + (text.match(/["\\\b\f\n\r\t]/g)?.length ?? 0);
        header_units.set(texts, total);
    }
    return total;
}

/**
 * Whether the sheet's header names are, or in the snapshot would be,
 * shortened. On the host, from the full names; in the webview, from the
 * snapshot's mark, since a sheet the snapshot left whole is under the limit.
 * Delimited, Parquet and .dta grids are never shortened.
 */
export function header_names_shortened(
    sheet: Pick<WorkbookMeta['sheets'][number], 'columnNames' | 'columnNamesShortened' | 'unnamedSingleSheet'>,
): boolean {
    return sheet.columnNamesShortened === true
        || (sheet.unnamedSingleSheet !== true && header_texts_units(sheet.columnNames) > HEADER_TEXTS_SHORTENED_ABOVE);
}

export function shortened_header_text(text: string): string {
    return text.length > HEADER_PREVIEW_CHARACTERS ? text.slice(0, HEADER_PREVIEW_CHARACTERS) : text;
}

const names_digests = new WeakMap<readonly string[], string>();

/** SHA-256 of the ordered names, as JSON (which also keeps lone surrogates apart). */
function header_names_digest(names: readonly string[]): string {
    let digest = names_digests.get(names);
    if (digest === undefined) {
        digest = `sha256:${sha256_hex(JSON.stringify(names))}`;
        names_digests.set(names, digest);
    }
    return digest;
}

/**
 * The sheet identity a saved view, column visibility or highlight is kept
 * under: the sheet's name, column count and names. Names over the limit are
 * named by a digest of the full names in order, which only the host can
 * take; the snapshot carries it as `transformSchema`, and the webview uses
 * that as it is. Edit texts play no part, so a prospective sheet built from
 * names alone gets the reopened file's schema.
 */
export function transform_schema_for_sheet(
    sheet: WorkbookMeta['sheets'][number],
): string {
    if (sheet.transformSchema !== undefined) return sheet.transformSchema;
    const names = sheet.columnNames;
    return JSON.stringify([
        sheet.name,
        sheet.columnCount,
        names !== undefined && header_names_shortened(sheet) ? header_names_digest(names) : names ?? null,
    ]);
}

/**
 * Whether a stored schema names this expected one. Besides equality, a
 * schema saved with the full names of a sheet whose names are now named by
 * their digest matches when those names, in order, give the same digest.
 */
export function transform_schema_matches(stored: unknown, expected: string): boolean {
    if (stored === expected) return true;
    if (typeof stored !== 'string' || stored.length <= expected.length) return false;
    let parsed: unknown;
    try {
        parsed = JSON.parse(stored);
    } catch {
        return false;
    }
    if (
        !Array.isArray(parsed)
        || parsed.length !== 3
        || !Array.isArray(parsed[2])
        || !parsed[2].every((name) => typeof name === 'string')
    ) return false;
    const names = parsed[2] as string[];
    if (header_texts_units(names) <= HEADER_TEXTS_SHORTENED_ABOVE) return false;
    return JSON.stringify([parsed[0], parsed[1], header_names_digest(names)]) === expected;
}

/** Recover only the stable sheet identity from a transform fingerprint. */
export function sheet_name_from_transform_schema(schema: unknown): string | undefined {
    if (typeof schema !== 'string') return undefined;
    try {
        const parsed: unknown = JSON.parse(schema);
        return Array.isArray(parsed) && typeof parsed[0] === 'string'
            ? parsed[0]
            : undefined;
    } catch {
        return undefined;
    }
}
export interface ScrollPosition {
    top: number;
    left: number;
}

export interface PerFileState {
    columnWidths?: (Record<number, number> | undefined)[];
    /**
     * Per-sheet custom row heights in pixels, keyed by **canonical source row** —
     * the same key space as `pendingEdits` and `cellHighlights`, and deliberately
     * so.
     *
     * Source-keyed because a durable annotation has to survive everything that
     * renumbers display rows: a sort, a filter, an explicit row hide, an Excel
     * first-row-header promotion. A display-keyed map does not merely go stale
     * under those, it becomes *wrong* — it names other rows — and the previous
     * design's only defence was to stop honouring the map entirely whenever a
     * transform was installed, which is why custom heights visibly vanished on
     * sort and returned on clear. Source keys have no such failure mode: the row a
     * height belongs to is identified by what it *is* rather than by where it
     * currently sits, so every permutation is a rendering question — answered by a
     * sparse display-keyed projection the host recomputes per delivery
     * (`WorkbookSnapshot.rowHeightProjection`) and per install
     * (`transformInstalled.rowHeights`) — rather than a storage one.
     *
     * The host is the only writer, and the webview is not even a *reader*. This field
     * is absent from `LayoutStatePatch`, joining `transforms`, `columnVisibility` and
     * `cellHighlights` as state a `stateChanged` message cannot touch — see
     * `layout-state-patch.ts` — and it is absent from `NormalizedPerFileState`, so no
     * delivery carries it either. Neither absence is tidiness. The webview cannot map
     * display→source for a select-all resize (it has not loaded those rows), so if it
     * could patch this leaf its only options would be to write display keys or to write
     * nothing, and the first is the bug above; and a copy it merely *held* would be a
     * source-keyed map sitting beside the display-keyed projection it renders from,
     * which is the confusion the re-keying exists to end. Not sending it is also
     * strictly cheaper on the wire, which matters most exactly where it is largest: a
     * pre-cap legacy select-all map. Writes arrive as `setRowHeights`, which the host
     * maps and clamps.
     *
     * Existing persisted maps are *migrated*, not reinterpreted, and the
     * difference from `pendingEdits` is worth stating because the two arguments
     * look alike and only one of them closes. Both rest on "no key was ever
     * written under a row permutation", which holds here for a stronger reason
     * than it does for edits: the suppression that replaced the map with `{}`
     * under an active transform was introduced by the very commit that added
     * sorting and filtering, so no released version could write a permuted height
     * even in principle. But heights are not confined to CSV, and for XLS/XLSX the
     * *projection* can differ from the source with no permutation in sight: an
     * active first-row-header promotion removes the header row from the display
     * space and shifts everything after it up one. Keys written under one of those
     * promotions are therefore off by one, which no reinterpretation can fix.
     *
     * Hence `rowHeightsVersion`. The pass recovers what is recoverable rather than
     * discarding the user's work wholesale: for a sheet with an active promotion the
     * inverse of the display space is `source = d < h ? d : d + 1` for header row
     * `h`, so the keys are *shifted* when `h === 0` and dropped only when `h > 0`,
     * where a manual header row could have moved while the promotion stayed active
     * and the old key space is not reliably reconstructible. Sheets with no active
     * promotion are already canonical and are left alone, CSV among them —
     * `rowCount === sourceRowCount` there and no promotion exists. See
     * `plan_excel_candidate_state`, and `migrate_row_heights_for_file` for why the
     * *other* writer of `excelFirstRowHeaderActive` — `plan_excel_override_state` — has
     * to discharge the same pass rather than leave it to a later load.
     */
    rowHeights?: (Record<number, number> | undefined)[];
    scrollPosition?: (ScrollPosition | undefined)[];
    activeSheetIndex?: number;
    tabOrientation?: 'horizontal' | 'vertical' | null;
    /**
     * Durable CSV edits, keyed `"<canonical source row>:<source column>"`.
     *
     * Existing persisted maps are *reinterpreted* as source-keyed rather than
     * migrated, because no key was ever created under a row permutation, so every
     * stored key is already canonical. Three independent facts make that argument
     * complete:
     *
     *  - CSV reports `rowCount === sourceRowCount` (`CsvDataSource.meta`,
     *    data-source/csv-source.ts:139-140), so for the one editable format
     *    display rows and source rows are the same numbers whenever no transform
     *    is installed.
     *  - No version that could have written one of these keys allowed a transform
     *    to be installed while editing: the host refused it whenever an edit
     *    session existed, and the webview refused both directions independently.
     *    That is a statement about the versions that wrote the data, and it is
     *    what the reinterpretation rests on — not a live invariant. Transforms and
     *    edit sessions now coexist (see `admit_transform_for_phase` in
     *    viewer-controller.ts), which is safe for the *conclusion* below because
     *    commits resolve the canonical source row before keying, so a key written
     *    under a permutation is canonical too.
     *  - `resolve_csv_save_hydration` (webview/csv-save-lifecycle.ts) passes keys
     *    through verbatim, so a round-trip through the save lifecycle cannot
     *    rewrite one either.
     *
     * So a stored key was written either with no transform installed (where the
     * two row spaces coincide) or not at all. A migration pass would therefore
     * have nothing to change, and would need a row permutation it cannot
     * reconstruct — permutations are deliberately never persisted (see
     * `transforms` below).
     *
     * ---
     *
     * **Worksheet scoping.** The map above describes one sheet's edits. Since
     * .xlsx worksheets became editable the leaf is a *positional array* of those
     * maps, indexed by sheet, because the unit of editing is the worksheet: each
     * sheet has its own dirty state and its own save.
     *
     * Each slot also carries the `sheetName` it was written against.  A bare
     * positional array is not sufficient on its own: nothing stops the workbook
     * being reordered in Excel between sessions, and a slot reattached by
     * position alone would then hand one sheet's unsaved edits to a different
     * sheet — silently, and keyed to rows that mean something else. On load a
     * slot whose name does not match the workbook is dropped rather than
     * reattached, which loses a draft only in the case where honouring it would
     * corrupt the wrong worksheet.
     *
     * Legacy flat maps migrate to slot 0 with no name recorded (see
     * `decode_stored_per_file_state`). That is exactly right for the data that
     * exists: only CSV was ever editable, CSV is single-sheet, so slot 0 *is* the
     * sheet, and an absent name is treated as "matches whatever is there".
     */
    pendingEdits?: (WorksheetPendingEdits | undefined)[];
    /**
     * A structural save's durable rekey intent, between storing it and applying
     * it after the write. In memory it sits here; on disk it is stored only
     * inside the version-2 `pendingEdits` envelope (see
     * `stringify_stored_per_file_state`), so a build that cannot read version 2
     * rejects the whole entry instead of dropping the intent on its next write.
     */
    structuralRekeyIntent?: StructuralRekeyIntent;
    /** Explicit Excel first-row choices keyed by worksheet name. Missing = auto. */
    excelFirstRowHeaders?: Record<string, ExcelHeaderOverride>;
    /** Last effective projection by worksheet name, used to detect closed-view changes. */
    excelFirstRowHeaderActive?: Record<string, boolean>;
    /** One-time migration marker for row-addressed state created before headers. */
    excelFirstRowHeaderVersion?: 1;
    /**
     * One-time migration marker saying `rowHeights` has been reconciled with the
     * canonical source-row key space it is now documented in. Separate from
     * `excelFirstRowHeaderVersion` rather than folded into it: that marker is
     * already `1` in every file this migration needs to run on, so reusing it would
     * make the pass unreachable exactly where it is needed.
     */
    rowHeightsVersion?: 1;
    /** Per-sheet view-only sort/filter descriptors. Computed row permutations
     *  are deliberately never persisted. */
    transforms?: (SheetTransformState | undefined)[];
    /** Per-sheet hidden source columns. Display projections are derived and are
     *  deliberately never persisted. */
    columnVisibility?: (SheetColumnVisibilityState | undefined)[];
    /** Sparse annotations keyed by canonical source row and source column. */
    cellHighlights?: CellHighlightState;
    /**
     * Per-sheet choice between formatted display values and raw cell values.
     *
     * Sparse: an absent entry means formatted, which is the default and by far the
     * common case, so a workbook nobody has touched stores nothing. Per sheet rather
     * than per workbook because reading one sheet raw while another stays formatted
     * is a real thing to want (#154).
     */
    showFormatting?: (boolean | undefined)[];
}

/** A worksheet's Header Row as a window is shown it. */
export interface ExcelHeaderSide {
    readonly mode: 'auto' | ExcelHeaderOverride;
    /** The Header Row's canonical source row while one is shown; absent when none is. */
    readonly row?: number;
}

/**
 * The side `excelFirstRowHeader` describes. An active automatic header carries
 * no `sourceRow`, because it is always the first row.
 */
export function excel_header_side(header: {
    readonly mode: 'auto' | ExcelHeaderOverride;
    readonly active: boolean;
    readonly sourceRow?: number;
}): ExcelHeaderSide {
    return header.active
        ? { mode: header.mode, row: header.sourceRow ?? 0 }
        : { mode: header.mode };
}

export function excel_header_sides_equal(left: ExcelHeaderSide, right: ExcelHeaderSide): boolean {
    return left.mode === right.mode && left.row === right.row;
}

/**
 * What one Header Row write changed for its worksheet, taken across the
 * durable compare-and-set: the only place both sides are in hand. A window's
 * own view of the hidden rows can be stale, and another window can change the
 * worksheet inside the request's round trip, so a difference measured by the
 * window that asked could name a change it did not make.
 */
export interface ExcelHeaderChange {
    readonly before: ExcelHeaderSide;
    readonly after: ExcelHeaderSide;
    /** Canonical source rows the write hid and showed; ascending, unique, disjoint. */
    readonly hidden: readonly number[];
    readonly shown: readonly number[];
}

/**
 * A Header Row state to install by source row: how a header step is replayed.
 * A gesture names what the person pointed at (a toggle, a display row); a
 * target names where the header was.
 */
export interface ExcelHeaderTarget {
    readonly mode: 'auto' | ExcelHeaderOverride;
    /**
     * `'on'` only, and required with it: the source row to use as the Header
     * Row, or `null` for "on, with no row to use" (every row hidden).
     */
    readonly headerSourceRow?: number | null;
    /** Source rows to hide and to show in the same write. */
    readonly hideRows?: readonly number[];
    readonly showRows?: readonly number[];
}

/**
 * Whether a `setExcelFirstRowHeader` request that carries a `target` is well
 * formed. A target replaces the gesture's `unhideAll` and `headerRow`; its
 * `enabled` restates the mode; a source row goes with `'on'` and only with it;
 * and no row is in both row lists. (A row may repeat within one list.)
 */
export function excel_header_target_request_valid(request: {
    readonly enabled: boolean;
    readonly unhideAll?: boolean;
    readonly headerRow?: number;
    readonly target: ExcelHeaderTarget;
}): boolean {
    const target = request.target as Partial<ExcelHeaderTarget> | null;
    if (target === null || typeof target !== 'object') return false;
    if (request.unhideAll !== undefined || request.headerRow !== undefined) return false;
    if (target.mode !== 'auto' && target.mode !== 'on' && target.mode !== 'off') return false;
    if (request.enabled !== (target.mode === 'on')) return false;
    const row = target.headerSourceRow;
    if (target.mode === 'on') {
        if (row !== null && !(typeof row === 'number' && Number.isInteger(row) && row >= 0)) {
            return false;
        }
    } else if (row !== undefined) {
        return false;
    }
    const seen = new Set<number>();
    for (const rows of [target.hideRows, target.showRows]) {
        if (rows === undefined) continue;
        if (!Array.isArray(rows) || rows.length > MAX_PERSISTED_HIDDEN_ROWS) return false;
        const own = new Set<number>();
        for (const entry of rows) {
            if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0) return false;
            // A row may repeat inside one list; it may not be in both.
            if (seen.has(entry)) return false;
            own.add(entry);
        }
        for (const entry of own) seen.add(entry);
    }
    return true;
}

export function sanitize_excel_header_overrides(
    value: unknown,
): Record<string, ExcelHeaderOverride> {
    const result = Object.create(null) as Record<string, ExcelHeaderOverride>;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    for (const [name, mode] of Object.entries(value)) {
        if (name.length > 0 && (mode === 'on' || mode === 'off')) {
            result[name] = mode;
        }
    }
    return result;
}

export function sanitize_excel_header_active(
    value: unknown,
): Record<string, boolean> {
    const result = Object.create(null) as Record<string, boolean>;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    for (const [name, active] of Object.entries(value)) {
        if (name.length > 0 && typeof active === 'boolean') result[name] = active;
    }
    return result;
}

export interface LegacyPerFileState {
    columnWidths?: Record<string, Record<number, number>>;
    rowHeights?: Record<string, Record<number, number>>;
    scrollPosition?: Record<string, ScrollPosition>;
    activeSheet?: string;
    tabOrientation?: 'horizontal' | 'vertical' | null;
}
export type StoredPerFileState = PerFileState | LegacyPerFileState;

export { is_plain_record };

function is_non_negative_integer(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function is_finite_number(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function invalid_leaf(name: string): never {
    throw new TypeError(`Persisted file state ${name} is invalid.`);
}

function validate_number_record(value: unknown, name: string): void {
    if (!is_plain_record(value)) invalid_leaf(name);
    for (const [key, entry] of Object.entries(value)) {
        if (!/^\d+$/.test(key) || !is_finite_number(entry)) invalid_leaf(name);
    }
}

function validate_number_record_collection(value: unknown, name: string): void {
    if (Array.isArray(value)) {
        for (const entry of value) {
            if (entry !== null && entry !== undefined) validate_number_record(entry, name);
        }
        return;
    }
    if (is_plain_record(value)) {
        for (const entry of Object.values(value)) validate_number_record(entry, name);
        return;
    }
    invalid_leaf(name);
}

function validate_scroll_position(value: unknown, name: string): void {
    if (
        !is_plain_record(value)
        || !is_finite_number(value.top)
        || !is_finite_number(value.left)
    ) invalid_leaf(name);
}

function validate_scroll_positions(value: unknown): void {
    if (Array.isArray(value)) {
        for (const entry of value) {
            if (entry !== null && entry !== undefined) validate_scroll_position(entry, 'scrollPosition');
        }
        return;
    }
    if (is_plain_record(value)) {
        for (const entry of Object.values(value)) validate_scroll_position(entry, 'scrollPosition');
        return;
    }
    invalid_leaf('scrollPosition');
}

function validate_integer_array(value: unknown, name: string): void {
    if (!Array.isArray(value) || value.some((entry) => !is_non_negative_integer(entry))) {
        invalid_leaf(name);
    }
}

const FILTER_OPERATOR_SET = new Set<unknown>(FILTER_OPERATORS);

function validate_transforms(value: unknown): void {
    if (!Array.isArray(value)) invalid_leaf('transforms');
    for (const transform of value) {
        if (transform === null || transform === undefined) continue;
        if (!is_plain_record(transform) || !Array.isArray(transform.sort) || !Array.isArray(transform.filters)) {
            invalid_leaf('transforms');
        }
        for (const sort of transform.sort) {
            if (!is_plain_record(sort) || !is_non_negative_integer(sort.colIndex)
                || (sort.direction !== 'asc' && sort.direction !== 'desc')) invalid_leaf('transforms');
        }
        for (const filter of transform.filters) {
            if (!is_plain_record(filter) || typeof filter.id !== 'string'
                || !is_non_negative_integer(filter.colIndex) || !FILTER_OPERATOR_SET.has(filter.operator)
                || typeof filter.caseSensitive !== 'boolean' || typeof filter.enabled !== 'boolean'
                || (filter.value !== undefined && typeof filter.value !== 'string')
                || (filter.secondValue !== undefined && typeof filter.secondValue !== 'string')
                || (filter.excludedValues !== undefined && (!Array.isArray(filter.excludedValues)
                    || filter.excludedValues.some((entry) => entry !== null && typeof entry !== 'string')))) {
                invalid_leaf('transforms');
            }
        }
        if (transform.hiddenRows !== undefined) validate_integer_array(transform.hiddenRows, 'transforms');
        if (transform.schema !== undefined && typeof transform.schema !== 'string') invalid_leaf('transforms');
    }
}

function validate_show_formatting(value: unknown): void {
    if (!Array.isArray(value)) invalid_leaf('showFormatting');
    for (const entry of value) {
        if (entry === null || entry === undefined) continue;
        if (typeof entry !== 'boolean') invalid_leaf('showFormatting');
    }
}

function validate_column_visibility(value: unknown): void {
    if (!Array.isArray(value)) invalid_leaf('columnVisibility');
    for (const visibility of value) {
        if (visibility === null || visibility === undefined) continue;
        if (!is_plain_record(visibility)) invalid_leaf('columnVisibility');
        if (visibility.hiddenColumns !== undefined) {
            validate_integer_array(visibility.hiddenColumns, 'columnVisibility');
        }
        if (visibility.visibleColumns !== undefined) {
            validate_integer_array(visibility.visibleColumns, 'columnVisibility');
        }
        if (visibility.schema !== undefined && typeof visibility.schema !== 'string') {
            invalid_leaf('columnVisibility');
        }
    }
}

function validate_cell_highlights(value: unknown): void {
    if (!is_plain_record(value) || typeof value.sourceDigest !== 'string' || !Array.isArray(value.sheets)) {
        invalid_leaf('cellHighlights');
    }
    for (const sheet of value.sheets) {
        if (sheet === null || sheet === undefined) continue;
        if (!is_plain_record(sheet) || typeof sheet.schema !== 'string' || !is_plain_record(sheet.cells)) {
            invalid_leaf('cellHighlights');
        }
        for (const [key, color] of Object.entries(sheet.cells)) {
            if (!is_canonical_cell_key(key)
                || !(CELL_HIGHLIGHT_COLORS as readonly unknown[]).includes(color)) {
                invalid_leaf('cellHighlights');
            }
        }
    }
}

/** Validate one sheet's cell map, rejecting the whole leaf on any malformed entry.
 *  Durable state is ours, so a malformed field there is corruption: entries
 *  are held to the same strict shape as lifecycle wire identities, rejected
 *  rather than repaired the way save-ingress sanitizing repairs them. */
/**
 * A stored cell's formula fields with every worksheet identity in the current
 * form (see `current_worksheet_id`); the same object when nothing changes.
 * Durable state only: the wire always carries current identities.
 */
function with_current_formula_worksheet_ids<T extends {
    readonly formulaReferenceBases?: readonly PendingFormulaReferenceBasis[];
    readonly formulaAnchors?: FormulaAnchors;
}>(cell: T): T {
    let changed = false;
    const bases = cell.formulaReferenceBases?.map((basis) => {
        const id = current_worksheet_id(basis.targetWorksheetId, basis.targetSheetName);
        if (id === basis.targetWorksheetId) return basis;
        changed = true;
        return { ...basis, targetWorksheetId: id };
    });
    const references = cell.formulaAnchors?.references.map((reference) => {
        const worksheet = reference.worksheet;
        const id = current_worksheet_id(worksheet?.worksheetId, worksheet?.sheetName);
        if (worksheet === undefined || id === worksheet.worksheetId) return reference;
        changed = true;
        return { ...reference, worksheet: { ...worksheet, worksheetId: id } };
    });
    if (!changed) return cell;
    return {
        ...cell,
        ...(bases === undefined ? {} : { formulaReferenceBases: bases }),
        ...(references === undefined ? {} : { formulaAnchors: { ...cell.formulaAnchors!, references } }),
    };
}

function with_current_row_formula_worksheet_ids<T extends {
    readonly cells: Readonly<Record<string | number, Parameters<typeof with_current_formula_worksheet_ids>[0]>>;
}>(row: T): T {
    let cells: Record<string, unknown> | undefined;
    for (const [column, cell] of Object.entries(row.cells)) {
        const current = with_current_formula_worksheet_ids(cell);
        if (current === cell) continue;
        cells ??= { ...row.cells };
        cells[column] = current;
    }
    return cells === undefined ? row : { ...row, cells };
}

function validate_edit_cells(value: unknown): Record<string, string | CsvDirtyEntry> {
    if (!is_plain_record(value)) invalid_leaf('pendingEdits');
    for (const [key, entry] of Object.entries(value)) {
        if (!is_canonical_cell_key(key)) invalid_leaf('pendingEdits');
        if (typeof entry !== 'string' && !is_strict_wire_dirty_entry(entry)) {
            invalid_leaf('pendingEdits');
        }
    }
    return value as Record<string, string | CsvDirtyEntry>;
}

/**
 * A decoded slot with every worksheet identity in the current form: its own,
 * and those its cells', Pending Rows' and Pending Columns' formulas name.
 */
function within_pending_changes_bound(slot: WorksheetPendingEdits): WorksheetPendingEdits | undefined {
    try {
        assert_pending_changes_encoded_bound(slot);
        return slot;
    } catch {
        return undefined;
    }
}

function with_current_slot_worksheet_ids(slot: WorksheetPendingEdits): WorksheetPendingEdits {
    let cells: Record<string, string | CsvDirtyEntry> | undefined;
    for (const [key, entry] of Object.entries(slot.cells)) {
        if (typeof entry === 'string') continue;
        const current = with_current_formula_worksheet_ids(entry);
        if (current === entry) continue;
        cells ??= { ...slot.cells };
        cells[key] = current;
    }
    const worksheet_id = current_worksheet_id(slot.worksheetId, slot.sheetName);
    const rows = slot.appendedRows?.map(with_current_row_formula_worksheet_ids);
    const columns = slot.pendingColumns?.map(with_current_row_formula_worksheet_ids);
    const changed = (before: readonly unknown[] | undefined, after: readonly unknown[] | undefined) =>
        before !== undefined && after!.some((item, index) => item !== before[index]);
    if (cells === undefined && worksheet_id === slot.worksheetId
        && !changed(slot.appendedRows, rows) && !changed(slot.pendingColumns, columns)) return slot;
    const { worksheetId: _stored, ...rest } = slot;
    return {
        ...rest,
        ...(worksheet_id === undefined ? {} : { worksheetId: worksheet_id }),
        cells: cells ?? slot.cells,
        ...(rows === undefined ? {} : { appendedRows: rows }),
        ...(columns === undefined ? {} : { pendingColumns: columns }),
    };
}

// Leave enough safe-integer space for later ordered gestures. Orders compare
// across worksheets, so exhausted values must be rebased over the complete
// workbook leaf rather than independently inside each sheet's edit store.
const VALUE_EDIT_ORDER_REBASE_THRESHOLD = Number.MAX_SAFE_INTEGER - 1_000_000_000;

function rebase_pending_edit_orders(
    slots: (WorksheetPendingEdits | undefined)[],
): (WorksheetPendingEdits | undefined)[] {
    const orders = new Set<number>();
    let latest = 0;
    const add = (order: number | undefined): void => {
        if (order === undefined) return;
        orders.add(order);
        latest = Math.max(latest, order);
    };
    const add_cell = (cell: {
        readonly valueEditOrder?: number;
        readonly movedFrom?: { readonly order: number; readonly previous?: readonly { readonly order: number }[] };
    }): void => {
        add(cell.valueEditOrder);
        add(cell.movedFrom?.order);
        for (const previous of cell.movedFrom?.previous ?? []) add(previous.order);
    };
    for (const slot of slots) {
        if (!slot) continue;
        for (const entry of Object.values(slot.cells)) {
            if (typeof entry === 'string') continue;
            add_cell(entry);
        }
        for (const row of pending_rows(slot)) {
            add(row.createdOrder);
            for (const cell of Object.values(row.cells)) add_cell(cell);
        }
        // Creation orders are compared across live and discarded Pending Rows
        // (and across Pending Columns), so every one of them is rebased by the
        // same monotonic map or none is.
        for (const row of slot.rowLayout?.discardedPendingRows ?? []) add(row.createdOrder);
        for (const column of slot.pendingColumns ?? []) {
            add(column.createdOrder);
            for (const cell of Object.values(column.cells)) add_cell(cell);
        }
        for (const column of slot.columnLayout?.discardedPendingColumns ?? []) add(column.createdOrder);
    }
    if (latest < VALUE_EDIT_ORDER_REBASE_THRESHOLD) return slots;

    const replacements = new Map<number, number>([[0, 0]]);
    [...orders]
        .filter((order) => order > 0)
        .sort((left, right) => left - right)
        .forEach((order, index) => replacements.set(order, index + 1));
    const rebase_moved_from = <M extends { readonly order: number; readonly previous?: readonly { readonly order: number }[] }>(
        moved_from: M | undefined,
    ): M | undefined => moved_from === undefined ? undefined : {
        ...moved_from,
        order: replacements.get(moved_from.order)!,
        ...(moved_from.previous === undefined ? {} : {
            previous: moved_from.previous.map((move) => ({
                ...move,
                order: replacements.get(move.order)!,
            })),
        }),
    };
    const rebase_pending_cell = (cell: PendingRowCell): PendingRowCell => {
        const movedFrom = rebase_moved_from(cell.movedFrom);
        return {
            ...cell,
            ...(cell.valueEditOrder === undefined ? {} : {
                valueEditOrder: replacements.get(cell.valueEditOrder)!,
            }),
            ...(movedFrom === undefined ? {} : { movedFrom }),
        };
    };
    const rebase_pending_cells = (
        cells: Readonly<Record<string, PendingRowCell>>,
    ): Record<string, PendingRowCell> => Object.fromEntries(
        Object.entries(cells).map(([key, cell]) => [key, rebase_pending_cell(cell)]),
    );
    return slots.map((slot) => {
        if (!slot) return undefined;
        const cells = Object.fromEntries(Object.entries(slot.cells).map(([key, entry]) => {
            if (typeof entry === 'string') return [key, entry];
            const moved_from = rebase_moved_from(entry.movedFrom);
            return [key, {
                ...entry,
                ...(moved_from === undefined ? {} : { movedFrom: moved_from }),
                ...(entry.valueEditOrder === undefined ? {} : {
                    valueEditOrder: replacements.get(entry.valueEditOrder)!,
                }),
            }];
        }));
        const appendedRows = slot.appendedRows === undefined
            ? undefined
            : pending_rows(slot).map((row) => ({
                ...row,
                createdOrder: replacements.get(row.createdOrder)!,
                cells: rebase_pending_cells(row.cells),
            }));
        const rowLayout = slot.rowLayout === undefined ? undefined : {
            ...slot.rowLayout,
            discardedPendingRows: slot.rowLayout.discardedPendingRows.map((row) => ({
                ...row,
                createdOrder: replacements.get(row.createdOrder)!,
            })),
        };
        const pendingColumns = slot.pendingColumns?.map((column) => ({
            ...column,
            createdOrder: replacements.get(column.createdOrder)!,
            cells: rebase_pending_cells(column.cells),
        }));
        const columnLayout = slot.columnLayout === undefined ? undefined : {
            ...slot.columnLayout,
            discardedPendingColumns: slot.columnLayout.discardedPendingColumns.map((column) => ({
                ...column,
                createdOrder: replacements.get(column.createdOrder)!,
            })),
        };
        return {
            ...slot,
            cells,
            ...(appendedRows === undefined ? {} : { appendedRows }),
            ...(rowLayout === undefined ? {} : { rowLayout }),
            ...(pendingColumns === undefined ? {} : { pendingColumns }),
            ...(columnLayout === undefined ? {} : { columnLayout }),
        };
    });
}

/**
 * Decode `pendingEdits` in any of its persisted shapes.
 *
 * These are accepted, and all but the in-memory array are objects on disk:
 *
 *  - `{version: 2, sheets: [...], rekeyIntent?}` — what this version writes
 *    whenever any slot carries a layout field or an inserted row, or a rekey
 *    intent is stored. See {@link stringify_stored_per_file_state}.
 *  - `{version: 1, sheets: [...]}` — what this version writes otherwise, and
 *    what every earlier versioned release wrote.
 *  - `{sheets: [...]}` — the first worksheet-scoped envelope.
 *  - a bare array — never persisted, but this is also the in-memory shape, and the
 *    same decoder runs over states that never went to disk.
 *  - a flat cell map — the pre-worksheet shape, one CSV's edits, which becomes slot
 *    0 with no `sheetName`. See the `pendingEdits` doc comment for why that is the
 *    correct reading rather than a lossy guess.
 *
 * The wrapper is told from the flat map by its `sheets` key, which cannot collide:
 * flat-map keys are all `"<row>:<col>"` and `validate_edit_cells` rejects anything
 * else. Version 1 and version 2 decode through the same slot decoder, so a
 * version-1 envelope that happens to carry version-2 fields is still read whole
 * rather than truncated. `slots` is `undefined` when nothing survives, so the
 * caller can drop the leaf.
 */
function decode_pending_edits(
    value: unknown,
): {
    readonly slots: (WorksheetPendingEdits | undefined)[] | undefined;
    readonly rekeyIntent?: StructuralRekeyIntent;
} {
    if (is_plain_record(value) && Object.hasOwn(value, 'sheets')) {
        const versioned = Object.hasOwn(value, 'version');
        const keys = Object.keys(value);
        const valid_envelope = Array.isArray(value.sheets) && (
            !versioned
                ? keys.length === 1
                : value.version === 1
                    ? keys.length === 2
                    : value.version === 2
                        && keys.every((key) => key === 'version' || key === 'sheets' || key === 'rekeyIntent')
        );
        if (!valid_envelope) invalid_leaf('pendingEdits');
        const rekeyIntent = value.rekeyIntent === undefined
            ? undefined
            : own_structural_rekey_intent(value.rekeyIntent);
        return {
            slots: decode_pending_edit_slots(value.sheets, versioned),
            ...(rekeyIntent === undefined ? {} : { rekeyIntent }),
        };
    }
    return { slots: decode_pending_edit_slots(value) };
}

function decode_pending_edit_slots(
    value: unknown,
    enforce_complete_bound = false,
): (WorksheetPendingEdits | undefined)[] | undefined {
    if (is_plain_record(value)) {
        if (Object.hasOwn(value, 'sheets')) invalid_leaf('pendingEdits');
        const cells = validate_edit_cells(value);
        // The pre-worksheet flat map was necessarily one CSV's edits.
        if (pending_cells_carry_formula_anchors(cells)) invalid_leaf('pendingEdits');
        return Object.keys(cells).length === 0
            ? undefined
            : rebase_pending_edit_orders([{ cells }]);
    }
    if (!Array.isArray(value)) invalid_leaf('pendingEdits');

    const slots: (WorksheetPendingEdits | undefined)[] = value.map((slot) => {
        if (slot === undefined || slot === null) return undefined;
        if (!is_plain_record(slot)) invalid_leaf('pendingEdits');
        if (slot.sheetName !== undefined && typeof slot.sheetName !== 'string') {
            invalid_leaf('pendingEdits');
        }
        if (slot.worksheetId !== undefined && typeof slot.worksheetId !== 'string') {
            invalid_leaf('pendingEdits');
        }
        const cells = validate_edit_cells(slot.cells);
        // A slot without a sheet name was migrated from the CSV flat map.
        const structural = own_pending_structural_changes(slot, { delimited: slot.sheetName === undefined });
        if (Object.keys(cells).length === 0 && !has_pending_structural_changes(structural)) {
            return undefined;
        }
        const decoded = {
            ...(slot.sheetName !== undefined ? { sheetName: slot.sheetName } : {}),
            ...(slot.worksheetId !== undefined ? { worksheetId: slot.worksheetId } : {}),
            cells,
            ...(structural.formatTemplates.length > 0
                ? { formatTemplates: structural.formatTemplates }
                : {}),
            ...(structural.appendedRows.length > 0
                ? { appendedRows: structural.appendedRows }
                : {}),
            ...(structural.tailRemovals.length > 0
                ? { tailRemovals: structural.tailRemovals }
                : {}),
            ...(structural.appendBasis === undefined
                ? {}
                : { appendBasis: structural.appendBasis }),
            ...(structural.conflicts.length > 0
                ? { conflicts: structural.conflicts }
                : {}),
            ...(structural.rowLayout === undefined
                ? {}
                : { rowLayout: structural.rowLayout }),
            ...(structural.columnLayout === undefined
                ? {}
                : { columnLayout: structural.columnLayout }),
            ...(structural.pendingColumns === undefined
                ? {}
                : { pendingColumns: structural.pendingColumns }),
            ...(structural.structuralBasis === undefined
                ? {}
                : { structuralBasis: structural.structuralBasis }),
        };
        if (
            enforce_complete_bound
            || slot.formatTemplates !== undefined
            || slot.appendedRows !== undefined
            || slot.tailRemovals !== undefined
            || slot.appendBasis !== undefined
            || slot.conflicts !== undefined
            || slot.rowLayout !== undefined
            || slot.columnLayout !== undefined
            || slot.pendingColumns !== undefined
            || slot.structuralBasis !== undefined
        ) assert_pending_changes_encoded_bound(decoded);
        // Bringing identities stored before they carried the sheet name up to
        // date lengthens them. A draft whose migration would cross the bound
        // is kept as stored instead, with its bare sheetId, so it parks: kept
        // durably, shown on no sheet, and blocking Save until it is discarded.
        // Migrating part of it would leave its formulas naming bare sheetIds on
        // a seated draft.
        const migrated = with_current_slot_worksheet_ids(decoded);
        if (migrated === decoded || within_pending_changes_bound(decoded) === undefined) return migrated;
        return within_pending_changes_bound(migrated) ?? decoded;
    });

    // Trailing empties carry no information; trimming keeps the persisted array
    // from growing once and never shrinking as sheets are saved.
    while (slots.length > 0 && slots[slots.length - 1] === undefined) slots.pop();
    return slots.length === 0 ? undefined : rebase_pending_edit_orders(slots);
}

/**
 * Whether persisting `pendingEdits` needs the version-2 envelope: some slot
 * carries a row or column layout, a Pending Column, a Structural Basis, or a
 * Pending Row of origin `insert`, or some cell entry, Pending Row cell, or
 * Pending Column cell carries Formula Anchors. The cell-entry decoder of an
 * older build drops unknown fields, so anchors are a trigger of their own.
 */
export function pending_edits_require_version_2(
    pending: PerFileState['pendingEdits'],
): boolean {
    return !!pending?.some((slot) => slot !== undefined && (
        pending_changes_carry_layout(slot)
        || pending_cells_carry_formula_anchors(slot.cells)
        || pending_structure_carries_formula_anchors({
            appendedRows: pending_rows(slot),
            pendingColumns: slot.pendingColumns,
        })
    ));
}

/** The `pendingEdits` envelope version `stringify_stored_per_file_state` writes for `state`. */
export function stored_pending_edits_version(state: StoredPerFileState): 1 | 2 {
    const current = state as PerFileState;
    return current.structuralRekeyIntent !== undefined
        || pending_edits_require_version_2(current.pendingEdits)
        ? 2
        : 1;
}

/**
 * Serialize a state for persistence, wrapping the `pendingEdits` list.
 *
 * The leaf is a positional array in memory but goes to disk as
 * `{"version": 1, "sheets": [...]}`, because the SQLite `entries` table CHECKs
 * `json_type(state_json, '$.pendingEdits') = 'object'` and that DDL shipped in
 * v0.8.0. `user_version` did not change for this feature,
 * `migrate_sqlite_file_state_schema` returns early when the version already
 * matches, and validation compares the stored schema text exactly — so widening
 * the CHECK to accept an array would have left every existing user database
 * failing to open, with no migration able to reach it. One wrapper key is the
 * whole cost of not breaking them.
 *
 * The envelope is `{version: 2, sheets, rekeyIntent?}` exactly when
 * `stored_pending_edits_version` says so: when a slot carries layout state, or
 * a structural save's rekey intent is stored. A release that predates layouts
 * rebuilds each slot from the fields it knows, so it would silently drop a
 * layout and keep the rows it understands at the wrong coordinates; it rejects
 * any version but 1 instead, so its repository reports the entry malformed and
 * leaves it alone. The rekey intent rides inside the envelope, not as a
 * top-level leaf, for the same reason: an older build preserves unknown
 * top-level leaves verbatim, but would still drop a top-level intent's
 * meaning. Version 1 stays the default so ordinary editing remains readable by
 * the previous release.
 *
 * Use this rather than `JSON.stringify` anywhere the result is durable. In-memory
 * comparisons may use either, as long as both sides use the same one.
 */
export function stringify_stored_per_file_state(state: StoredPerFileState): string {
    const {
        pendingEdits: pending,
        structuralRekeyIntent: rekey_intent,
        ...rest
    } = state as PerFileState;
    // An empty leaf is dropped, not wrapped. The durable row's `has_pending_edits`
    // column comes from `has_any_pending_edits`, which is false for `[]`,
    // `[undefined]`, and a slot whose `cells` is empty — while the leaf itself was
    // still written, and the CHECK constraint pairing the two rejected the row.
    // `decode_stored_per_file_state` already normalizes those away, so this only
    // matters for a state that reaches durability without passing through it; it is
    // the serializer's own invariant either way, and cheaper to hold here than to
    // rely on every caller. A stored rekey intent keeps the envelope (and the
    // `has_pending_edits` flag, see `state_has_pending_edits`) even with no slot.
    const has_slots = pending !== undefined && has_any_pending_edits(pending);
    if (!has_slots && rekey_intent === undefined) return JSON.stringify(rest);
    const sheets = has_slots ? pending : [];
    for (const slot of sheets) {
        if (slot !== undefined) assert_pending_changes_encoded_bound(slot);
    }
    const version = stored_pending_edits_version({ pendingEdits: sheets, structuralRekeyIntent: rekey_intent });
    return JSON.stringify({
        ...rest,
        pendingEdits: version === 1
            ? { version: 1, sheets }
            : {
                version: 2,
                sheets,
                ...(rekey_intent === undefined ? {} : { rekeyIntent: rekey_intent }),
            },
    });
}

/** Validate known leaves while preserving unknown top-level leaves verbatim. */
export function decode_stored_per_file_state(value: unknown): StoredPerFileState {
    if (!is_plain_record(value)) throw new TypeError('Persisted file state must be an object.');
    const state = structuredClone(value);
    if (state.columnWidths !== undefined) {
        validate_number_record_collection(state.columnWidths, 'columnWidths');
        if (Array.isArray(state.columnWidths)) {
            state.columnWidths = state.columnWidths.map((entry) => entry ?? undefined);
        }
    }
    if (state.rowHeights !== undefined) {
        validate_number_record_collection(state.rowHeights, 'rowHeights');
        if (Array.isArray(state.rowHeights)) {
            state.rowHeights = state.rowHeights.map((entry) => entry ?? undefined);
        }
    }
    if (state.scrollPosition !== undefined) {
        validate_scroll_positions(state.scrollPosition);
        if (Array.isArray(state.scrollPosition)) {
            state.scrollPosition = state.scrollPosition.map((entry) => entry ?? undefined);
        }
    }
    if (state.transforms !== undefined) validate_transforms(state.transforms);
    if (state.columnVisibility !== undefined) validate_column_visibility(state.columnVisibility);
    if (state.cellHighlights !== undefined) validate_cell_highlights(state.cellHighlights);
    if (state.showFormatting !== undefined) {
        validate_show_formatting(state.showFormatting);
        // Like the three per-sheet layout arrays above, JSON turns every sparse
        // hole into `null`. Canonicalize it so decoded state matches its declared
        // runtime type instead of making each reader understand a third spelling
        // of the default. `false` is a recorded choice and survives.
        state.showFormatting = (state.showFormatting as readonly (boolean | null)[])
            .map((entry) => entry ?? undefined);
    }

    if (state.activeSheetIndex !== undefined && !is_non_negative_integer(state.activeSheetIndex)) {
        invalid_leaf('activeSheetIndex');
    }
    if (state.activeSheet !== undefined && typeof state.activeSheet !== 'string') invalid_leaf('activeSheet');
    if (state.tabOrientation !== undefined && state.tabOrientation !== null
        && state.tabOrientation !== 'horizontal' && state.tabOrientation !== 'vertical') {
        invalid_leaf('tabOrientation');
    }
    for (const marker of ['excelFirstRowHeaderVersion', 'rowHeightsVersion'] as const) {
        if (state[marker] !== undefined && state[marker] !== 1) invalid_leaf(marker);
    }
    if (state.excelFirstRowHeaders !== undefined) {
        if (!is_plain_record(state.excelFirstRowHeaders)
            || Object.values(state.excelFirstRowHeaders).some((entry) => entry !== 'on' && entry !== 'off')) {
            invalid_leaf('excelFirstRowHeaders');
        }
    }
    if (state.excelFirstRowHeaderActive !== undefined) {
        if (!is_plain_record(state.excelFirstRowHeaderActive)
            || Object.values(state.excelFirstRowHeaderActive).some((entry) => typeof entry !== 'boolean')) {
            invalid_leaf('excelFirstRowHeaderActive');
        }
    }
    // In memory the intent is a top-level field; on disk it is only ever inside
    // the version-2 envelope. Both spellings decode, but not both at once.
    const top_level_intent = state.structuralRekeyIntent === undefined
        ? undefined
        : own_structural_rekey_intent(state.structuralRekeyIntent);
    delete state.structuralRekeyIntent;
    let enveloped_intent: StructuralRekeyIntent | undefined;
    if (state.pendingEdits !== undefined) {
        const decoded = decode_pending_edits(state.pendingEdits);
        enveloped_intent = decoded.rekeyIntent;
        state.pendingEdits = decoded.slots;
        if (state.pendingEdits === undefined) delete state.pendingEdits;
    }
    if (top_level_intent !== undefined && enveloped_intent !== undefined) {
        invalid_leaf('structuralRekeyIntent');
    }
    const rekey_intent = top_level_intent ?? enveloped_intent;
    if (rekey_intent !== undefined) state.structuralRekeyIntent = rekey_intent;
    return state as unknown as StoredPerFileState;
}

/**
 * One worksheet's durable pending edits, plus the sheet name they were written
 * against so a workbook reordered externally cannot reattach them to the wrong
 * sheet. See the `pendingEdits` doc comment for why the name is load-bearing.
 *
 * `sheetName` is absent only for edits migrated from the pre-worksheet flat map,
 * where the file was necessarily single-sheet CSV.
 */
export interface WorksheetPendingEdits {
    readonly sheetName?: string;
    /** Stable worksheet identity. Absent only on legacy slots and formats without one. */
    readonly worksheetId?: string;
    readonly cells: SheetPendingEditCells;
    /** Interned presentation snapshots referenced by `appendedRows`. */
    readonly formatTemplates?: readonly PendingRowFormatTemplate[];
    /** Ordered structural additions whose identities do not exist in the source yet. */
    readonly appendedRows?: readonly PendingAppendedRow[];
    /** Ordered Undo-only removals of saved append suffixes. */
    readonly tailRemovals?: readonly PendingTailRemoval[];
    /** Source schema/style facts captured when structural work was admitted. */
    readonly appendBasis?: PendingStructuralChanges['appendBasis'];
    /** Durable save refusals for pending rows. */
    readonly conflicts?: PendingStructuralChanges['conflicts'];
    /** Prospective body-row order; absent means the source layout. */
    readonly rowLayout?: PendingStructuralChanges['rowLayout'];
    /** Prospective column order; absent means the source layout. */
    readonly columnLayout?: PendingStructuralChanges['columnLayout'];
    readonly pendingColumns?: readonly PendingColumn[];
    readonly structuralBasis?: StructuralBasis;
}

/** New wire/save shape: one complete, version-1 worksheet Pending Changes snapshot. */
export interface WorksheetPendingChanges extends WorksheetTarget, PendingStructuralChanges {
    readonly cells: CsvDirtyMap;
}

/** Format-neutral worksheet identity used to reconcile durable positional state. */
export interface WorksheetIdentity {
    readonly name: string;
    readonly worksheetId?: string;
}

export type WorksheetIdentityInput = string | WorksheetIdentity;

export interface WorksheetTarget {
    readonly sheetIndex: number;
    readonly sheetName?: string;
    readonly worksheetId?: string;
}

export function worksheet_identity(input: WorksheetIdentityInput): WorksheetIdentity {
    return typeof input === 'string' ? { name: input } : input;
}

export function worksheet_target_key(target: WorksheetTarget): string {
    return target.worksheetId !== undefined
        ? `id:${target.worksheetId}`
        : target.sheetName !== undefined
            ? `name:${target.sheetName}`
            : `index:${target.sheetIndex}`;
}

/**
 * Whether two targets are the same value, field for field, and so have the
 * same `worksheet_target_key`. For a walk over a gesture's changes, which come
 * in long runs on one worksheet: the key is built when the run changes.
 */
export function same_worksheet_target(left: WorksheetTarget, right: WorksheetTarget): boolean {
    return left === right || (
        left.sheetIndex === right.sheetIndex
        && left.sheetName === right.sheetName
        && left.worksheetId === right.worksheetId
    );
}

export function worksheet_target_matches(
    target: WorksheetTarget,
    candidate: WorksheetTarget,
): boolean {
    return target.worksheetId !== undefined
        ? target.worksheetId === candidate.worksheetId
        : target.sheetName !== undefined
            ? target.sheetName === candidate.sheetName
            : target.sheetIndex === candidate.sheetIndex;
}

export function worksheet_target_lookup(
    sheets: readonly WorksheetIdentityInput[],
): (target: WorksheetTarget) => number | undefined {
    const index_by_id = new Map<string, number>();
    const index_by_name = new Map<string, number>();
    sheets.forEach((input, index) => {
        const sheet = worksheet_identity(input);
        if (sheet.worksheetId !== undefined && !index_by_id.has(sheet.worksheetId)) {
            index_by_id.set(sheet.worksheetId, index);
        }
        if (!index_by_name.has(sheet.name)) index_by_name.set(sheet.name, index);
    });
    return (target) => target.worksheetId !== undefined
        ? index_by_id.get(target.worksheetId)
        : target.sheetName !== undefined
            ? index_by_name.get(target.sheetName)
            : sheets[target.sheetIndex] === undefined
                ? undefined
                : target.sheetIndex;
}

export function worksheet_target_index(
    sheets: readonly WorksheetIdentityInput[],
    target: WorksheetTarget,
): number | undefined {
    return worksheet_target_lookup(sheets)(target);
}

/**
 * One worksheet's pending cell edits, keyed `"<canonical source row>:<source
 * column>"`. The session is workbook-scoped but every map, save operation and
 * grid works one worksheet at a time, so functions there take this rather
 * than the whole-workbook leaf.
 */
export type SheetPendingEditCells = Record<string, string | CsvDirtyEntry>;

function worksheet_slot_has_pending_changes(slot: WorksheetPendingEdits | undefined): boolean {
    return !!slot && (
        Object.keys(slot.cells).length > 0
        || pending_rows(slot).length > 0
        || (slot.tailRemovals?.length ?? 0) > 0
        || (slot.conflicts?.length ?? 0) > 0
        || slot.rowLayout !== undefined
        || slot.columnLayout !== undefined
        || (slot.pendingColumns?.length ?? 0) > 0
    );
}

function worksheet_slot_matches_identity(
    slot: WorksheetPendingEdits,
    sheet_name?: string,
    worksheet_id?: string,
): boolean {
    return slot.worksheetId !== undefined
        ? worksheet_id !== undefined && slot.worksheetId === worksheet_id
        : sheet_name === undefined
            || slot.sheetName === undefined
            || slot.sheetName === sheet_name;
}

/** One complete worksheet Pending Changes slot, after identity validation. */
export function pending_changes_for_sheet(
    pending: PerFileState['pendingEdits'],
    sheet_index: number,
    sheet_name?: string,
    worksheet_id?: string,
): WorksheetPendingEdits | undefined {
    const slot = pending?.[sheet_index];
    if (!slot || !worksheet_slot_matches_identity(slot, sheet_name, worksheet_id)) {
        return undefined;
    }
    return worksheet_slot_has_pending_changes(slot) ? slot : undefined;
}

/** One sheet's cell map out of the worksheet-scoped leaf, or undefined. */
export function pending_edits_for_sheet(
    pending: PerFileState['pendingEdits'],
    sheet_index: number,
    // The worksheet actually at `sheet_index`, when the caller knows it.
    sheet_name?: string,
    worksheet_id?: string,
): Record<string, string | CsvDirtyEntry> | undefined {
    const slot = pending_changes_for_sheet(pending, sheet_index, sheet_name, worksheet_id);
    if (!slot) return undefined;
    for (const key in slot.cells) {
        if (Object.prototype.hasOwnProperty.call(slot.cells, key)) return slot.cells;
    }
    return undefined;
}

/**
 * The first worksheet holding restored edits, when nothing else names one.
 *
 * A snapshot that carries edits but no live session — a reload, a restored
 * window — still says which sheets they are for, because the slot's index *is*
 * the sheet. The session is workbook-scoped, so several slots can be occupied
 * at once; this picks the first as the default edit pointer, and the caller
 * hydrates the rest per slot. `undefined` means there is nothing to attribute.
 */
export function sheet_index_with_pending_edits(
    pending: PerFileState['pendingEdits'],
    sheets: readonly WorksheetIdentityInput[],
): number | undefined {
    if (!pending) return undefined;
    for (let i = 0; i < pending.length; i++) {
        const sheet = sheets[i];
        const identity = sheet === undefined ? undefined : worksheet_identity(sheet);
        if (identity && pending_changes_for_sheet(
            pending,
            i,
            identity.name,
            identity.worksheetId,
        )) return i;
    }
    return undefined;
}

/**
 * Replace one sheet's slot, preserving the others.
 *
 * Passing `undefined` cells clears that sheet — which is what a save or discard
 * does, and why it must not disturb the neighbouring sheets' unsaved work.
 * Returns `undefined` when no slot has any edits left, so callers can drop the
 * leaf entirely rather than persist an array of holes.
 *
 * A slot already sitting at `sheet_index` under some *other* worksheet's name is
 * a displaced duplicate, not this sheet's old draft: reconciliation seats only
 * one of two same-named slots at their sheet's own index and leaves the other
 * wherever a free position happens to be. Overwriting it deleted unsaved work
 * that no message ever asked to discard — and it is recoverable, since the loser
 * moves back to its own index as soon as the winner clears — so the incumbent is
 * moved to a free slot rather than dropped.
 */
export function with_pending_changes_for_sheet(
    pending: PerFileState['pendingEdits'],
    sheet_index: number,
    changes: Omit<WorksheetPendingEdits, 'sheetName' | 'worksheetId'> | undefined,
    sheet_name?: string,
    worksheet_id?: string,
): PerFileState['pendingEdits'] {
    const next = pending ? [...pending] : [];
    while (next.length <= sheet_index) next.push(undefined);
    const incumbent = next[sheet_index];
    const foreign = incumbent !== undefined && (
        incumbent.worksheetId !== undefined
            ? worksheet_id === undefined || incumbent.worksheetId !== worksheet_id
            : sheet_name !== undefined
                && incumbent.sheetName !== undefined
                && incumbent.sheetName !== sheet_name
    );
    // Nothing of this worksheet's is here to clear. A slot tagged for another
    // worksheet at this index is a displaced draft, and an empty replacement is
    // this worksheet saying it has no draft — so emptying the slot would delete
    // someone else's unsaved work in the name of removing our own, which was never
    // there. The write path below relocates such an incumbent; a clear must simply
    // leave it alone, or discarding a session that never published a durable map
    // silently dropped the other worksheet's draft.
    if (foreign && !worksheet_slot_has_pending_changes(changes)) return pending;
    const displaced = foreign ? incumbent : undefined;
    if (worksheet_slot_has_pending_changes(changes)) {
        const next_slot = {
            ...(sheet_name !== undefined ? { sheetName: sheet_name } : {}),
            ...(worksheet_id !== undefined ? { worksheetId: worksheet_id } : {}),
            ...changes!,
        };
        assert_pending_changes_encoded_bound(next_slot);
        next[sheet_index] = next_slot;
    } else {
        next[sheet_index] = undefined;
    }
    if (displaced && next[sheet_index] !== undefined) {
        let free = next.findIndex((slot, index) => index !== sheet_index && slot === undefined);
        if (free === -1) free = next.push(undefined) - 1;
        next[free] = displaced;
    }
    while (next.length > 0 && next[next.length - 1] === undefined) next.pop();
    return next.length === 0 ? undefined : next;
}

/**
 * Replace only one worksheet's cell changes while retaining its structural
 * changes, layout fields included. Legacy cell-edit publishers use this during
 * the protocol migration; the host validates the complete result against the
 * layout before writing it (peer compatibility rule 2).
 */
export function with_pending_edits_for_sheet(
    pending: PerFileState['pendingEdits'],
    sheet_index: number,
    cells: Record<string, string | CsvDirtyEntry> | undefined,
    sheet_name?: string,
    worksheet_id?: string,
): PerFileState['pendingEdits'] {
    const incumbent = pending_changes_for_sheet(
        pending,
        sheet_index,
        sheet_name,
        worksheet_id,
    );
    const changes = {
        cells: cells ?? {},
        ...(incumbent?.formatTemplates !== undefined
            ? { formatTemplates: incumbent.formatTemplates }
            : {}),
        ...(incumbent?.appendedRows !== undefined
            ? { appendedRows: incumbent.appendedRows }
            : {}),
        ...(incumbent?.tailRemovals !== undefined
            ? { tailRemovals: incumbent.tailRemovals }
            : {}),
        ...(incumbent?.appendBasis !== undefined
            ? { appendBasis: incumbent.appendBasis }
            : {}),
        ...(incumbent?.conflicts !== undefined
            ? { conflicts: incumbent.conflicts }
            : {}),
        ...(incumbent?.rowLayout !== undefined
            ? { rowLayout: incumbent.rowLayout }
            : {}),
        ...(incumbent?.columnLayout !== undefined
            ? { columnLayout: incumbent.columnLayout }
            : {}),
        ...(incumbent?.pendingColumns !== undefined
            ? { pendingColumns: incumbent.pendingColumns }
            : {}),
        ...(incumbent?.structuralBasis !== undefined
            ? { structuralBasis: incumbent.structuralBasis }
            : {}),
    };
    return with_pending_changes_for_sheet(
        pending,
        sheet_index,
        changes,
        sheet_name,
        worksheet_id,
    );
}

/** True when any sheet holds pending edits. */
export function has_any_pending_edits(pending: PerFileState['pendingEdits']): boolean {
    return !!pending?.some(worksheet_slot_has_pending_changes);
}

/**
 * Reattach slots to the workbook as loaded, using stable worksheet identity
 * whenever the slot has one. OOXML `sheetId` survives rename and reorder but
 * changes when a worksheet is deleted and recreated, so an ID-bearing slot must
 * never fall back to a matching name. Legacy ID-less slots still reconcile by
 * name, preserving drafts written before stable identity was available; fully
 * untagged single-sheet CSV migrations stay positional.
 *
 * Worksheet IDs are scoped to an XLSX workbook, while durable file state is
 * scoped to the document URI. Replacing the bytes at the same URI therefore
 * continues the same logical document: a matching worksheet ID is intentionally
 * treated as the same sheet even if the replacement came from another workbook.
 * There is no separate workbook-lineage identity in this extension's contract.
 *
 * A slot whose identity no longer resolves is parked rather than deleted. The
 * workbook may be temporarily replaced or the worksheet may return, and the
 * durable draft is the user's only copy. Parking keeps that work recoverable
 * without exposing it to a same-name replacement.
 */
export function reconcile_pending_edit_sheets(
    pending: PerFileState['pendingEdits'],
    sheets: readonly WorksheetIdentityInput[],
): PerFileState['pendingEdits'] {
    if (!pending) return undefined;
    // No identities is "we don't know", not "the workbook has no sheets". A save
    // or cleanup can outlive its panel, and a disposed panel has no source to
    // identify them; treating that as a total mismatch would drop every tagged slot.
    if (sheets.length === 0) return pending;

    const index_of_id = new Map<string, number>();
    const index_of_name = new Map<string, number>();
    sheets.forEach((input, index) => {
        const sheet = worksheet_identity(input);
        if (sheet.worksheetId !== undefined && !index_of_id.has(sheet.worksheetId)) {
            index_of_id.set(sheet.worksheetId, index);
        }
        if (!index_of_name.has(sheet.name)) index_of_name.set(sheet.name, index);
    });
    const target_index_for_slot = (
        slot: WorksheetPendingEdits,
    ): number | undefined => slot.worksheetId !== undefined
        ? index_of_id.get(slot.worksheetId)
        : slot.sheetName !== undefined
            ? index_of_name.get(slot.sheetName)
            : undefined;
    const slot_has_identity = (slot: WorksheetPendingEdits): boolean =>
        slot.worksheetId !== undefined || slot.sheetName !== undefined;

    let changed = false;
    const next: (WorksheetPendingEdits | undefined)[] = [];
    // Names are unique *within a workbook*, but two slots can still carry the same
    // tag: a sheet renamed externally onto a name another slot already recorded
    // leaves both tagged alike until the next write. Only one can have the named
    // position, and the other's draft must not simply be overwritten — that is the
    // silent deletion this whole function exists to prevent.
    //
    // The slot *already sitting* at the named position keeps it, and only if none
    // is does the first in order claim it. Picking the first unconditionally made
    // the two swap places on every reconciliation and never settle: the winner was
    // pulled to the named index and the loser fell into the one it vacated, so the
    // next pass did the same in reverse. Preferring the incumbent is a fixed point.
    const claimant = new Map<number, number>();
    pending.forEach((slot, index) => {
        if (!slot || !slot_has_identity(slot)) return;
        const moved_to = target_index_for_slot(slot);
        if (moved_to === undefined) return;
        const held = claimant.get(moved_to);
        const incumbent = held === undefined ? undefined : pending[held];
        const stronger_identity = slot.worksheetId !== undefined
            && incumbent?.worksheetId === undefined;
        const same_strength_incumbent = (slot.worksheetId !== undefined)
            === (incumbent?.worksheetId !== undefined)
            && held !== moved_to
            && index === moved_to;
        if (held === undefined || stronger_identity || same_strength_incumbent) {
            claimant.set(moved_to, index);
        }
    });
    // Two passes, and the order between them is the whole point. A slot whose name
    // resolves has a *right* to that index; a parked one is only sitting somewhere.
    // Placing them together let position beat entitlement: park `Ghost` at 0, move
    // `Inventory` from 1 to 0 externally, and `Ghost` — earlier in the array — took
    // index 0 first, so `Inventory` found it occupied and fell to the loser branch.
    // The session followed `Inventory` to index 0 and found a parked foreign draft
    // there, its own real one displaced and invisible.
    const displaced: Array<{ slot: WorksheetPendingEdits; index: number }> = [];
    pending.forEach((slot, index) => {
        if (!slot || !slot_has_identity(slot)) return;
        const moved_to = target_index_for_slot(slot);
        if (moved_to === undefined) return;
        while (next.length <= moved_to) next.push(undefined);
        if (claimant.get(moved_to) !== index || next[moved_to] !== undefined) {
            // A duplicate-tag loser has no entitlement either, so it waits with the
            // parked ones rather than taking a free index now. Placing it here let
            // it settle on an index a *winner* processed later had a right to: two
            // `Inventory` slots at 0 and 1 with sheets ['Inventory', 'Costs'] put
            // the loser on 1, and the `Costs` draft — entitled to 1 — was displaced
            // and invisible to the worksheet it belonged to.
            displaced.push({ slot, index });
            return;
        }
        if (moved_to !== index) changed = true;
        next[moved_to] = slot;
    });
    // Everything with no claim on an index goes last, into whatever the entitled
    // slots left free: the duplicate-tag losers above, then the untagged slots,
    // then the parked ones.
    //
    // An untagged slot is a legacy draft written before slots carried names, so it
    // holds its index by assumption only. Seating those *first* let assumption beat
    // entitlement: an untagged slot at 0 with `Data` moved externally from 1 to 0
    // took index 0, and the `Data` draft — positively identified by the workbook —
    // was pushed aside, so the worksheet the user opened showed a foreign draft and
    // its own was invisible.
    pending.forEach((slot, index) => {
        if (!slot || slot_has_identity(slot)) return;
        displaced.push({ slot, index });
    });
    pending.forEach((slot, index) => {
        if (!slot || !slot_has_identity(slot)) return;
        if (target_index_for_slot(slot) !== undefined) return;
        // The name is not in this workbook — and nothing here can tell why. A
        // worksheet deleted and a worksheet *renamed* look identical from this
        // side: both are a tag that no longer resolves. Dropping the slot was
        // therefore not "forgetting a deleted sheet's draft", it was deleting
        // unsaved work every time someone renamed a sheet in Excel while the file
        // was open — and durably, so renaming it back recovered nothing.
        //
        // So the slot is parked instead: at its own index when that is still free,
        // else the first free one. Its draft stays attached to a worksheet that may
        // not be its own, exactly like the duplicate-tag loser above: visible and
        // dismissable, which is the recoverable direction to be wrong in. A
        // genuinely deleted sheet leaves a draft the user can discard; a renamed one
        // leaves the work intact.
        displaced.push({ slot, index });
    });
    // Each keeps its own index when that is still free, so a reconciliation that
    // changes nothing else moves nothing. Otherwise it takes the first free one.
    // Either way its draft stays attached to a worksheet that may not be its own —
    // visible and dismissable, which is the recoverable direction to be wrong in.
    const free_indices = new Set<number>();
    for (let index = 0; index < next.length; index += 1) {
        if (next[index] === undefined) free_indices.add(index);
    }
    let first_free = 0;
    const take_first_free = () => {
        while (first_free < next.length && !free_indices.has(first_free)) {
            first_free += 1;
        }
        if (first_free >= next.length) return next.length;
        const index = first_free;
        free_indices.delete(index);
        return index;
    };
    for (const { slot, index } of displaced) {
        while (next.length <= index) {
            free_indices.add(next.length);
            next.push(undefined);
        }
        const landing = free_indices.delete(index) ? index : take_first_free();
        next[landing] = slot;
        if (landing !== index) changed = true;
    }
    if (!changed) return pending;
    while (next.length > 0 && next[next.length - 1] === undefined) next.pop();
    return next.length === 0 ? undefined : next;
}

/** Exact pending-edit entry durably owned by the CSV edit session.
 *
 *  `value`/`base` are always the plain-text projection, which is what every
 *  string-typed consumer (the CSV serializer, wire dedupe, legacy durable
 *  entries) continues to see. The optional run fields are present only when
 *  the corresponding side carries styles (Excel markdown editing): a plain
 *  edit keeps its exact legacy shape, and semantic comparison composes
 *  `{text, rich?}` through cell-edit-model.ts. */
export interface CsvDirtyEntry {
    readonly value: string;
    readonly base: string;
    /** Styled runs of `value`, when the committed edit carries styles. */
    readonly valueRuns?: RichText;
    /** Styled runs of `base`, when the cell's effective content did. */
    readonly baseRuns?: RichText;
    /** A known formula base. Older drafts omitted runs for both formulas
     * and plain literal = strings. New literals always carry runs. */
    readonly baseFormula?: true;
    /**
     * How the workbook stored `base`, when history knows it from a save
     * receipt (see {@link StoredCellKind}). The number 42 and the text "42"
     * read alike, so without it a Save validates a base whose kind another
     * program changed as unchanged. Absent means unknown: text alone decides.
     */
    readonly baseKind?: StoredCellKind;
    /**
     * How the file stores this cell can no longer be trusted: a kind was
     * known for it, then rows may have moved under it (another panel's Save,
     * a reshaping refresh, a layout change) or the memory of it overflowed.
     * `baseKind` and history's kinds may name another cell's content. Save
     * treats the cell as a conflict while the file's kind can be read,
     * reporting the file side with its kind; adopting that side, read by the
     * host with its kind (`EditSessionStore.observe_file_bases`), clears it.
     */
    readonly fileKindUnknown?: true;
    /**
     * How `.xlsx` Save stores `value`, when the edit itself says: `t`, text,
     * for the app's own copy or cut of a cell that held a string, so `1e3`,
     * ` 123 ` or `2024-03-15` stays the text it was rather than being read as
     * typed input. Absent leaves `value` to that reading. Only a write of the
     * value sets it, and any other write of the value drops it.
     */
    readonly valueKind?: 't';
    /**
     * The stored cell `value` puts back, exactly, when Undo or Redo brought it
     * back over a cell a Save wrote (see `stored-cell.ts`): Save writes this
     * stored cell (its type, exact `<v>`, style, string runs) in place of the
     * text, while `value` is still the text it was recorded with and the file
     * still stores `over` there. Any other stored cell is a conflict. `.xlsx`
     * only; dropped by any change to the value.
     */
    readonly storedValue?: StoredCellRestore;
    /**
     * Pending whole-cell hyperlink, when the user changed it: a link to write,
     * or `null` to clear. ABSENT means "no link change" — the value dimension
     * alone is dirty and the save leaves the cell's link untouched. A
     * link-only entry carries `value === base` (the unedited text), which
     * `collect_save_payload` must NOT emit as a text edit: rewriting an
     * unedited cell's `<c>` would break the unedited-cells-keep-original-XML
     * invariant.
     */
    readonly link?: CellHyperlink | null;
    /** The link the change was made against (`null` = cell had none).
     *  Present exactly when `link` is. */
    readonly baseLink?: CellHyperlink | null;
    /**
     * Latest file content observed after this pending edit was created.
     *
     * `base` remains the edit's original history anchor. Once the same cell
     * changes in the file, `observedBase` becomes the comparison used by Diff
     * mode and by the next save's compare-and-set validation. Keeping the two
     * facts separate lets the UI explain `base -> observedBase` without making
     * undo forget what the edit was originally made against.
     *
     * Absent until the file side changes. `link` is present exactly when the
     * pending entry carries a link edit, including `null` for an observed cell
     * with no link.
     */
    readonly observedBase?: CsvObservedFileBase;
    /**
     * The value dimension must be written even though it happens to equal the
     * original `base`. This only needs to be present for the otherwise ambiguous
     * case where the file moved A -> C and the user changed their pending value
     * back to A: A is still a pending write against current C. Older entries and
     * ordinary edits continue to infer value intent from value/base inequality.
     */
    readonly writeValue?: true;
    /**
     * The value dimension belongs to this overlay even though it is equal to
     * its base and the entry also carries a hyperlink change. This resolves an
     * otherwise ambiguous legacy shape for undo/redo without requesting a text
     * write; `writeValue` remains the sole explicit save-write marker.
     */
    readonly retainValue?: true;
    /**
     * Absent run sides are known to mean plain formatting. Older durable
     * entries predate rich-base capture and omit this marker, so their absent
     * runs mean "unknown" instead. Run-bearing entries are inherently known;
     * the marker disambiguates only the sparse plain shape.
     */
    readonly formattingKnown?: true;
    /** Canonical source cell when this value is the destination of a cut move. */
    readonly movedFrom?: {
        readonly row: number;
        readonly col: number;
        readonly order: number;
        readonly rowIdentity?: RowIdentity;
        readonly previous?: readonly CellMoveIntent[];
        /**
         * The saved source-row cell whose stored value this value still is:
         * set by a cut, cleared by any later change to the value. `.xlsx`
         * Save writes that stored value, runs, reading and picture included.
         */
        readonly content?: { readonly row: number; readonly col: number } | null;
        /**
         * How the cut's origin cell presented its value, taken at the cut.
         * Present when the cut moves the origin's formatting, as Excel's does:
         * `.xlsx` Save writes the origin's style on this cell and clears the
         * source's, and the grid shows the value this way until then. Kept
         * when the value is written over: the cell keeps that formatting.
         */
        readonly format?: MovedCellFormat;
    };
    /** Order of the last explicit value edit to this cell. */
    readonly valueEditOrder?: number;
    /** Pending append bands referenced by the formula when this value was authored. */
    readonly formulaReferenceBases?: readonly PendingFormulaReferenceBasis[];
    /**
     * Row and column identities the formula's references name, stored when the
     * value was committed against a live layout change or named a Pending Row
     * or Pending Column (see `formula-anchors.ts`). `.xlsx` only. Any
     * `formulaReferenceBases` beside them describe only the references the
     * anchors leave out.
     */
    readonly formulaAnchors?: FormulaAnchors;
    /**
     * This value is a paste of the app's own copy of a cell, a clone of it as
     * Excel's paste makes one (see {@link ClonedCellOrigin}). `.xlsx` only.
     */
    readonly clonedFrom?: ClonedCellOrigin;
}

/**
 * What a stored XLSX `<c>` is, as one letter (`xlsx-package.ts`'s
 * `stored_cell_kind`): `f` formula, `t` text, `b` boolean, `e` error, `i` ISO
 * date cell, `n` number; and `x` for a cell that stores no value, such as a
 * link's display text on an empty cell (the letter saved-row receipts use).
 */
export type StoredCellKind = 'f' | 't' | 'b' | 'e' | 'i' | 'n' | 'x';

export function is_stored_cell_kind(value: unknown): value is StoredCellKind {
    return value === 'f' || value === 't' || value === 'b'
        || value === 'e' || value === 'i' || value === 'n' || value === 'x';
}

const STORED_CELL_KIND_NAMES: Readonly<Record<StoredCellKind, string>> = {
    f: 'formula', t: 'text', b: 'true/false', e: 'error', i: 'date', n: 'number', x: 'no stored value',
};

/**
 * A conflict notice's line for a cell whose stored type changed in the file
 * (`type changed (number → text)`), or undefined when it did not or either
 * side's type is unknown. A change of type alone leaves the text the same, so
 * without it the notice would show two identical values.
 */
export function stored_kind_change_detail(
    entry: Pick<CsvDirtyEntry, 'baseKind'>,
    observed: Pick<CsvObservedFileBase, 'kind'> | undefined,
): string | undefined {
    const before = entry.baseKind;
    const after = observed?.kind;
    if (before === undefined || after === undefined || before === after) return undefined;
    return `Type changed in the file (${STORED_CELL_KIND_NAMES[before]} → ${STORED_CELL_KIND_NAMES[after]}).`;
}

export const UNCONFIRMED_STORED_KIND_DETAIL =
    'Table Viewer can\'t confirm this cell\'s stored type after another change to the file. Check it, then Save again.';

/**
 * A conflict notice's line for a cell whose file side shows nothing that
 * changed: the same text as the edit's base, read with a kind that
 * `stored_kind_change_detail` cannot name as a change. Save refused it
 * because the cell's stored type could not be trusted
 * (`CsvDirtyEntry.fileKindUnknown`, or a base kind never checked); without
 * this the notice would show two identical values and no reason. The caller
 * shows it only when formatting and link did not change either.
 */
export function unconfirmed_stored_kind_detail(
    entry: Pick<CsvDirtyEntry, 'base' | 'baseKind'>,
    observed: Pick<CsvObservedFileBase, 'value' | 'kind'> | undefined,
): string | undefined {
    if (observed?.kind === undefined || observed.value !== entry.base) return undefined;
    return stored_kind_change_detail(entry, observed) === undefined ? UNCONFIRMED_STORED_KIND_DETAIL : undefined;
}

/** The latest persisted side of a cell carrying a pending edit. */
export interface CsvObservedFileBase {
    readonly formula?: true;
    readonly value: string;
    readonly runs?: RichText;
    readonly link?: CellHyperlink | null;
    /** How the file stored it, when the host read that (see `CsvDirtyEntry.baseKind`). */
    readonly kind?: StoredCellKind;
}

export interface CellMoveIntent {
    readonly sourceRow: number;
    readonly sourceCol: number;
    readonly destinationRow: number;
    readonly destinationCol: number;
    readonly order: number;
    readonly sourceRowIdentity?: RowIdentity;
    readonly destinationRowIdentity?: RowIdentity;
    /** That cut moved its source's formatting (see `movedFrom.format`). */
    readonly format?: true;
}

interface DirtyMoveIndex {
    readonly allKeys: ReadonlySet<string>;
    readonly ordersByKey: ReadonlyMap<string, ReadonlySet<number>>;
    readonly keysByOrder: ReadonlyMap<number, ReadonlySet<string>>;
}

function dirty_move_index(
    entries: Iterable<readonly [string, CsvDirtyEntry]>,
): DirtyMoveIndex {
    const all_keys = new Set<string>();
    const orders_by_key = new Map<string, Set<number>>();
    const keys_by_order = new Map<number, Set<string>>();
    const add_move = (source_key: string, destination_key: string, order: number): void => {
        for (const key of [source_key, destination_key]) {
            let orders = orders_by_key.get(key);
            if (orders === undefined) {
                orders = new Set();
                orders_by_key.set(key, orders);
            }
            orders.add(order);
        }
        let keys = keys_by_order.get(order);
        if (keys === undefined) {
            keys = new Set();
            keys_by_order.set(order, keys);
        }
        keys.add(source_key);
        keys.add(destination_key);
    };

    for (const [destination_key, entry] of entries) {
        all_keys.add(destination_key);
        const moved_from = entry.movedFrom;
        if (moved_from === undefined) continue;
        add_move(
            `${moved_from.row}:${moved_from.col}`,
            destination_key,
            moved_from.order,
        );
        for (const previous of moved_from.previous ?? []) {
            add_move(
                `${previous.sourceRow}:${previous.sourceCol}`,
                `${previous.destinationRow}:${previous.destinationCol}`,
                previous.order,
            );
        }
    }
    return {
        allKeys: all_keys,
        ordersByKey: orders_by_key,
        keysByOrder: keys_by_order,
    };
}

/** Greatest durable value/move order currently present in pending edits. */
export function latest_dirty_value_edit_order(
    entries: Iterable<readonly [string, CsvDirtyEntry]>,
): number {
    let latest = 0;
    for (const [, entry] of entries) {
        latest = Math.max(
            latest,
            entry.valueEditOrder ?? 0,
            entry.movedFrom?.order ?? 0,
        );
        for (const previous of entry.movedFrom?.previous ?? []) {
            latest = Math.max(latest, previous.order);
        }
    }
    return latest;
}

/** Latest pending move order for every source cell, built once per gesture. */
export function latest_dirty_move_source_orders(
    entries: Iterable<readonly [string, CsvDirtyEntry]>,
): ReadonlyMap<string, number> {
    const latest = new Map<string, number>();
    const add = (source_key: string, order: number): void => {
        const previous = latest.get(source_key);
        if (previous === undefined || order > previous) latest.set(source_key, order);
    };
    for (const [, entry] of entries) {
        const moved_from = entry.movedFrom;
        if (moved_from === undefined) continue;
        add(`${moved_from.row}:${moved_from.col}`, moved_from.order);
        for (const previous of moved_from.previous ?? []) {
            add(`${previous.sourceRow}:${previous.sourceCol}`, previous.order);
        }
    }
    return latest;
}

/**
 * Expand selected dirty keys through every connected cut operation.
 *
 * A move is one atomic pending edit even though the flattened store has a
 * source-clear entry and one or more destination entries. Operations sharing a
 * cell are connected as well, so discarding any one half cannot leave a chain
 * whose source or destination is missing.
 */
export function dirty_keys_with_move_closure(
    entries: Iterable<readonly [string, CsvDirtyEntry]>,
    selected: ReadonlySet<string>,
): ReadonlySet<string> {
    const index = dirty_move_index(entries);
    const keys = new Set(selected);
    const pending_keys = [...selected];
    const visited_orders = new Set<number>();
    while (pending_keys.length > 0) {
        const key = pending_keys.pop();
        if (key === undefined) break;
        for (const order of index.ordersByKey.get(key) ?? []) {
            if (visited_orders.has(order)) continue;
            visited_orders.add(order);
            for (const related_key of index.keysByOrder.get(order) ?? []) {
                if (keys.has(related_key)) continue;
                keys.add(related_key);
                pending_keys.push(related_key);
            }
        }
    }
    return new Set([...keys].filter((key) => index.allKeys.has(key)));
}

/** Number of pending cells discarded with each dirty cell in a move component. */
export function dirty_move_component_sizes(
    entries: Iterable<readonly [string, CsvDirtyEntry]>,
): ReadonlyMap<string, number> {
    const index = dirty_move_index(entries);
    const sizes = new Map<string, number>();
    const remaining = new Set(index.allKeys);
    while (remaining.size > 0) {
        const first = remaining.values().next().value as string | undefined;
        if (first === undefined) break;
        const component = new Set<string>([first]);
        const pending_keys = [first];
        const visited_orders = new Set<number>();
        while (pending_keys.length > 0) {
            const key = pending_keys.pop();
            if (key === undefined) break;
            for (const order of index.ordersByKey.get(key) ?? []) {
                if (visited_orders.has(order)) continue;
                visited_orders.add(order);
                for (const related_key of index.keysByOrder.get(order) ?? []) {
                    if (component.has(related_key)) continue;
                    component.add(related_key);
                    pending_keys.push(related_key);
                }
            }
        }
        const dirty_component = [...component].filter((key) => index.allKeys.has(key));
        for (const key of component) remaining.delete(key);
        for (const key of dirty_component) {
            sizes.set(key, dirty_component.length);
        }
    }
    return sizes;
}

function sanitized_move_row_identity(value: unknown): RowIdentity | undefined {
    if (!is_plain_record(value)) return undefined;
    if (value.kind === 'source' && Number.isSafeInteger(value.sourceRow)
        && (value.sourceRow as number) >= 0 && (value.sourceRow as number) < 1_048_576) {
        return { kind: 'source', sourceRow: value.sourceRow as number };
    }
    if (value.kind === 'pending' && typeof value.pendingRowId === 'string'
        && value.pendingRowId.length > 0 && value.pendingRowId.length <= 128) {
        return { kind: 'pending', pendingRowId: value.pendingRowId };
    }
    return undefined;
}

function sanitized_cell_move_intent(value: unknown): CellMoveIntent | undefined {
    if (!is_plain_record(value)) return undefined;
    const coordinates = [value.sourceRow, value.sourceCol, value.destinationRow, value.destinationCol];
    if (!coordinates.every((coordinate) => Number.isSafeInteger(coordinate) && (coordinate as number) >= 0)) {
        return undefined;
    }
    if ((value.sourceRow as number) >= 1_048_576 || (value.destinationRow as number) >= 1_048_576
        || (value.sourceCol as number) >= 16_384 || (value.destinationCol as number) >= 16_384
        || !is_valid_value_edit_order(value.order)
        || (value.sourceRowIdentity !== undefined
            && sanitized_move_row_identity(value.sourceRowIdentity) === undefined)
        || (value.destinationRowIdentity !== undefined
            && sanitized_move_row_identity(value.destinationRowIdentity) === undefined)
        || (value.format !== undefined && value.format !== true)) return undefined;
    return {
        sourceRow: value.sourceRow as number,
        sourceCol: value.sourceCol as number,
        destinationRow: value.destinationRow as number,
        destinationCol: value.destinationCol as number,
        order: value.order as number,
        ...(value.sourceRowIdentity === undefined ? {} : {
            sourceRowIdentity: sanitized_move_row_identity(value.sourceRowIdentity)!,
        }),
        ...(value.destinationRowIdentity === undefined ? {} : {
            destinationRowIdentity: sanitized_move_row_identity(value.destinationRowIdentity)!,
        }),
        ...(value.format === true ? { format: true as const } : {}),
    };
}

function is_valid_move_provenance(
    value: unknown,
): value is NonNullable<CsvDirtyEntry['movedFrom']> {
    return is_plain_record(value)
        && Number.isSafeInteger(value.row)
        && (value.row as number) >= 0
        && (value.row as number) < 1_048_576
        && Number.isSafeInteger(value.col)
        && (value.col as number) >= 0
        && (value.col as number) < 16_384
        && is_valid_value_edit_order(value.order)
        && (value.rowIdentity === undefined
            || sanitized_move_row_identity(value.rowIdentity) !== undefined)
        && (value.content === undefined || value.content === null
            || sanitized_move_content(value.content) !== undefined)
        && (value.format === undefined || sanitized_moved_cell_format(value.format) !== undefined)
        && (
            value.previous === undefined
            || Array.isArray(value.previous)
                && value.previous.every((move) => sanitized_cell_move_intent(move) !== undefined)
        );
}

/** The presentation a cut moves with its value (see `CsvDirtyEntry.movedFrom.format`). */
export interface MovedCellFormat {
    readonly numberFormat?: XlsxNumberFormat;
    readonly bold?: true;
    readonly italic?: true;
    readonly underline?: true;
    readonly strikethrough?: true;
}

const MOVED_FORMAT_FLAGS = ['bold', 'italic', 'underline', 'strikethrough'] as const;
/** Excel's own limit on a number format code is 255 characters. */
const MAX_MOVED_NUMBER_FORMAT_LENGTH = 1024;

/** A move's `format`, validated and owned, or undefined. */
export function sanitized_moved_cell_format(value: unknown): MovedCellFormat | undefined {
    if (!is_plain_record(value)) return undefined;
    const out: { -readonly [K in keyof MovedCellFormat]: MovedCellFormat[K] } = {};
    for (const [key, field] of Object.entries(value)) {
        if (key === 'numberFormat') {
            if (!is_plain_record(field) || typeof field.code !== 'string'
                || field.code.length > MAX_MOVED_NUMBER_FORMAT_LENGTH
                || (field.date1904 !== undefined && field.date1904 !== true)
                || Object.keys(field).some((name) => name !== 'code' && name !== 'date1904')) return undefined;
            out.numberFormat = field.date1904 === true ? { code: field.code, date1904: true } : { code: field.code };
        } else if ((MOVED_FORMAT_FLAGS as readonly string[]).includes(key) && field === true) {
            out[key as typeof MOVED_FORMAT_FLAGS[number]] = true;
        } else {
            return undefined;
        }
    }
    return out;
}

function moved_cell_formats_equal(left: MovedCellFormat | undefined, right: MovedCellFormat | undefined): boolean {
    if (left === undefined || right === undefined) return left === right;
    return left.numberFormat?.code === right.numberFormat?.code
        && left.numberFormat?.date1904 === right.numberFormat?.date1904
        && MOVED_FORMAT_FLAGS.every((flag) => left[flag] === right[flag]);
}

/**
 * Where a paste of the app's own copy of a cell takes what it writes, as
 * Excel's paste clones the copied cell: resolved when the copy was taken, so
 * no later gesture on the copied cell changes it.
 *
 * `row`/`col`: the saved cell whose style it brings (the copied cell, or the
 * cell a cut or copy brought the copied cell's formatting from), or with
 * `plain` the default style, a cut having taken the copied cell's away.
 * `content`: the saved cell whose stored value (`<c>`, verbatim) Save writes,
 * while the value is still that; null once it is written over, and for a copy
 * of a pending value, which carries its own text. The style stays with the
 * cell through later writes until a later cut (a later `order`) replaces it.
 *
 * Save writes either only into the file the copy was taken from (`revision`,
 * its content digest); in another, the value is written as typed text in
 * the cell's own style. `format` and `shown` are how the copied cell
 * presented its value, which the grid shows until then.
 *
 * `clip`: the text the clipboard held for the copied cell, where it is not
 * the entry's value; null once the value was written over. Where the clone
 * no longer holds (`clone_fallback_entry`), the paste is that text as text
 * from another program pastes, in the cell's own style.
 */
export interface ClonedCellOrigin {
    readonly row: number;
    readonly col: number;
    readonly order: number;
    readonly revision: string;
    readonly format: MovedCellFormat;
    readonly plain?: true;
    readonly content?: { readonly row: number; readonly col: number } | null;
    /** What the copied cell showed with Formatting on, while `content` holds. */
    readonly shown?: string;
    readonly clip?: string | null;
    /** The copied cell held a string: where the clone no longer holds, its text stays that string. */
    readonly string?: true;
}

/**
 * Whether Save writes a pasted clone as the clone it is: only into the file
 * the copy was taken from (`digest`, the file Save reads).
 */
export function clone_is_current(cloned: ClonedCellOrigin, digest: string | undefined): boolean {
    return cloned.revision === digest;
}

/** Whether two clones bring the same style: the same paste's, wherever its value went since. */
export function same_clone_style(left: ClonedCellOrigin | undefined, right: ClonedCellOrigin | undefined): boolean {
    if (left === undefined || right === undefined) return left === right;
    return left.row === right.row && left.col === right.col && left.order === right.order
        && left.revision === right.revision && left.plain === right.plain;
}

const MAX_CLONE_REVISION_LENGTH = 256;
const MAX_CLONE_SHOWN_LENGTH = 32_767;
/** A cell's text, at most Excel's 32,767 characters, with room for Markdown markup. */
const MAX_CLONE_CLIP_LENGTH = 131_072;

/** A `clonedFrom`, validated and owned, or undefined. */
export function sanitized_cloned_origin(value: unknown): ClonedCellOrigin | undefined {
    if (!is_plain_record(value)
        || Object.keys(value).some((key) => ![
            'row', 'col', 'order', 'revision', 'format', 'plain', 'content', 'shown', 'clip', 'string',
        ].includes(key))
        || !Number.isSafeInteger(value.row) || (value.row as number) < 0 || (value.row as number) >= 1_048_576
        || !Number.isSafeInteger(value.col) || (value.col as number) < 0 || (value.col as number) >= 16_384
        || !is_valid_value_edit_order(value.order)
        || typeof value.revision !== 'string' || value.revision === '' || value.revision.length > MAX_CLONE_REVISION_LENGTH
        || (value.plain !== undefined && value.plain !== true)
        || (value.string !== undefined && value.string !== true)
        || (value.shown !== undefined && (typeof value.shown !== 'string' || value.shown.length > MAX_CLONE_SHOWN_LENGTH))
        || (value.clip !== undefined && value.clip !== null
            && (typeof value.clip !== 'string' || value.clip.length > MAX_CLONE_CLIP_LENGTH))
        || (value.content !== undefined && value.content !== null && sanitized_move_content(value.content) === undefined)) {
        return undefined;
    }
    const format = sanitized_moved_cell_format(value.format);
    if (format === undefined) return undefined;
    return {
        row: value.row as number,
        col: value.col as number,
        order: value.order as number,
        revision: value.revision,
        format,
        ...(value.plain === true ? { plain: true as const } : {}),
        ...(value.content === undefined ? {} : {
            content: value.content === null ? null : sanitized_move_content(value.content)!,
        }),
        ...(value.shown === undefined ? {} : { shown: value.shown as string }),
        ...(value.clip === undefined ? {} : { clip: value.clip as string | null }),
        ...(value.string === true ? { string: true as const } : {}),
    };
}

export function cloned_origins_equal(
    left: ClonedCellOrigin | undefined,
    right: ClonedCellOrigin | undefined,
): boolean {
    if (left === undefined || right === undefined) return left === right;
    return left.row === right.row && left.col === right.col && left.order === right.order
        && left.revision === right.revision && left.plain === right.plain && left.shown === right.shown
        && (left.content === null) === (right.content === null)
        && (left.content === undefined) === (right.content === undefined)
        && left.content?.row === right.content?.row && left.content?.col === right.content?.col
        && left.clip === right.clip && left.string === right.string
        && moved_cell_formats_equal(left.format, right.format);
}

/**
 * A clone whose value was written over: its style stays; its stored value
 * and the clipboard text it was pasted from no longer apply.
 */
export function without_clone_content(cloned: ClonedCellOrigin): ClonedCellOrigin {
    if (cloned.content === null && cloned.clip === null) return cloned;
    const { shown: _shown, ...rest } = cloned;
    return { ...rest, content: null, clip: null };
}

/**
 * The newer of a cell's cut-in formatting (`movedFrom.format`) and a
 * clone's, by order: which one the cell shows and Save writes. A clone
 * carried along by a cut has the cut's order and wins the tie.
 */
export function clone_wins(entry: Pick<CsvDirtyEntry, 'movedFrom' | 'clonedFrom'> | undefined): boolean {
    const cloned = entry?.clonedFrom;
    if (cloned === undefined) return false;
    const moved = entry?.movedFrom;
    return moved?.format === undefined || moved.rowIdentity?.kind === 'pending' || cloned.order >= moved.order;
}

const cut_away_orders = new WeakMap<ReadonlyMap<string, CsvDirtyEntry>, Map<string, number[]>>();

/**
 * Where a copy of the cell at `row`/`col` takes what its paste clones, as
 * the pending changes stand now (see {@link ClonedCellOrigin}): the saved
 * cell whose style the cell shows (null: the default, a cut having taken it
 * away), and the saved cell whose stored value it still shows (null: a
 * value written since, or a formula, which pastes as its text).
 */
export function resolve_copy_clone(
    entries: ReadonlyMap<string, CsvDirtyEntry>,
    row: number,
    col: number,
    formula: boolean,
): {
    readonly style: { readonly row: number; readonly col: number } | null;
    readonly content: { readonly row: number; readonly col: number } | null;
    /**
     * The files the pasted clones it goes through were copied from: the copy
     * clones only in the file all of them name.
     */
    readonly revisions: readonly string[];
} {
    const revisions: string[] = [];
    const through = (cloned: ClonedCellOrigin): void => {
        if (!revisions.includes(cloned.revision)) revisions.push(cloned.revision);
    };
    // When each cell's formatting was cut away, from the cuts' destinations:
    // built once per store snapshot.
    let left = cut_away_orders.get(entries);
    const left_before = (key: string, order: number): number | undefined => {
        if (left === undefined) {
            left = new Map();
            cut_away_orders.set(entries, left);
            for (const entry of entries.values()) {
                const moved = entry.movedFrom;
                if (moved === undefined) continue;
                for (const step of [
                    ...(moved.format === undefined || moved.rowIdentity?.kind === 'pending'
                        ? []
                        : [{ key: `${moved.row}:${moved.col}`, order: moved.order }]),
                    ...(moved.previous ?? []).filter((move) => move.format === true && move.sourceRowIdentity?.kind !== 'pending')
                        .map((move) => ({ key: `${move.sourceRow}:${move.sourceCol}`, order: move.order })),
                ]) {
                    const orders = left.get(step.key);
                    if (orders === undefined) left.set(step.key, [step.order]);
                    else orders.push(step.order);
                }
            }
        }
        let latest: number | undefined;
        for (const at of left.get(key) ?? []) if (at < order && (latest === undefined || at > latest)) latest = at;
        return latest;
    };
    const style = ((): { row: number; col: number; index?: number; fingerprint?: string } | null => {
        let at = { row, col, order: Number.POSITIVE_INFINITY };
        // Orders fall with every hop.
        for (;;) {
            const key = `${at.row}:${at.col}`;
            const entry = entries.get(key);
            type Fill = { row: number; col: number; order: number; clone?: ClonedCellOrigin };
            const fills: Fill[] = [];
            const moved = entry?.movedFrom;
            if (moved?.format !== undefined && moved.rowIdentity?.kind !== 'pending') {
                fills.push({ row: moved.row, col: moved.col, order: moved.order });
            }
            for (const step of moved?.previous ?? []) {
                if (step.format === true && step.sourceRowIdentity?.kind !== 'pending') {
                    fills.push({ row: step.sourceRow, col: step.sourceCol, order: step.order });
                }
            }
            let latest: Fill | undefined;
            for (const fill of fills) {
                if (fill.order < at.order && (latest === undefined || fill.order > latest.order)) latest = fill;
            }
            // A clone was resolved when it was copied; it wins a tie with
            // the cut that carried it.
            const cloned = entry?.clonedFrom;
            if (cloned !== undefined && cloned.order < at.order && (latest === undefined || cloned.order >= latest.order)) {
                latest = { row: cloned.row, col: cloned.col, order: cloned.order, clone: cloned };
            }
            const cut_away = left_before(key, at.order);
            if (cut_away !== undefined && (latest === undefined || cut_away > latest.order)) return null;
            if (latest === undefined) return { row: at.row, col: at.col };
            if (latest.clone !== undefined) {
                through(latest.clone);
                if (latest.clone.plain === true) return null;
                return { row: latest.row, col: latest.col };
            }
            at = latest;
        }
    })();
    const entry = entries.get(`${row}:${col}`);
    const content = ((): { row: number; col: number } | null => {
        if (entry === undefined || !dirty_entry_value_dimension_present(entry)) {
            return formula ? null : { row, col };
        }
        const moved = entry.movedFrom?.rowIdentity?.kind === 'pending' ? undefined : entry.movedFrom;
        const cloned = entry.clonedFrom;
        const moved_content = moved?.content ?? null;
        const cloned_content = cloned?.content ?? null;
        const from_clone = cloned_content !== null && (moved_content === null || cloned!.order >= moved!.order);
        if (from_clone) through(cloned!);
        return from_clone ? cloned_content : moved_content;
    })();
    return { style, content, revisions };
}

/** A move's `content` cell, validated, or undefined. */
export function sanitized_move_content(
    value: unknown,
): { readonly row: number; readonly col: number } | undefined {
    if (!is_plain_record(value)
        || Object.keys(value).some((key) => key !== 'row' && key !== 'col')
        || !Number.isSafeInteger(value.row) || (value.row as number) < 0 || (value.row as number) >= 1_048_576
        || !Number.isSafeInteger(value.col) || (value.col as number) < 0 || (value.col as number) >= 16_384) {
        return undefined;
    }
    return { row: value.row as number, col: value.col as number };
}

function is_valid_value_edit_order(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function move_provenance_equal(
    left: CsvDirtyEntry['movedFrom'],
    right: CsvDirtyEntry['movedFrom'],
): boolean {
    if (left?.row !== right?.row || left?.col !== right?.col || left?.order !== right?.order
        || JSON.stringify(left?.rowIdentity) !== JSON.stringify(right?.rowIdentity)
        || (left?.content === null) !== (right?.content === null)
        || (left?.content === undefined) !== (right?.content === undefined)
        || left?.content?.row !== right?.content?.row
        || left?.content?.col !== right?.content?.col
        || !moved_cell_formats_equal(left?.format, right?.format)) return false;
    const left_previous = left?.previous ?? [];
    const right_previous = right?.previous ?? [];
    return left_previous.length === right_previous.length && left_previous.every((move, index) => {
        const other = right_previous[index];
        return move.sourceRow === other?.sourceRow && move.sourceCol === other.sourceCol
            && move.destinationRow === other.destinationRow
            && move.destinationCol === other.destinationCol && move.order === other.order
            && JSON.stringify(move.sourceRowIdentity)
                === JSON.stringify(other.sourceRowIdentity)
            && JSON.stringify(move.destinationRowIdentity)
                === JSON.stringify(other.destinationRowIdentity)
            && move.format === other.format;
    });
}

export type CsvDirtyMap = Readonly<Record<string, CsvDirtyEntry>>;

export interface DirtyEntryOptions {
    readonly baseFormula?: true;
    readonly baseKind?: StoredCellKind;
    readonly fileKindUnknown?: true;
    readonly valueKind?: 't';
    readonly storedValue?: StoredCellRestore;
    readonly observedBase?: CsvObservedFileBase;
    readonly writeValue?: true;
    readonly retainValue?: true;
    readonly formattingKnown?: true;
    readonly movedFrom?: CsvDirtyEntry['movedFrom'];
    readonly valueEditOrder?: number;
    readonly formulaReferenceBases?: readonly PendingFormulaReferenceBasis[];
    readonly formulaAnchors?: FormulaAnchors;
    readonly clonedFrom?: ClonedCellOrigin;
}

/**
 * The one constructor of the sparse dirty-entry shape: run sides present only
 * when given, with `formattingKnown` carrying provenance for modern plain edits.
 * Every layer that copies an entry into an owned object (store commit, wire
 * payload, save payload, durable persist) goes through here, so a future
 * optional field is added in one place rather than per copy site.
 */
export function make_dirty_entry(
    value: string,
    base: string,
    valueRuns?: RichText,
    baseRuns?: RichText,
    link?: CellHyperlink | null,
    baseLink?: CellHyperlink | null,
    options: DirtyEntryOptions = {},
): CsvDirtyEntry {
    return {
        value,
        base,
        ...(valueRuns !== undefined ? { valueRuns } : {}),
        ...(baseRuns !== undefined ? { baseRuns } : {}),
        ...(options.baseFormula === true ? { baseFormula: true as const } : {}),
        ...(options.baseKind !== undefined ? { baseKind: options.baseKind } : {}),
        ...(options.fileKindUnknown === true ? { fileKindUnknown: true as const } : {}),
        ...(options.valueKind === 't' ? { valueKind: 't' as const } : {}),
        // A paste of the app's own copy writes the copied cell, not a stored
        // cell an earlier Undo or Redo would have put back, whatever text the
        // two show.
        ...(options.storedValue !== undefined && options.storedValue.value === value && options.clonedFrom === undefined
            ? { storedValue: options.storedValue }
            : {}),
        ...(link !== undefined ? { link } : {}),
        ...(baseLink !== undefined ? { baseLink } : {}),
        ...(options.observedBase !== undefined ? { observedBase: options.observedBase } : {}),
        ...(options.writeValue === true ? { writeValue: true as const } : {}),
        ...(options.retainValue === true ? { retainValue: true as const } : {}),
        ...(options.formattingKnown === true ? { formattingKnown: true as const } : {}),
        ...(options.movedFrom !== undefined ? { movedFrom: options.movedFrom } : {}),
        ...(options.valueEditOrder !== undefined
            ? { valueEditOrder: options.valueEditOrder }
            : {}),
        ...(options.formulaReferenceBases !== undefined
            ? { formulaReferenceBases: options.formulaReferenceBases }
            : {}),
        ...(options.formulaAnchors !== undefined ? { formulaAnchors: options.formulaAnchors } : {}),
        ...(options.clonedFrom !== undefined ? { clonedFrom: options.clonedFrom } : {}),
    };
}

/**
 * Copy an entry into a fresh owned object, optionally overriding some fields.
 *
 * This is what every *copy* site should use rather than re-listing the
 * dimensions positionally through {@link make_dirty_entry}: a site that
 * forgets one silently drops that dimension, which is not a type error and
 * not visible until the metadata goes missing at save time. Overrides are
 * applied by presence, so `{baseRuns: undefined}` clears the run side while
 * an omitted key carries it across.
 */
export function copy_dirty_entry(
    entry: CsvDirtyEntry,
    overrides: Partial<CsvDirtyEntry> = {},
): CsvDirtyEntry {
    const merged = { ...entry, ...overrides };
    // A restore belongs to the value it was recorded with: new text or new
    // runs are an edit made since, written as typed.
    const same_value = merged.value === entry.value && merged.valueRuns === entry.valueRuns;
    return make_dirty_entry(
        merged.value,
        merged.base,
        merged.valueRuns,
        merged.baseRuns,
        merged.link,
        merged.baseLink,
        {
            observedBase: merged.observedBase,
            baseFormula: merged.baseFormula,
            baseKind: merged.baseKind,
            fileKindUnknown: merged.fileKindUnknown,
            valueKind: merged.valueKind,
            storedValue: same_value || Object.prototype.hasOwnProperty.call(overrides, 'storedValue')
                ? merged.storedValue
                : undefined,
            writeValue: merged.writeValue,
            retainValue: merged.retainValue,
            formattingKnown: merged.formattingKnown,
            movedFrom: merged.movedFrom,
            valueEditOrder: merged.valueEditOrder,
            formulaReferenceBases: merged.formulaReferenceBases,
            formulaAnchors: merged.formulaAnchors,
            clonedFrom: merged.clonedFrom,
        },
    );
}

/** Build the owned sparse shape used for an observed file side. */
export function make_observed_file_base(
    value: string,
    runs?: RichText,
    link?: CellHyperlink | null,
    formula?: true,
    kind?: StoredCellKind,
): CsvObservedFileBase {
    return {
        ...(formula ? { formula } : {}),
        value,
        ...(runs !== undefined ? { runs } : {}),
        ...(link !== undefined ? { link } : {}),
        ...(kind !== undefined ? { kind } : {}),
    };
}

/** File side the next save must still find. */
export function dirty_entry_observed_base(entry: CsvDirtyEntry): CsvObservedFileBase {
    return entry.observedBase ?? make_observed_file_base(
        entry.base,
        entry.baseRuns,
        entry.link !== undefined ? entry.baseLink ?? null : undefined,
        entry.baseFormula,
        entry.baseKind,
    );
}

/**
 * Compare bases with matching text. Old drafts omitted runs for both plain
 * = strings and formulas, even with formattingKnown. New bases record
 * either explicit literal runs or the formula flag.
 */
export function base_runs_match(
    expected: RichText | undefined,
    actual: RichText | undefined,
    text: string,
    expected_formula?: true,
): boolean {
    if (expected_formula) return actual === undefined;
    if (expected === undefined && actual === undefined) return true;
    if (expected !== undefined && actual === undefined && is_xlsx_formula_text(text)) return false;
    return rich_text_equal(
        expected ?? rich_text_from_plain(text),
        actual ?? rich_text_from_plain(text),
    );
}

// A legacy plain = base can adopt the runs that now mark literal text.
// A real formatting change (e.g. newly bold) must still be reported.
export function can_adopt_literal_base(entry: CsvDirtyEntry, runs: RichText | undefined): boolean {
    return !entry.baseFormula && entry.baseRuns === undefined && runs !== undefined && is_xlsx_formula_text(entry.base)
        && base_runs_match(undefined, runs, entry.base);
}

/** Adopt a newly read file side using the dirty store's canonical shape. */
export function dirty_entry_with_observed_file_base(
    entry: CsvDirtyEntry,
    observed: CsvObservedFileBase,
): CsvDirtyEntry {
    // A link edit needs both observed dimensions to remain compare-and-set safe.
    if (entry.link !== undefined && observed.link === undefined) return entry;
    const owned_observed = make_observed_file_base(
        observed.value,
        observed.runs,
        entry.link !== undefined ? observed.link : undefined,
        observed.formula,
        observed.kind,
    );
    const original = make_observed_file_base(
        entry.base,
        observed.value === entry.base && (dirty_entry_base_formatting_unknown(entry)
            || can_adopt_literal_base(entry, observed.runs))
            ? observed.runs
            : entry.baseRuns,
        entry.link !== undefined ? entry.baseLink ?? null : undefined,
        entry.baseFormula ?? (entry.baseRuns === undefined ? observed.formula : undefined),
        // Kinds compare only when both are known. The renderer's own
        // observations carry none, and an entry without one adopts the host's.
        observed.kind === undefined ? undefined : entry.baseKind ?? observed.kind,
    );
    const collapsed = observed_file_bases_equal(owned_observed, original);
    return copy_dirty_entry(entry, {
        observedBase: collapsed ? undefined : owned_observed,
        // An observed side that becomes the base takes its stored kind with
        // it: dropped, an acknowledged number-to-text change would be
        // forgotten and a later change back would pass Save unseen.
        ...(collapsed && entry.baseKind === undefined && observed.kind !== undefined
            ? { baseKind: observed.kind }
            : {}),
    });
}

/**
 * A cell's file side as remembered once its entry is gone
 * (`EditSessionStore.known_file_side`): its stored kind, and its text, which
 * is all that decides whether the kind still applies. Text longer than
 * `KNOWN_FILE_TEXT_LIMIT` is kept as a SHA-256 digest truncated to 128 bits,
 * so the memory stays small; a different text matching it would take a
 * collision of that digest.
 */
export type KnownFileKind =
    | { readonly value: string; readonly kind: StoredCellKind }
    | { readonly valueDigest: string; readonly kind: StoredCellKind }
    | UnknownFileKind;

/**
 * A kind was known for the cell but can no longer be trusted
 * (`CsvDirtyEntry.fileKindUnknown`): an entry that comes back takes the
 * sentinel, whatever its text.
 */
export interface UnknownFileKind {
    readonly unknown: true;
    readonly kind?: undefined;
}

export const UNKNOWN_FILE_KIND: UnknownFileKind = Object.freeze({ unknown: true as const });

export function is_unknown_file_kind(known: unknown): known is UnknownFileKind {
    return typeof known === 'object' && known !== null && (known as { unknown?: unknown }).unknown === true;
}

/** Longest text `KnownFileKind` keeps verbatim. */
export const KNOWN_FILE_TEXT_LIMIT = 32;

function known_file_text_digest(text: string): string {
    return sha256_hex(text).slice(0, 32);
}

export function known_file_kind(value: string, kind: StoredCellKind): KnownFileKind {
    return value.length <= KNOWN_FILE_TEXT_LIMIT
        ? { value, kind }
        : { valueDigest: known_file_text_digest(value), kind };
}

/** Whether `text` is the text `known` was remembered with. */
export function known_file_kind_matches(
    known: KnownFileKind | CsvObservedFileBase,
    text: string,
): boolean {
    if ('unknown' in known) return false;
    if ('value' in known) return known.value === text;
    return text.length > KNOWN_FILE_TEXT_LIMIT && known_file_text_digest(text) === known.valueDigest;
}

/**
 * `entry` with the stored kind its cell's file side was last known to have.
 *
 * `known` is the file side a removed entry of the same cell knew a kind for
 * (a save receipt's, or a Save conflict the user acknowledged). An entry that
 * comes back for that cell (a retype after a revert, Undo or Redo of one) is
 * rebuilt from text, so without this it knows no kind and Save compares text
 * alone. The kind goes on the entry's file side, never its base, and only
 * while that side still shows the same text; an entry that already observed a
 * kind of its own keeps it, as newer. A kind no longer trusted
 * (`UnknownFileKind`) gives the entry `fileKindUnknown`, whatever its text.
 */
export function dirty_entry_with_known_file_kind(
    entry: CsvDirtyEntry,
    known: KnownFileKind | CsvObservedFileBase | undefined,
): CsvDirtyEntry {
    // Whatever kind the entry says it observed: the renderer derives one from
    // its base, which is what can no longer be trusted. Only the host's read
    // clears it (`EditSessionStore.observe_file_bases`).
    if (is_unknown_file_kind(known)) {
        return entry.fileKindUnknown === true ? entry : copy_dirty_entry(entry, { fileKindUnknown: true });
    }
    if (known?.kind === undefined || entry.observedBase?.kind !== undefined) return entry;
    const side = dirty_entry_observed_base(entry);
    if (side.kind === known.kind || !known_file_kind_matches(known, side.value)) return entry;
    return dirty_entry_with_observed_file_base(entry, { ...side, kind: known.kind });
}

/**
 * Copy an untrusted dirty entry into the exact owned shape, keeping a run side
 * only when `is_matching_rich_text` accepts it — the same smuggling boundary
 * `validate_edit_cells` enforces. Unlike the durable validator this *drops* a
 * bad run side rather than rejecting the entry: this runs on the save path,
 * where the plain projection is still the text the user committed, so writing
 * it unstyled is a correct save while refusing the whole operation over one
 * malformed optional field is not.
 */
function is_nullable_hyperlink(value: unknown): value is CellHyperlink | null {
    return value === null || is_valid_hyperlink(value);
}

export function sanitized_dirty_entry(entry: {
    readonly value: string;
    readonly base: string;
    readonly valueRuns?: unknown;
    readonly baseRuns?: unknown;
    readonly baseFormula?: unknown;
    readonly baseKind?: unknown;
    readonly fileKindUnknown?: unknown;
    readonly valueKind?: unknown;
    readonly storedValue?: unknown;
    readonly link?: unknown;
    readonly baseLink?: unknown;
    readonly observedBase?: unknown;
    readonly writeValue?: unknown;
    readonly retainValue?: unknown;
    readonly formattingKnown?: unknown;
    readonly movedFrom?: unknown;
    readonly valueEditOrder?: unknown;
    readonly formulaReferenceBases?: unknown;
    readonly formulaAnchors?: unknown;
    readonly clonedFrom?: unknown;
}): CsvDirtyEntry {
    const keep = (runs: unknown, text: string): RichText | undefined => (
        is_matching_rich_text(runs, text) ? runs : undefined
    );
    // The link dimension is kept whole or dropped whole: both sides must be a
    // structurally valid hyperlink or `null`, and `link` requires `baseLink`
    // (a change with no recorded base could never be conflict-checked).
    // Dropping a malformed pair leaves the cell's link untouched on save,
    // which is the safe failure for relationship metadata.
    const keep_link = entry.link !== undefined
        && is_nullable_hyperlink(entry.link)
        && entry.baseLink !== undefined
        && is_nullable_hyperlink(entry.baseLink);
    const observed = is_plain_record(entry.observedBase)
        && typeof entry.observedBase.value === 'string'
        && (
            entry.observedBase.runs === undefined
            || is_matching_rich_text(entry.observedBase.runs, entry.observedBase.value)
        )
        && (
            keep_link
                ? entry.observedBase.link !== undefined
                    && is_nullable_hyperlink(entry.observedBase.link)
                : entry.observedBase.link === undefined
        )
        ? make_observed_file_base(
            entry.observedBase.value,
            entry.observedBase.runs as RichText | undefined,
            keep_link
                ? entry.observedBase.link as CellHyperlink | null
                : undefined,
            entry.observedBase.formula === true && entry.observedBase.runs === undefined
                && is_xlsx_formula_text(entry.observedBase.value) ? true : undefined,
            is_stored_cell_kind(entry.observedBase.kind) ? entry.observedBase.kind : undefined,
        )
        : undefined;
    const previous_moves = is_plain_record(entry.movedFrom) && Array.isArray(entry.movedFrom.previous)
        ? entry.movedFrom.previous.map(sanitized_cell_move_intent)
        : [];
    const moved_from = is_plain_record(entry.movedFrom)
        && Number.isSafeInteger(entry.movedFrom.row)
        && (entry.movedFrom.row as number) >= 0
        && (entry.movedFrom.row as number) < 1_048_576
        && Number.isSafeInteger(entry.movedFrom.col)
        && (entry.movedFrom.col as number) >= 0
        && (entry.movedFrom.col as number) < 16_384
        && is_valid_value_edit_order(entry.movedFrom.order)
        && (entry.movedFrom.rowIdentity === undefined
            || sanitized_move_row_identity(entry.movedFrom.rowIdentity) !== undefined)
        && previous_moves.every((move) => move !== undefined)
        && (entry.movedFrom.content === undefined || entry.movedFrom.content === null
            || sanitized_move_content(entry.movedFrom.content) !== undefined)
        && (entry.movedFrom.format === undefined
            || sanitized_moved_cell_format(entry.movedFrom.format) !== undefined)
        ? {
            row: entry.movedFrom.row as number,
            col: entry.movedFrom.col as number,
            order: entry.movedFrom.order as number,
            ...(entry.movedFrom.rowIdentity === undefined ? {} : {
                rowIdentity: sanitized_move_row_identity(entry.movedFrom.rowIdentity)!,
            }),
            ...(previous_moves.length === 0 ? {} : { previous: previous_moves as CellMoveIntent[] }),
            ...(entry.movedFrom.content === undefined ? {} : {
                content: entry.movedFrom.content === null
                    ? null
                    : sanitized_move_content(entry.movedFrom.content)!,
            }),
            ...(entry.movedFrom.format === undefined ? {} : {
                format: sanitized_moved_cell_format(entry.movedFrom.format)!,
            }),
        }
        : undefined;
    const value_edit_order = is_valid_value_edit_order(entry.valueEditOrder)
        ? entry.valueEditOrder as number
        : undefined;
    const formula_reference_bases = entry.formulaReferenceBases === undefined
        ? undefined
        : own_pending_formula_reference_bases(entry.formulaReferenceBases);
    const formula_anchors = entry.formulaAnchors === undefined
        ? undefined
        : own_formula_anchors(entry.formulaAnchors, entry.value);
    return make_dirty_entry(
        entry.value,
        entry.base,
        keep(entry.valueRuns, entry.value),
        keep(entry.baseRuns, entry.base),
        keep_link ? entry.link as CellHyperlink | null : undefined,
        keep_link ? entry.baseLink as CellHyperlink | null : undefined,
        {
            observedBase: observed,
            baseFormula: entry.baseFormula === true && entry.baseRuns === undefined
                && is_xlsx_formula_text(entry.base) ? true : undefined,
            baseKind: is_stored_cell_kind(entry.baseKind) ? entry.baseKind : undefined,
            fileKindUnknown: entry.fileKindUnknown === true ? true : undefined,
            valueKind: entry.valueKind === 't' ? 't' : undefined,
            storedValue: entry.storedValue === undefined ? undefined : own_stored_cell_restore(entry.storedValue),
            writeValue: entry.writeValue === true ? true : undefined,
            retainValue: entry.retainValue === true ? true : undefined,
            formattingKnown: entry.formattingKnown === true ? true : undefined,
            movedFrom: moved_from,
            valueEditOrder: value_edit_order,
            formulaReferenceBases: formula_reference_bases,
            formulaAnchors: formula_anchors,
            clonedFrom: sanitized_cloned_origin(entry.clonedFrom),
        },
    );
}

/**
 * `sanitized_dirty_entry` for a value straight off the wire, where even the
 * `{value, base}` record shape is a claim: a stale or buggy renderer can post
 * `null`, a string where an object belongs, or numbers in the text fields, and
 * the sanitizer would throw on the first property read. Returns `undefined`
 * for anything that is not a two-string record — the caller drops the entry —
 * and otherwise defers to the sanitizer's run-side policy.
 */
export function sanitized_wire_dirty_entry(entry: unknown): CsvDirtyEntry | undefined {
    if (
        !is_plain_record(entry)
        || typeof entry.value !== 'string'
        || typeof entry.base !== 'string'
    ) return undefined;
    if (entry.movedFrom !== undefined && !is_valid_move_provenance(entry.movedFrom)) return undefined;
    if (entry.valueEditOrder !== undefined && !is_valid_value_edit_order(entry.valueEditOrder)) {
        return undefined;
    }
    if (entry.formulaReferenceBases !== undefined
        && own_pending_formula_reference_bases(entry.formulaReferenceBases) === undefined) {
        return undefined;
    }
    if (!formula_anchor_fields_valid(entry)) return undefined;
    return sanitized_dirty_entry(entry as {
        readonly value: string;
        readonly base: string;
        readonly valueRuns?: unknown;
        readonly baseRuns?: unknown;
        readonly baseFormula?: unknown;
        readonly baseKind?: unknown;
        readonly storedValue?: unknown;
        readonly link?: unknown;
        readonly baseLink?: unknown;
        readonly observedBase?: unknown;
        readonly writeValue?: unknown;
        readonly retainValue?: unknown;
        readonly formattingKnown?: unknown;
        readonly movedFrom?: unknown;
        readonly valueEditOrder?: unknown;
        readonly formulaReferenceBases?: unknown;
        readonly formulaAnchors?: unknown;
    });
}

/** Formula Anchors, when present, are valid for the entry's value. */
function formula_anchor_fields_valid(entry: Record<string, unknown>): boolean {
    if (entry.formulaAnchors === undefined) return true;
    return typeof entry.value === 'string'
        && own_formula_anchors(entry.formulaAnchors, entry.value) !== undefined;
}

/** Runtime shape guard for an exact lifecycle identity, and for each durable
 * pending-edit entry. Unlike the save-ingress sanitizer, this rejects malformed
 * optional metadata instead of dropping it: silently stripping runs, say, would
 * turn a formatting edit into a no-op that still overwrites the cell. The
 * text-agreement half of the run check is the smuggling boundary — see
 * `is_matching_rich_text`. Links come in pairs, each a valid hyperlink or null,
 * and an observed base carries a link exactly when the entry does. */
export function is_strict_wire_dirty_entry(value: unknown): value is CsvDirtyEntry {
    if (
        !is_plain_record(value)
        || typeof value.value !== 'string'
        || typeof value.base !== 'string'
    ) return false;
    if (
        value.valueRuns !== undefined
        && !is_matching_rich_text(value.valueRuns, value.value)
    ) return false;
    if (
        value.baseRuns !== undefined
        && !is_matching_rich_text(value.baseRuns, value.base)
    ) return false;
    if (value.writeValue !== undefined && value.writeValue !== true) return false;
    if (value.retainValue !== undefined && value.retainValue !== true) return false;
    if (value.baseFormula !== undefined && (
        value.baseFormula !== true || value.baseRuns !== undefined || !is_xlsx_formula_text(value.base)
    )) return false;
    if (value.baseKind !== undefined && !is_stored_cell_kind(value.baseKind)) return false;
    if (value.fileKindUnknown !== undefined && value.fileKindUnknown !== true) return false;
    if (value.valueKind !== undefined && value.valueKind !== 't') return false;
    if (value.storedValue !== undefined) {
        const restore = own_stored_cell_restore(value.storedValue);
        if (restore === undefined || restore.value !== value.value) return false;
    }
    if (value.formattingKnown !== undefined && value.formattingKnown !== true) return false;
    if (value.movedFrom !== undefined && !is_valid_move_provenance(value.movedFrom)) return false;
    if (value.clonedFrom !== undefined && sanitized_cloned_origin(value.clonedFrom) === undefined) return false;
    if (value.valueEditOrder !== undefined && !is_valid_value_edit_order(value.valueEditOrder)) {
        return false;
    }
    if (value.formulaReferenceBases !== undefined
        && own_pending_formula_reference_bases(value.formulaReferenceBases) === undefined) {
        return false;
    }
    if (!formula_anchor_fields_valid(value)) return false;

    const has_link = value.link !== undefined || value.baseLink !== undefined;
    if (has_link && !(
        value.link !== undefined
        && value.baseLink !== undefined
        && is_nullable_hyperlink(value.link)
        && is_nullable_hyperlink(value.baseLink)
    )) return false;
    if (value.observedBase === undefined) return true;
    if (
        !is_plain_record(value.observedBase)
        || typeof value.observedBase.value !== 'string'
        || (
            value.observedBase.runs !== undefined
            && !is_matching_rich_text(value.observedBase.runs, value.observedBase.value)
        )
        || (value.observedBase.formula !== undefined && (
            value.observedBase.formula !== true || value.observedBase.runs !== undefined
            || !is_xlsx_formula_text(value.observedBase.value)
        ))
        || (value.observedBase.kind !== undefined && !is_stored_cell_kind(value.observedBase.kind))
        || has_link !== (value.observedBase.link !== undefined)
    ) return false;
    return value.observedBase.link === undefined
        || is_nullable_hyperlink(value.observedBase.link);
}

function sanitized_wire_record<T>(
    value: unknown,
    sanitize_entry: (entry: unknown) => T | undefined,
): Readonly<Record<string, T>> | undefined {
    if (!is_plain_record(value)) return undefined;
    // A null prototype makes arbitrary cell keys, including `__proto__`, ordinary
    // data properties without paying for one property descriptor per edited cell.
    const result = Object.create(null) as Record<string, T>;
    for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        const sanitized = sanitize_entry(value[key]);
        if (sanitized === undefined) return undefined;
        result[key] = sanitized;
    }
    return Object.freeze(result);
}

/** Copy an untrusted string-valued record into an owned, frozen record. */
export function sanitized_wire_string_record(
    value: unknown,
): Readonly<Record<string, string>> | undefined {
    return sanitized_wire_record(value, (entry) => (
        typeof entry === 'string' ? entry : undefined
    ));
}

/**
 * Copy a complete dirty map off an untrusted boundary. Required entry fields are
 * atomic: one malformed entry rejects the whole map, so a caller can never
 * validate bases from a partial proposal. Optional rich/link metadata keeps the
 * entry sanitizer's safe drop policy.
 */
export function sanitized_wire_dirty_map(value: unknown): CsvDirtyMap | undefined {
    return sanitized_wire_record(value, (entry) => {
        const sanitized = sanitized_wire_dirty_entry(entry);
        return sanitized ? Object.freeze(sanitized) : undefined;
    });
}

/**
 * Durable identity of one dirty entry — the comparison every dedupe/no-op
 * guard on the edit path shares (store notification suppression, wire payload
 * dedupe, save-lifecycle operation matching). Runs compare via the canonical
 * `rich_text_equal` (an absent side differs from a present one), so equal
 * formatting is equal identity and a formatting-only difference reads as a
 * real difference everywhere at once.
 */
export function dirty_entries_equal(
    left: CsvDirtyEntry,
    right: CsvDirtyEntry,
): boolean {
    return left.value === right.value
        && left.base === right.base
        && optional_runs_equal(left.valueRuns, right.valueRuns)
        && left.baseFormula === right.baseFormula
        && left.baseKind === right.baseKind
        && left.fileKindUnknown === right.fileKindUnknown
        && left.valueKind === right.valueKind
        && stored_cell_restores_equal(left.storedValue, right.storedValue)
        && optional_runs_equal(left.baseRuns, right.baseRuns)
        && optional_links_equal(left.link, right.link)
        && optional_links_equal(left.baseLink, right.baseLink)
        && observed_file_bases_equal(left.observedBase, right.observedBase)
        && left.writeValue === right.writeValue
        && left.retainValue === right.retainValue
        && left.formattingKnown === right.formattingKnown
        && move_provenance_equal(left.movedFrom, right.movedFrom)
        && left.valueEditOrder === right.valueEditOrder
        && JSON.stringify(left.formulaReferenceBases ?? [])
            === JSON.stringify(right.formulaReferenceBases ?? [])
        && JSON.stringify(left.formulaAnchors ?? null)
            === JSON.stringify(right.formulaAnchors ?? null)
        && cloned_origins_equal(left.clonedFrom, right.clonedFrom);
}

export function observed_file_bases_equal(
    left: CsvObservedFileBase | undefined,
    right: CsvObservedFileBase | undefined,
): boolean {
    if (left === undefined || right === undefined) return left === right;
    return left.value === right.value
        && left.formula === right.formula
        && left.kind === right.kind
        && optional_runs_equal(left.runs, right.runs)
        && optional_links_equal(left.link, right.link);
}

/** Whether the sparse entry carries a pending value dimension at all. */
export function dirty_entry_value_dimension_present(entry: CsvDirtyEntry): boolean {
    const changed_from_original = entry.value !== entry.base
        || !optional_runs_equal(entry.valueRuns, entry.baseRuns);
    // Equal text/runs beside a link is normally only the untouched anchor. The
    // durable membership marker is the exception: it says an older value entry
    // was extended with a link and must keep behaving as a value dimension.
    return entry.link === undefined
        || entry.retainValue === true
        || entry.writeValue === true
        || entry.movedFrom !== undefined
        || entry.clonedFrom !== undefined
        || entry.valueEditOrder !== undefined
        || changed_from_original;
}

/**
 * A sparse entry produced before rich-base capture cannot say whether absent
 * run sides meant "plain" or "not captured". Suppress formatting claims for
 * that ambiguous shape; text and hyperlink changes are still observed normally.
 */
export function dirty_entry_base_formatting_unknown(entry: CsvDirtyEntry): boolean {
    return dirty_entry_value_dimension_present(entry)
        && entry.baseRuns === undefined
        && !entry.baseFormula
        && entry.formattingKnown !== true;
}

/**
 * Whether the entry's VALUE dimension needs a file write, comparing against
 * the latest observed file side when one exists. False for a link-only entry,
 * whose text and runs are only the unedited cell anchor — rewriting its `<c>`
 * would break the unedited-cells-keep-original-XML invariant.
 */
export function dirty_entry_value_changed(entry: CsvDirtyEntry): boolean {
    if (!dirty_entry_value_dimension_present(entry)) return false;
    // A restore puts back another stored cell than the one it expects, however
    // alike the two read (`1` over `1.0`, the number 1000 over the text): a
    // write, though the file's text already reads as the value. So is one the
    // person saves anyway after its conflict (no `over`): what the file holds
    // is then unknown, and the Save puts the cell back.
    const restore = entry.storedValue;
    if (restore !== undefined && restore.value === entry.value
        && (restore.over === undefined || !stored_cells_match(restore.cell, restore.over))) {
        return true;
    }
    const changed_from_original = entry.value !== entry.base
        || !optional_runs_equal(entry.valueRuns, entry.baseRuns);

    const observed = entry.observedBase;
    if (observed !== undefined) {
        if (entry.value !== observed.value) return true;
        // A resolved legacy text entry knows its original/current text but did
        // not capture character-level formatting. Treat that narrow ambiguous
        // shape as "formatting not edited". An explicit pending run side is
        // independently known, however, and must still be compared with the
        // observed file side even though the historical base remains unknown.
        if (
            dirty_entry_base_formatting_unknown(entry)
            && entry.valueRuns === undefined
        ) {
            return false;
        }
        return !optional_runs_equal(entry.valueRuns, observed.runs);
    }
    if (entry.writeValue === true) return true;
    return changed_from_original;
}

/** Room `save_restores_exceed_durable_bound` leaves for the empty structural fields the host adds. */
const DURABLE_SLOT_FIELDS_HEADROOM_BYTES = 1024;

/**
 * Whether the restores (`CsvDirtyEntry.storedValue`) in a Save's worksheets
 * take any worksheet's durable copy of the Save past its encoded-byte bound,
 * where the same Save as typed text fits. The renderer then drops them before
 * it sends the Save (`EditSessionStore.drop_restores`), so the Save writes the
 * typed text, as without receipts, rather than failing where that one
 * succeeds. The durable slot also keeps the worksheet's other pending state:
 * the host's reserved conflict bytes stand in for it.
 */
export function save_restores_exceed_durable_bound(
    worksheets: readonly {
        readonly target?: WorksheetTarget;
        readonly dirtyEdits: Readonly<Record<string, CsvDirtyEntry>>;
        readonly structuralChanges?: unknown;
    }[],
): boolean {
    // Measured as the host measures the worksheet's pending state, its target
    // fields included, less room for the structural fields it fills in empty
    // (`formatTemplates`, `appendedRows`, `tailRemovals`, `conflicts`, about
    // 100 bytes), so no Save keeps restores the host's bound then refuses.
    const fits = (
        worksheet: (typeof worksheets)[number],
        dirty_edits: Readonly<Record<string, CsvDirtyEntry>>,
        headroom: number,
    ): boolean => {
        try {
            assert_json_encoded_bound({
                ...(worksheet.target ?? {}),
                cells: dirty_edits,
                ...(worksheet.structuralChanges !== null && typeof worksheet.structuralChanges === 'object'
                    ? worksheet.structuralChanges
                    : {}),
            }, MAX_PENDING_USER_CHANGES_ENCODED_BYTES - headroom);
            return true;
        } catch {
            return false;
        }
    };
    let exceeds = false;
    for (const worksheet of worksheets) {
        const entries = Object.entries(worksheet.dirtyEdits);
        if (!entries.some(([, entry]) => entry.storedValue !== undefined)) continue;
        if (fits(worksheet, worksheet.dirtyEdits, DURABLE_SLOT_FIELDS_HEADROOM_BYTES)) continue;
        // Too large even as text, by the host's own bound less nothing: left
        // to fail as it would.
        const typed = Object.fromEntries(entries.map(([key, entry]) =>
            [key, entry.storedValue === undefined ? entry : copy_dirty_entry(entry, { storedValue: undefined })]));
        if (fits(worksheet, typed, 0)) exceeds = true;
    }
    return exceeds;
}

/** The save payload includes ordered writes even when the text is unchanged.
 * A cut of an empty linked cell still needs its move replayed and settled. */
export function dirty_entry_writes_value(entry: CsvDirtyEntry): boolean {
    // A pasted clone writes the copied cell's stored value and style, though
    // its text reads the same as the cell's own.
    return entry.movedFrom !== undefined || entry.valueEditOrder !== undefined
        || entry.clonedFrom !== undefined
        || dirty_entry_value_changed(entry);
}

/** Whether the entry carries a link write.
 *
 * Presence is authoritative. Usually the written link differs from its original
 * base, but after the file moves A -> C a user may deliberately choose A again.
 * That entry keeps `{link: A, baseLink: A, observedBase.link: C}` and must still
 * write A; semantic inequality alone would silently discard the user's choice. */
export function dirty_entry_link_changed(entry: CsvDirtyEntry): boolean {
    return entry.link !== undefined;
}

/** An absent link dimension ("no link change") differs from a present one —
 *  including a present `null` ("clear the link"). */
function optional_links_equal(
    left: CellHyperlink | null | undefined,
    right: CellHyperlink | null | undefined,
): boolean {
    if (left === undefined || right === undefined) return left === right;
    return hyperlinks_equal(left, right);
}

function optional_runs_equal(
    left: RichText | undefined,
    right: RichText | undefined,
): boolean {
    if (left === right) return true;
    if (left === undefined || right === undefined) return false;
    return rich_text_equal(left, right);
}

/** Why the host refused a save whose bases no longer match the file. Carried on
 *  the failure result rather than a separate message so it cannot be delivered
 *  out of order relative to the lifecycle transition that restores the map.
 *
 *  Concretely: `apply_save_lifecycle` (webview/grid-shell.tsx) is revision-gated —
 *  a lifecycle at or below the already-applied revision is dropped — so a
 *  rejection sent as its own message could be applied against a dirty map that
 *  has not been restored yet, naming keys the store does not hold. One message,
 *  one ordering. */
export interface CsvCellSaveRejection {
    readonly reason: 'baseMismatch' | 'rowsRemoved';
    /** Ordinal of the rejected worksheet in lifecycle.operation.worksheets. */
    readonly worksheetOperationIndex: number;
    readonly keys: readonly string[];
    /** Removed subset when a save found removed rows and changed cells together. */
    readonly removedKeys?: readonly string[];
    /** Current file sides the renderer can adopt for a later save. Absent for
     * removed rows and for a source side the host could not observe safely. */
    readonly observedBases?: Readonly<Record<string, CsvObservedFileBase>>;
}

/** A host-side structural validation discovered after the renderer submitted. */
export interface CsvStructuralSaveRejection {
    readonly reason: 'structuralConflict';
    /** Ordinal of the rejected worksheet in lifecycle.operation.worksheets. */
    readonly worksheetOperationIndex: number;
    readonly structuralReason: PendingStructuralConflictReason;
    readonly pendingRowIds: readonly string[];
    readonly tailRemovalIds: readonly string[];
    readonly formulaCells?: PendingStructuralConflict['formulaCells'];
    /** An `unsupportedStructure` refusal's reason, for the layout-conflict notice. */
    readonly message?: string;
}

export type CsvSaveRejection = CsvCellSaveRejection | CsvStructuralSaveRejection;

export function is_wire_csv_save_rejection(
    value: unknown,
): value is CsvSaveRejection {
    if (!(is_plain_record(value)
        && Number.isSafeInteger(value.worksheetOperationIndex)
        && (value.worksheetOperationIndex as number) >= 0
    )) return false;
    if (value.reason === 'structuralConflict') {
        const reasons = PENDING_STRUCTURAL_CONFLICT_REASONS;
        let payload_within_bound = false;
        try {
            assert_pending_changes_encoded_bound({
                conflicts: [{
                    reason: value.structuralReason,
                    pendingRowIds: value.pendingRowIds,
                    tailRemovalIds: value.tailRemovalIds,
                    ...(value.formulaCells === undefined
                        ? {}
                        : { formulaCells: value.formulaCells }),
                    ...(value.message === undefined ? {} : { message: value.message }),
                }],
            });
            payload_within_bound = true;
        } catch {
            payload_within_bound = false;
        }
        return payload_within_bound
            && reasons.has(value.structuralReason as PendingStructuralConflictReason)
            && (value.message === undefined || (value.structuralReason === 'unsupportedStructure'
                && typeof value.message === 'string'
                && value.message.length > 0
                && value.message.length <= MAX_STRUCTURAL_CONFLICT_MESSAGE_LENGTH))
            && Array.isArray(value.pendingRowIds)
            && Array.isArray(value.tailRemovalIds)
            && (value.formulaCells === undefined || (Array.isArray(value.formulaCells)
                && value.formulaCells.every((cell) => is_plain_record(cell)
                    && Number.isSafeInteger(cell.sourceColumn)
                    && (cell.sourceColumn as number) >= 0
                    && (cell.sourceColumn as number) < MAX_SHEET_COLUMNS
                    && sanitized_move_row_identity(cell.rowIdentity) !== undefined)))
            && value.pendingRowIds.length <= MAX_PENDING_APPENDED_ROWS
            && value.tailRemovalIds.length <= MAX_PENDING_APPENDED_ROWS
            && value.pendingRowIds.every((id) => typeof id === 'string'
                && id.length > 0 && id.length <= 128)
            && value.tailRemovalIds.every((id) => typeof id === 'string'
                && id.length > 0 && id.length <= 128)
            && new Set(value.pendingRowIds).size === value.pendingRowIds.length
            && new Set(value.tailRemovalIds).size === value.tailRemovalIds.length;
    }
    if (!((value.reason === 'baseMismatch' || value.reason === 'rowsRemoved')
        && Array.isArray(value.keys)
        && value.keys.every((key) => typeof key === 'string')
    )) return false;
    const keys = value.keys as readonly string[];
    if (value.removedKeys !== undefined && !(
        value.reason === 'rowsRemoved'
        && Array.isArray(value.removedKeys)
        && value.removedKeys.every((key) => typeof key === 'string' && keys.includes(key))
    )) return false;
    if (value.observedBases === undefined) return true;
    if (!is_plain_record(value.observedBases)) return false;
    if (value.reason === 'rowsRemoved' && value.removedKeys === undefined) return false;
    const removed_keys = value.removedKeys as readonly string[] | undefined;
    for (const [key, observed] of Object.entries(value.observedBases)) {
        if (
            !keys.includes(key)
            || removed_keys?.includes(key) === true
            || !is_plain_record(observed)
        ) return false;
        if (typeof observed.value !== 'string') return false;
        if (observed.formula !== undefined && (
            observed.formula !== true || observed.runs !== undefined || !is_xlsx_formula_text(observed.value)
        )) return false;
        if (
            observed.runs !== undefined
            && !is_matching_rich_text(observed.runs, observed.value)
        ) return false;
        if (
            observed.link !== undefined
            && !is_nullable_hyperlink(observed.link)
        ) return false;
        if (observed.kind !== undefined && !is_stored_cell_kind(observed.kind)) return false;
    }
    return true;
}

/** One worksheet-local payload inside an atomic workbook save. */
export interface CsvSaveWorksheetOperation extends WorksheetTarget {
    readonly edits: Readonly<Record<string, string>>;
    readonly dirtyEdits: CsvDirtyMap;
    /** Present on the new protocol; absent is the legacy cell-only operation. */
    readonly structuralChanges?: PendingStructuralChanges;
}

export interface AppendedRowAssignment extends WorksheetTarget {
    readonly pendingRowId: string;
    readonly sourceRow: number;
    readonly savedFingerprint: string;
    /** Exact canonical cells parsed from the bytes written by XLSX saves. */
    readonly savedCells?: SavedAppendedRowSnapshot['cells'];
    /** Complete host-bound history snapshot, including non-physical metadata. */
    readonly savedRow?: SavedAppendedRowSnapshot;
}

/**
 * How one structurally saved worksheet renumbered its rows and columns: one
 * entry per worksheet that had a live layout change. Rows at or above the
 * Header Row map to themselves and are not listed. Rows are canonical source
 * rows before and after the save; columns are 0-based source columns.
 */
export interface WorksheetStructureReceipt extends WorksheetTarget {
    /**
     * Complete map of old source body rows: every live source run, in old
     * order, with its new first row. Unmoved but shifted runs are included.
     */
    readonly rowRuns: readonly { readonly from: number; readonly count: number; readonly to: number }[];
    readonly removedRows: readonly { readonly start: number; readonly count: number }[];
    /** Index = old source column; value = new column or null when removed. */
    readonly columnMap: readonly (number | null)[];
    readonly insertedRows: readonly { readonly pendingRowId: string; readonly sourceRow: number }[];
    readonly insertedColumns: readonly { readonly pendingColumnId: string; readonly column: number }[];
}

/**
 * The cells of a worksheet a Save may have changed the stored `<c>` of: every
 * cell it wrote a value to, and every cut's origin. `exact`: no other cell on
 * any sheet changed its value, formula or style (no cut moved one, no column
 * was renamed); a formula's cached result may still have.
 */
export interface SavedWorksheetCells extends WorksheetTarget {
    readonly changed: readonly { readonly row: number; readonly col: number }[];
    readonly exact: boolean;
}

/**
 * What an `.xlsx` Save that changed no rows or columns may have done to the
 * stored cells (see the `saveResult` message): the file it read and the one
 * it wrote, and per worksheet, the cells it may have changed. A worksheet it
 * gave too many cells to list is left out. How each written cell was stored
 * before and after is the separate `storedCells` receipt.
 */
export interface SavedCellsReceipt {
    readonly before: string;
    readonly after: string;
    readonly worksheets: readonly SavedWorksheetCells[];
    /**
     * How each style a written cell had before or after the Save presents a
     * value, where the Save changed the style (`storedCells`): what Undo or
     * Redo of it shows until it is saved.
     */
    readonly styles?: readonly { readonly index: number; readonly format: MovedCellFormat }[];
}

export interface PendingChangesSaveReceipt {
    readonly appendedRows: readonly AppendedRowAssignment[];
    readonly removedSourceRows: readonly (WorksheetTarget & {
        readonly sourceRows: readonly number[];
    })[];
    /**
     * One entry per worksheet the save restructured. Absent on a save without
     * a live layout change, so append-only receipts keep their old shape.
     */
    readonly structure?: readonly WorksheetStructureReceipt[];
}

/** Whether a receipt describes a save that inserted, deleted, or moved rows or columns. */
/**
 * Map an old canonical source row through a structure entry. Rows before the
 * body map to themselves; removed rows and rows past the old body map to null.
 */
export function structure_row_mapper(entry: WorksheetStructureReceipt): (row: number) => number | null {
    const runs = [...entry.rowRuns].sort((left, right) => left.from - right.from);
    const removed = entry.removedRows;
    let body_start = Infinity;
    let body_end = -Infinity;
    for (const run of runs) {
        body_start = Math.min(body_start, run.from);
        body_end = Math.max(body_end, run.from + run.count);
    }
    for (const run of removed) {
        body_start = Math.min(body_start, run.start);
        body_end = Math.max(body_end, run.start + run.count);
    }
    return (row) => {
        if (!(row >= body_start)) return row;
        if (row >= body_end) return null;
        let low = 0;
        let high = runs.length - 1;
        while (low <= high) {
            const middle = (low + high) >> 1;
            const run = runs[middle]!;
            if (row < run.from) high = middle - 1;
            else if (row >= run.from + run.count) low = middle + 1;
            else return run.to + (row - run.from);
        }
        return null;
    };
}

export function receipt_has_structure(receipt: PendingChangesSaveReceipt | undefined): boolean {
    return (receipt?.structure?.length ?? 0) > 0;
}

export interface StructuralSaveUnresolvedNotice {
    readonly saveId: string;
    readonly message: string;
    /** The default action, from whether the file's shape matches the saved changes. */
    readonly suggestion: 'finished' | 'notFinished';
}

/** The layout capability a current renderer declares in its `ready` message. */
export const WEBVIEW_STRUCTURAL_LAYOUT_VERSION = 1;

/**
 * A structural save's durable record of how it renumbers rows and columns,
 * stored inside the version-2 Pending Changes envelope before the write and
 * applied to durable view state after it (or on recovery).
 */
export interface StructuralRekeyIntent {
    readonly saveId: string;
    /** Digest of the verified bytes the save read. */
    readonly beforeDigest: string;
    /** Digest of the bytes the save writes. */
    readonly afterDigest: string;
    /** The accepted payload this save retires, per worksheet. */
    readonly worksheets: readonly (WorksheetTarget & { readonly acceptedSequence: number })[];
    /** The complete save receipt: structure entries and appended-row assignments. */
    readonly receipt: PendingChangesSaveReceipt;
    /**
     * The host process running the save, and until when it holds the intent.
     * The owner renews the lease while the save runs, so another process
     * sharing this state (VS Code and the desktop app, or two windows) leaves
     * a live intent alone and recovers only one whose owner stopped renewing.
     * Absent on an intent nobody owns any more.
     */
    readonly owner?: StructuralRekeyIntentOwner;
}

export interface StructuralRekeyIntentOwner {
    readonly id: string;
    readonly leaseExpiresAtMs: number;
}

const MAX_REKEY_INTENT_ID_LENGTH = 256;
const MAX_REKEY_INTENT_WORKSHEETS = 64;
const MAX_REKEY_INTENT_RECEIPT_ROWS = 1_000_000;

function rekey_intent_error(): never {
    throw new TypeError('Persisted file state has an invalid structural rekey intent.');
}

function own_rekey_intent_target(
    value: unknown,
    extra_keys: readonly string[],
): WorksheetTarget & Record<string, unknown> {
    const allowed = new Set(['sheetIndex', 'sheetName', 'worksheetId', ...extra_keys]);
    if (!is_plain_record(value) || Object.keys(value).some((key) => !allowed.has(key))) {
        rekey_intent_error();
    }
    const target = sanitized_wire_worksheet_target(value);
    if (target === undefined || value.sheetIndex === undefined) rekey_intent_error();
    return { ...value, ...with_current_target_worksheet_id(target) };
}

/** A stored target with its identity in the current form (see `current_worksheet_id`). */
function with_current_target_worksheet_id(target: WorksheetTarget): WorksheetTarget {
    const worksheet_id = current_worksheet_id(target.worksheetId, target.sheetName);
    return worksheet_id === target.worksheetId ? target : Object.freeze({ ...target, worksheetId: worksheet_id });
}

function is_rekey_intent_digest(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_REKEY_INTENT_ID_LENGTH;
}

/**
 * Strictly own a stored rekey intent. Its receipt is today's receipt shape;
 * the worksheet structure entries join it with the structural save.
 */
export function own_structural_rekey_intent(value: unknown): StructuralRekeyIntent {
    if (
        !is_plain_record(value)
        || Object.keys(value).some((key) => ![
            'saveId', 'beforeDigest', 'afterDigest', 'worksheets', 'receipt', 'owner',
        ].includes(key))
        || !is_rekey_intent_digest(value.saveId)
        || !is_rekey_intent_digest(value.beforeDigest)
        || !is_rekey_intent_digest(value.afterDigest)
        || !Array.isArray(value.worksheets)
        || value.worksheets.length === 0
        || value.worksheets.length > MAX_REKEY_INTENT_WORKSHEETS
        || !is_plain_record(value.receipt)
        || Object.keys(value.receipt).some((key) =>
            key !== 'appendedRows' && key !== 'removedSourceRows' && key !== 'structure')
        || !Array.isArray(value.receipt.appendedRows)
        || !Array.isArray(value.receipt.removedSourceRows)
        || value.receipt.appendedRows.length > MAX_REKEY_INTENT_RECEIPT_ROWS
        || value.receipt.removedSourceRows.length > MAX_REKEY_INTENT_WORKSHEETS
    ) rekey_intent_error();
    try {
        assert_pending_changes_encoded_bound(value);
    } catch {
        rekey_intent_error();
    }
    const worksheet_keys = new Set<string>();
    const worksheets = value.worksheets.map((entry) => {
        const target = own_rekey_intent_target(entry, ['acceptedSequence']);
        const key = worksheet_target_key(target);
        if (
            worksheet_keys.has(key)
            || !Number.isSafeInteger(target.acceptedSequence)
            || (target.acceptedSequence as number) < 0
        ) rekey_intent_error();
        worksheet_keys.add(key);
        return Object.freeze({
            ...sanitized_wire_worksheet_target(target)!,
            acceptedSequence: target.acceptedSequence as number,
        });
    });
    const appendedRows = (value.receipt.appendedRows as unknown[]).map((entry): AppendedRowAssignment => {
        const target = own_rekey_intent_target(entry, [
            'pendingRowId', 'sourceRow', 'savedFingerprint', 'savedCells', 'savedRow',
        ]);
        if (
            typeof target.pendingRowId !== 'string'
            || target.pendingRowId.length === 0
            || target.pendingRowId.length > 128
            || !Number.isSafeInteger(target.sourceRow)
            || (target.sourceRow as number) < 0
            || !is_rekey_intent_digest(target.savedFingerprint)
        ) rekey_intent_error();
        let savedCells: SavedAppendedRowSnapshot['cells'] | undefined;
        let savedRow: SavedAppendedRowSnapshot | undefined;
        try {
            savedCells = target.savedCells === undefined
                ? undefined
                : with_current_row_formula_worksheet_ids({ cells: own_pending_row_cells(target.savedCells) }).cells;
            savedRow = target.savedRow === undefined
                ? undefined
                : with_current_row_formula_worksheet_ids(own_saved_appended_row_snapshot(target.savedRow));
        } catch {
            rekey_intent_error();
        }
        return Object.freeze({
            ...sanitized_wire_worksheet_target(target)!,
            pendingRowId: target.pendingRowId,
            sourceRow: target.sourceRow as number,
            savedFingerprint: target.savedFingerprint as string,
            ...(savedCells === undefined ? {} : { savedCells }),
            ...(savedRow === undefined ? {} : { savedRow }),
        });
    });
    const removedSourceRows = (value.receipt.removedSourceRows as unknown[]).map((entry) => {
        const target = own_rekey_intent_target(entry, ['sourceRows']);
        if (
            !Array.isArray(target.sourceRows)
            || target.sourceRows.length > MAX_REKEY_INTENT_RECEIPT_ROWS
            || target.sourceRows.some((row) => !Number.isSafeInteger(row) || (row as number) < 0)
        ) rekey_intent_error();
        return Object.freeze({
            ...sanitized_wire_worksheet_target(target)!,
            sourceRows: Object.freeze([...(target.sourceRows as number[])]),
        });
    });
    const structure = value.receipt.structure === undefined
        ? undefined
        : own_worksheet_structure_receipts(value.receipt.structure, rekey_intent_error);
    let owner: StructuralRekeyIntentOwner | undefined;
    if (value.owner !== undefined) {
        const candidate = value.owner;
        if (
            !is_plain_record(candidate)
            || Object.keys(candidate).length !== 2
            || !is_rekey_intent_digest(candidate.id)
            || !Number.isSafeInteger(candidate.leaseExpiresAtMs)
            || (candidate.leaseExpiresAtMs as number) < 0
        ) rekey_intent_error();
        owner = Object.freeze({ id: candidate.id as string, leaseExpiresAtMs: candidate.leaseExpiresAtMs as number });
    }
    return Object.freeze({
        saveId: value.saveId,
        beforeDigest: value.beforeDigest,
        afterDigest: value.afterDigest,
        worksheets: Object.freeze(worksheets),
        receipt: Object.freeze({
            appendedRows: Object.freeze(appendedRows),
            removedSourceRows: Object.freeze(removedSourceRows),
            ...(structure === undefined ? {} : { structure }),
        }),
        ...(owner === undefined ? {} : { owner }),
    });
}

const MAX_STRUCTURE_RECEIPT_ROW_RUNS = 1_000_000;

function is_receipt_index(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Strictly own the worksheet structure entries of a stored receipt: exact
 * keys, whole non-negative coordinates, positive counts, unique worksheets,
 * and unique pending IDs. `fail` throws the caller's own error.
 */
export function own_worksheet_structure_receipts(
    value: unknown,
    fail: () => never,
): readonly WorksheetStructureReceipt[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REKEY_INTENT_WORKSHEETS) fail();
    const keys = new Set<string>();
    return Object.freeze((value as unknown[]).map((entry): WorksheetStructureReceipt => {
        const allowed = new Set([
            'sheetIndex', 'sheetName', 'worksheetId',
            'rowRuns', 'removedRows', 'columnMap', 'insertedRows', 'insertedColumns',
        ]);
        if (!is_plain_record(entry) || Object.keys(entry).some((key) => !allowed.has(key))) fail();
        const record = entry as Record<string, unknown>;
        const sanitized = sanitized_wire_worksheet_target(record);
        if (sanitized === undefined || record.sheetIndex === undefined) fail();
        // Stored receipts only: bring a pre-name identity up to date.
        const target = with_current_target_worksheet_id(sanitized);
        const key = worksheet_target_key(target);
        if (keys.has(key)) fail();
        keys.add(key);
        const list = (field: unknown, limit: number): unknown[] => {
            if (!Array.isArray(field) || field.length > limit) fail();
            return field as unknown[];
        };
        const exact = (item: unknown, names: readonly string[]): Record<string, unknown> => {
            if (!is_plain_record(item)) fail();
            const object = item as Record<string, unknown>;
            const item_keys = Object.keys(object);
            if (item_keys.length !== names.length || item_keys.some((name) => !names.includes(name))) fail();
            return object;
        };
        const rowRuns = list(record.rowRuns, MAX_STRUCTURE_RECEIPT_ROW_RUNS).map((item) => {
            const run = exact(item, ['from', 'count', 'to']);
            if (!is_receipt_index(run.from) || !is_receipt_index(run.to)
                || !is_receipt_index(run.count) || run.count === 0) fail();
            return Object.freeze({ from: run.from as number, count: run.count as number, to: run.to as number });
        });
        const removedRows = list(record.removedRows, MAX_STRUCTURE_RECEIPT_ROW_RUNS).map((item) => {
            const run = exact(item, ['start', 'count']);
            if (!is_receipt_index(run.start) || !is_receipt_index(run.count) || run.count === 0) fail();
            return Object.freeze({ start: run.start as number, count: run.count as number });
        });
        const columnMap = list(record.columnMap, 2 * MAX_SHEET_COLUMNS).map((item) => {
            if (item !== null && !is_receipt_index(item)) fail();
            return item as number | null;
        });
        const pending_ids = new Set<string>();
        const pending_id = (id: unknown): string => {
            if (typeof id !== 'string' || id.length === 0 || id.length > 128 || pending_ids.has(id)) fail();
            pending_ids.add(id);
            return id;
        };
        const insertedRows = list(record.insertedRows, MAX_STRUCTURE_RECEIPT_ROW_RUNS).map((item) => {
            const row = exact(item, ['pendingRowId', 'sourceRow']);
            if (!is_receipt_index(row.sourceRow)) fail();
            return Object.freeze({ pendingRowId: pending_id(row.pendingRowId), sourceRow: row.sourceRow as number });
        });
        const insertedColumns = list(record.insertedColumns, MAX_SHEET_COLUMNS).map((item) => {
            const column = exact(item, ['pendingColumnId', 'column']);
            if (!is_receipt_index(column.column)) fail();
            return Object.freeze({
                pendingColumnId: pending_id(column.pendingColumnId),
                column: column.column as number,
            });
        });
        return Object.freeze({
            ...target,
            rowRuns: Object.freeze(rowRuns),
            removedRows: Object.freeze(removedRows),
            columnMap: Object.freeze(columnMap),
            insertedRows: Object.freeze(insertedRows),
            insertedColumns: Object.freeze(insertedColumns),
        });
    }));
}

/** Decode one worksheet target, optionally defaulting a legacy missing index. */
export function sanitized_wire_worksheet_target(
    value: unknown,
    fallback_sheet_index?: number,
): WorksheetTarget | undefined {
    if (!is_plain_record(value)) return undefined;
    const sheet_index = value.sheetIndex === undefined
        ? fallback_sheet_index
        : value.sheetIndex;
    if (
        typeof sheet_index !== 'number'
        || !Number.isSafeInteger(sheet_index)
        || sheet_index < 0
        || (value.sheetName !== undefined && typeof value.sheetName !== 'string')
        || (value.worksheetId !== undefined && typeof value.worksheetId !== 'string')
    ) return undefined;
    return Object.freeze({
        sheetIndex: sheet_index,
        ...(value.sheetName !== undefined ? { sheetName: value.sheetName } : {}),
        ...(value.worksheetId !== undefined ? { worksheetId: value.worksheetId } : {}),
    });
}

const STRICT_DIRTY_ENTRY_KEYS = new Set([
    'value',
    'base',
    'valueRuns',
    'baseRuns',
    'baseFormula',
    'baseKind',
    'fileKindUnknown',
    'valueKind',
    'storedValue',
    'link',
    'baseLink',
    'observedBase',
    'writeValue',
    'retainValue',
    'formattingKnown',
    'movedFrom',
    'valueEditOrder',
    'formulaReferenceBases',
    'formulaAnchors',
    'clonedFrom',
]);

/**
 * Strict all-or-nothing owner for the new full-snapshot wire protocol.
 * `format` says what the receiver knows of the worksheet's table format: a
 * CSV or TSV worksheet's values never carry Formula Anchors.
 */
export function own_wire_pending_changes(
    value: unknown,
    format: PendingChangesFormat = {},
): WorksheetPendingChanges | undefined {
    if (!is_plain_record(value)) return undefined;
    try {
        // Conflicts are host-owned and may use the reserved tail of the durable
        // envelope. The renderer-owned content is measured separately below.
        assert_pending_changes_encoded_bound(value);
    } catch {
        return undefined;
    }
    const allowed = new Set([
        'sheetIndex',
        'sheetName',
        'worksheetId',
        'cells',
        'formatTemplates',
        'appendedRows',
        'tailRemovals',
        'appendBasis',
        'conflicts',
        'rowLayout',
        'columnLayout',
        'pendingColumns',
        'structuralBasis',
    ]);
    if (
        Object.keys(value).some((key) => !allowed.has(key))
        || value.formatTemplates === undefined
        || value.appendedRows === undefined
        || value.tailRemovals === undefined
        || value.conflicts === undefined
    ) return undefined;
    const target = sanitized_wire_worksheet_target(value);
    if (!target || !is_plain_record(value.cells)) return undefined;
    for (const [key, entry] of Object.entries(value.cells)) {
        if (
            !is_canonical_cell_key(key)
            || !is_strict_wire_dirty_entry(entry)
            || !is_plain_record(entry)
            || Object.keys(entry).some((field) => !STRICT_DIRTY_ENTRY_KEYS.has(field))
        ) return undefined;
    }
    const cells = sanitized_wire_dirty_map(value.cells);
    if (cells === undefined) return undefined;
    try {
        const structural = own_pending_structural_changes(value, format);
        const owned = Object.freeze({ ...target, cells, ...structural });
        assert_pending_changes_encoded_bound(owned);
        assert_pending_user_changes_encoded_bound({
            ...owned,
            conflicts: Object.freeze([]),
        });
        return owned;
    } catch {
        return undefined;
    }
}

/**
 * What the renderer's history looks like to a native Edit menu.
 *
 * Deliberately not the history state itself: a menu needs two labels and two
 * booleans, and shipping the stack would put an unbounded structure — the very
 * one the byte bounds exist to cap — across a process boundary on every edit.
 * The labels are already truncated by the stack that produced them
 * (`MAX_BARRIER_LABEL_LENGTH`).
 */
export interface HistoryMenuProjection {
    readonly undoAvailable: boolean;
    readonly redoAvailable: boolean;
    /** The gesture undo would walk back. Absent when unavailable. */
    readonly undoLabel?: string;
    /** The gesture redo would re-apply. Absent when unavailable. */
    readonly redoLabel?: string;
    /**
     * Focus is in a text field, so the chord means the browser's text undo.
     *
     * The one thing about the *renderer's* moment-to-moment state that the menu
     * needs and cannot derive from the stack. Notably a replay being in flight is
     * NOT here: the items stay enabled and identically labelled throughout one, so
     * a field for it would be a field no menu item reads.
     */
    readonly textEditing: boolean;
}

/** Immutable identity and complete payload for one accepted workbook save. */
export interface CsvSaveOperation {
    readonly editSessionId: string;
    readonly saveRequestId: string;
    /** Nonempty, deterministic current-sheet order. */
    readonly worksheets: readonly CsvSaveWorksheetOperation[];
}

/** Legacy one-worksheet wire shape accepted from an already-open older webview. */
export interface LegacyCsvSaveOperationRequest
    extends Omit<WorksheetTarget, 'sheetIndex'> {
    readonly editSessionId: string;
    readonly saveRequestId: string;
    readonly sheetIndex?: number;
    readonly edits: Readonly<Record<string, string>>;
    readonly dirtyEdits: CsvDirtyMap;
}

/** A workbook save as the webview posts it, including the prior one-sheet shape. */
export type CsvSaveOperationRequest = CsvSaveOperation | LegacyCsvSaveOperationRequest;

/** Renderer-generated identity that remains safe to echo when the payload is not. */
export interface CsvSaveCorrelation {
    readonly editSessionId: string;
    readonly saveRequestId: string;
}

export function is_wire_save_correlation(
    value: unknown,
): value is CsvSaveCorrelation {
    return is_plain_record(value)
        && typeof value.editSessionId === 'string'
        && typeof value.saveRequestId === 'string';
}

/** The renderer's canonical relation between the writer and durable dirty maps. */
export function save_maps_agree(
    edits: Readonly<Record<string, string>>,
    dirty_edits: CsvDirtyMap,
): boolean {
    let expected_edit_count = 0;
    for (const key in dirty_edits) {
        if (!Object.prototype.hasOwnProperty.call(dirty_edits, key)) continue;
        const entry = dirty_edits[key];
        if (dirty_entry_writes_value(entry)) {
            expected_edit_count += 1;
            if (
                !Object.prototype.hasOwnProperty.call(edits, key)
                || edits[key] !== entry.value
            ) return false;
        } else if (Object.prototype.hasOwnProperty.call(edits, key)) {
            return false;
        }
    }
    let actual_edit_count = 0;
    for (const key in edits) {
        if (Object.prototype.hasOwnProperty.call(edits, key)) actual_edit_count += 1;
    }
    return actual_edit_count === expected_edit_count;
}

/** Decode and own the two worksheet maps as one atomic wire boundary. */
export function sanitized_wire_save_maps(
    edits_value: unknown,
    dirty_edits_value: unknown,
): Pick<CsvSaveWorksheetOperation, 'edits' | 'dirtyEdits'> | undefined {
    const edits = sanitized_wire_string_record(edits_value);
    const dirty_edits = sanitized_wire_dirty_map(dirty_edits_value);
    if (
        !edits
        || !dirty_edits
        || Object.keys(edits).some((key) => !is_canonical_cell_key(key))
        || Object.keys(dirty_edits).some((key) => !is_canonical_cell_key(key))
        || !save_maps_agree(edits, dirty_edits)
    ) {
        return undefined;
    }
    return Object.freeze({ edits, dirtyEdits: dirty_edits });
}

export type CsvSaveLifecycle =
    | { readonly revision: number; readonly state: 'idle' }
    | { readonly revision: number; readonly state: 'active'; readonly operation: CsvSaveOperation }
    | {
        readonly revision: number;
        readonly state: 'failed';
        readonly operation: CsvSaveOperation;
    }
    | {
        readonly revision: number;
        readonly state: 'failed';
        readonly failure: 'malformedRequest';
        /** The host cannot safely echo a malformed payload. The renderer restores
         *  its own proposal after matching only this session/request identity. */
        readonly correlation: CsvSaveCorrelation;
    }
    | { readonly revision: number; readonly state: 'succeeded'; readonly operation: CsvSaveOperation };

export type ActiveCsvSaveLifecycle = Extract<CsvSaveLifecycle, { state: 'active' }>;
export type MalformedCsvSaveLifecycle = Extract<
    CsvSaveLifecycle,
    { failure: 'malformedRequest' }
>;
export type TerminalCsvSaveLifecycle = Extract<
    CsvSaveLifecycle,
    { state: 'failed' | 'succeeded' }
>;

/** Safely identify any non-idle lifecycle without assuming its payload variant. */
export function save_lifecycle_correlation(
    lifecycle: unknown,
): CsvSaveCorrelation | undefined {
    if (!is_plain_record(lifecycle) || lifecycle.state === 'idle') return undefined;
    const candidate = lifecycle.state === 'failed'
        && lifecycle.failure === 'malformedRequest'
        ? lifecycle.correlation
        : lifecycle.operation;
    return is_wire_save_correlation(candidate)
        ? {
            editSessionId: candidate.editSessionId,
            saveRequestId: candidate.saveRequestId,
        }
        : undefined;
}

/** The installed sheet a `transformSettled` reports; the fields of `transformInstalled`. */
export interface TransformSettledProjection {
    readonly view: SheetViewRecord;
    readonly rules: SheetTransformState | undefined;
    readonly rowHeights: Readonly<Record<number, number>>;
    readonly mappingGeneration: number;
}

/** Messages from extension host to webview. */
export type HostMessage =
    | { type: 'fontChanged'; fontFamily: string | null; fontSize: number | null }
    /**
     * A message for the toolbar's polite live region, such as "Removed the
     * sort on Price because the column was deleted." after a structural save.
     */
    | { type: 'toolbarAnnouncement'; message: string }
    /**
     * How far the compare window's row alignment has got. Sent only in compare
     * mode, and only before the workbook snapshot: once the grid exists the
     * alignment is by definition finished.
     */
    | { type: 'compareProgress'; scannedRows: number; totalRows: number }
    /** Select a worksheet after the renderer has acknowledged its workbook snapshot. */
    | { type: 'selectSheet'; sheetIndex: number }
    // Desktop only: the native Edit menu consumes Cmd/Ctrl+C, Cmd/Ctrl+A and
    // Cmd/Ctrl+Z before the page sees them, so it forwards the intent instead.
    // Undo and redo especially: the renderer's focus check when this arrives is
    // the only thing that can keep Cmd+Z inside an open cell editor meaning the
    // browser's text undo rather than the workbook's.
    | { type: 'editCommand'; command: 'copy' | 'selectAll' | 'undo' | 'redo' | 'find' }
    | { type: 'workbookSnapshot'; snapshot: WorkbookSnapshot }
    // `withheld`: the one row is a blank stand-in for a row of a Parquet or
    // .dta sheet too heavy to post (MAX_ROW_TEXT_BYTES); Find and Copy say so.
    | { type: 'mergeAnchorComplete'; requestId: string }
    // `unavailable`: no rows, because the source's file changed on disk under
    // it; the host is loading the file again, under a new generation. The page
    // is not resident, and the grid does not ask for it again in this generation.
    | { type: 'rowData'; sheetIndex: number; startRow: number; rows: (RenderedCell | null)[][]; sourceRows: number[]; withheld?: true; unavailable?: true; requestId: string; generation: number }
    // Sent instead of (or ahead of) `rowData` for a sheet the host pages by
    // measured text (SheetMeta.pagedByMeasuredText): rows of this sheet weigh at
    // least `estimatedRowBytes`, so page by it. When it makes the grid's pages
    // smaller, the request it answers (`requestId`) gets no rowData and is asked
    // again at the new size.
    | { type: 'rowPageSize'; sheetIndex: number; estimatedRowBytes: number; requestId: string; generation: number }
    | {
        type: 'sourceDisplayRows';
        requestId: string;
        sheetIndex: number;
        sourceRows: readonly number[];
        displayRows: readonly (number | null)[];
        generation: number;
        mappingGeneration: number;
    }
    | { type: 'formulaCalculation'; requestId: string; sourceGeneration: number; results: readonly FormulaCalculationResult[] }
    /** The Save warnings' formula review: flagged ranges and `#REF!` formulas; `null` when refused. */
    | { type: 'formulaDivergence'; requestId: string; sourceGeneration: number; review: FormulaDivergenceReview | null }
    /** Per salvage action, how many formulas it would turn to `#REF!` or point elsewhere; `null` when refused. */
    | {
        type: 'formulaImpact';
        requestId: string;
        sourceGeneration: number;
        impacts: { readonly keep?: FormulaImpact; readonly discard?: FormulaImpact } | null;
    }
    /** Git compare mode: sparse positional diff for the same page a rowData
     *  answered. `rowStatus[i]` describes row `startRow + i`; `changedCells`
     *  carries original raw (`base`) and formatted text for differing cells. */
    | { type: 'compareDiff'; sheetIndex: number; startRow: number; rowStatus: CompareRowStatus[]; changedCells: { row: number; col: number; base: string; formattedBase?: string }[]; requestId: string; generation: number }
    | { type: 'scrollToRow'; row: number }
    /**
     * A structural save's rekey intent is stored and unresolved: the file
     * matches neither the bytes the save read nor the bytes it wrote. The
     * notice bar asks which way it went; `null` clears the bar.
     */
    | { type: 'structuralSaveUnresolved'; notice: StructuralSaveUnresolvedNotice | null }
    | { type: 'saveOperationStarted'; lifecycle: ActiveCsvSaveLifecycle }
    /**
     * A refresh begun after the Save with this success lifecycle revision
     * ended without adopting a file (kept, stopped or failed): the grid shows
     * the rows it held before that Save again.
     */
    | { type: 'refreshEndedWithoutAdoption'; revision: number }
    | {
        type: 'saveResult';
        success: boolean;
        lifecycle: TerminalCsvSaveLifecycle;
        rejection?: CsvSaveRejection;
        /** The host reached and passed dirty-base validation before this result. */
        basesValidated?: true;
        receipt?: PendingChangesSaveReceipt;
        /**
         * For an `.xlsx` Save that changed no rows or columns: the files it
         * read and wrote, and every cell it may have changed, which copies and
         * history from before it read (`own-save-transitions.ts`).
         */
        cells?: SavedCellsReceipt;
        /**
         * How each cell an `.xlsx` Save wrote was stored before and after it
         * (`stored-cell-receipt.ts`), for Undo across the Save to put back.
         */
        storedCells?: readonly WorksheetStoredCellWrites[];
    }
    // `sheetIndex` mirrors the request's: optional, defaulting to the only sheet
    // a single-sheet source has. Every host answer echoes back the sheet it was
    // asked about, so the webview can route a grant to the right worksheet store.
    | { type: 'editSessionResult'; requestId: string; granted: boolean; editSessionId?: string; sheetIndex?: number; pendingEdits?: SheetPendingEditCells; pendingChanges?: WorksheetPendingChanges; diffOnByDefault?: boolean }
    | { type: 'appendRowsResult'; requestId: string; sourceGeneration: number; granted: boolean; rowIds?: readonly string[]; formatTemplate?: PendingRowFormatTemplate; appendBasis?: PendingAppendBasis; reason?: string }
    /**
     * The answer to `requestStructuralInsert`: the minted insert-origin IDs,
     * the row format template (`{ kind: 'none' }` for CSV and TSV), the
     * Structural Basis the insert is authored against, and the worksheet's
     * `appendBasis`. A granted reply is settled with `settleRowAdmission`.
     */
    | {
        type: 'structuralInsertResult';
        requestId: string;
        sourceGeneration: number;
        granted: boolean;
        rowIds?: readonly string[];
        /** The minted Pending Column IDs, for a column insert. */
        columnIds?: readonly string[];
        formatTemplate?: PendingRowFormatTemplate;
        structuralBasis?: StructuralBasis;
        appendBasis?: PendingAppendBasis;
        reason?: string;
    }
    | { type: 'restoreSavedRowsResult'; requestId: string; sourceGeneration: number; granted: boolean; appendHistoryIds?: readonly string[]; appendBasis?: PendingAppendBasis; reason?: string }
    | {
        type: 'tailRemovalReplayValidated';
        requestId: string;
        sourceGeneration: number;
        valid: boolean;
        /**
         * Why it isn't, when the file says so for good: a saved row `changed`,
         * or one recorded by an older version can't be checked (`olderReceipt`).
         */
        reason?: 'changed' | 'olderReceipt';
        /** The removal that can't be made, with `reason`. */
        tailRemovalId?: string;
    }
    /**
     * A discard's host-side cleanup has settled.
     *
     * Sent because a discard is undoable, and undoing one needs a NEW edit
     * session — the discard released the old one. Between the discard and this
     * message the host sits in `cleanupPending`, where a fresh
     * `requestEditSession` is refused, so an undo pressed in that window would
     * fail for a reason that has nothing to do with the document and everything
     * to do with timing. The renderer waits for this instead of racing it.
     *
     * `cleared` is false when the clear itself failed, which leaves the host
     * `uncertain` and editing disabled for the file: an undo then has nothing to
     * re-enter and must not offer to.
     */
    | { type: 'discardEditSessionResult'; editSessionId: string; cleared: boolean }
    | { type: 'editSessionRevoked'; reason: 'saved'; sheetIndex: number; lifecycle: Extract<TerminalCsvSaveLifecycle, { state: 'succeeded' }> }
    /** The current state backend accepted a pending-edit full map through this sequence. */
    | { type: 'pendingEditsAcknowledged'; editSessionId: string; sequence: number }
    /** New full-snapshot acknowledgement; shares sequencing with the legacy path. */
    | { type: 'pendingChangesAcknowledged'; editSessionId: string; sequence: number }
    /** Stop accepting edits and report the highest full-map sequence produced. */
    | { type: 'requestPendingEditsFlush'; requestId: string }
    | { type: 'requestPendingChangesFlush'; requestId: string }
    | { type: 'filterHistogram'; sheetIndex: number; columnIndex: number; bins: HistogramBin[]; columnKind?: FilterColumnKind; defaultCategorical?: boolean; distinctValues: FilterValueOption[]; distinctValuesExceeded: boolean; requestId: string; generation: number; sourceGeneration: number; error?: string }
    /**
     * `deltas` is the gesture's own change set, and is present ONLY on the
     * successful answer to a request this receiver made. Computed by the host at
     * its compare-and-set, where both sides of the transition are in hand: the
     * `state` field carries the WHOLE state, so a change another window committed
     * while the request was in flight is indistinguishable within it — and an undo
     * built by diffing would revert that other window's highlight.
     */
    | { type: 'cellHighlightsChanged'; sheetIndex?: number; requestId?: string; stateRevision: number; physicalRevision: number; state: CellHighlightState | undefined; deltas?: readonly HighlightCellDelta[]; sourceGeneration: number; error?: string }
    /**
     * The answer to a `setRowHeights` or `setSourceRowHeights` that carried a
     * request id. `applied` says the durable state holds what was asked,
     * because of this request or already; it is decided by the write alone,
     * and nothing after the write changes it.
     *
     * `change` (an applied `setRowHeights` only) is what the write changed: the
     * height it set and, by canonical source row, what each changed row held
     * before. Only the host knows either. Empty when nothing changed.
     *
     * `refused` names a refusal that will not clear by itself: the worksheet
     * would hold too many custom heights, or it belongs to a structural save
     * the person has not resolved.
     */
    | {
        type: 'rowHeightsChanged';
        requestId: string;
        sheetIndex: number;
        applied: boolean;
        sourceGeneration: number;
        change?: RowHeightsChange;
        /**
         * An applied `setSourceRowHeights`: the source rows its write changed
         * and what each held before, as `RowHeightsChange.before`. The window
         * knows what it asked each row to hold.
         */
        changedRows?: readonly SourceRowHeightRun[];
        refused?: 'limit' | 'unresolved';
    }
    /**
     * The answer to `setColumnWidths`. `applied` as for `rowHeightsChanged`.
     * `change` is, per worksheet, the columns whose stored width the write
     * changed, with what each held before; empty when nothing changed.
     */
    | {
        type: 'columnWidthsChanged';
        requestId: string;
        applied: boolean;
        sourceGeneration: number;
        change?: readonly ColumnWidthsSheetChange[];
        refused?: 'unresolved';
    }
    /**
     * The answer to a `setColumnVisibility` that carried a `requestId`.
     *
     * `applied` says one thing: the durable state holds the requested
     * visibility because of this request (its write committed). It does not
     * say the request was still current afterwards, so `false` means nothing
     * was written. When a delivery of the committed state could be made it is
     * posted before this answer.
     */
    | { type: 'columnVisibilityChanged'; requestId: string; sheetIndex: number; applied: boolean; sourceGeneration: number }
    /** The answer to `resolveHiddenRows`: the sorted, distinct source rows, or why not. */
    | ({ type: 'hiddenRowsResolved'; sheetIndex: number; requestId: string }
        & ({ sourceRows: number[] } | { refusal: string }))
    /**
     * The host installed a view. This is the *only* answer that describes one, and
     * the only message that can move the view generation, so a consumer that reads
     * `view` is by construction reading something that actually happened.
     *
     * The generation lives in `view.basis` rather than beside it, unlike the other
     * host messages: two copies of it in one message is two things that can
     * disagree, and the fold guard in the webview's install handler compares
     * against exactly the generation the record was computed on.
     *
     * `rules` is beside `view` and deliberately not in it: it is the rule set the host
     * now *holds* for the sheet, which is durable intent rather than a fact about these
     * rows, and `SheetViewRecord` is retained across same-basis refreshes while a
     * message is read once and discarded. The webview's one use is to bring its durable
     * copy into line with the host's — which is why it cannot be re-derived from the
     * request either: the recovery path that drops a saved transform the sheet can no
     * longer support acknowledges the rules already installed, not the ones asked for,
     * and persisting the request there would put the unusable rules straight back.
     * Normalized to `undefined` when the set has no entries, because rules with no
     * entries are not a view but the absence of one.
     *
     * `rowHeights` is the durable custom heights re-keyed into the display space of the
     * view just installed — see `PerFileState.rowHeights` for why only the host can
     * compute that. It sits beside `view` for the same reason `rules` does, and the
     * reason is worth stating because the projection looks even more like a fact about
     * these rows than the rules do: a record is *retained* across a same-basis refresh,
     * and durable heights move with no generation bump, so a projection stored in the
     * record would be a copy going stale on an unchanged basis. A message is read once
     * and discarded, so there is no copy to go stale. See the rule on `SheetViewRecord`.
     *
     * Required rather than belt-and-braces, and this is the part that is easy to get
     * wrong: an install bumps the view generation and posts *no snapshot*. The transform
     * persist runs `update_file_state` → `update_session_state_material` →
     * `session.update_state_snapshot(...)` with no `deliver` option, and `deliver`
     * defaults to false. So without this field the webview would render the previous
     * view's display keys against the permutation just installed until some unrelated
     * delivery happened to arrive.
     */
    // `mappingGeneration` is this sheet's `mapping_generation` at the moment of the
    // install, which is *not* always `view.basis.generation`: an install that changes the
    // rules without producing a permutation — a filter added but left disabled — moves the
    // core-wide generation and leaves the mapping generation where it was, because display
    // row `r` is still source row `r`. The webview needs the same fact the host admits
    // resizes by, or the two disagree: the host accepts the old-generation write while the
    // webview, reading the bumped view generation as a mapping change, has already thrown
    // the optimistic layer away. Same fact `WorkbookSnapshot.mappingGenerations` carries,
    // delivered on the one message that reports an install.
    | { type: 'transformInstalled'; sheetIndex: number; requestId: string; intent: TransformIntent; view: SheetViewRecord; rules: SheetTransformState | undefined; rowHeights: Readonly<Record<number, number>>; mappingGeneration: number }
    /**
     * The host will say nothing more about this `setTransform`, and nothing it did
     * for it is still to come: posted once per request, after its answer and after
     * any durable reconciliation that answer led to, or at once for a request a
     * newer one on the sheet stopped. `projection` is the sheet as installed when
     * this was posted, read in one tick as `transformInstalled` reads it, so a
     * window can end a view action on it without waiting for a snapshot. Absent
     * when the sheet does not exist. `committedBy` names the request of this
     * receiver whose durable commit wrote the rules installed, and is absent when
     * none did: rules equal to a request's are no proof it wrote them.
     */
    | { type: 'transformSettled'; sheetIndex: number; requestId: string; projection?: TransformSettledProjection; committedBy?: string }
    /**
     * The host changed nothing. It deliberately carries no `view`, no `state`, no
     * `rowCount` and no `generation`: six review rounds of this feature were each a
     * consumer adopting an echo of the host's *unchanged* state as if it were an
     * install, so the fix is to make those fields unreachable rather than to
     * remember not to read them. What the view is remains whatever the last
     * `transformInstalled` (or snapshot) said.
     *
     * `terminal` says whether the request is worth retrying, and only the durable
     * half ever is. `false` — the admission matrix refusing on an edit-session phase
     * or a save in flight — clears on its own, so the restore effect asks again for a
     * *persisted* transform once it does: the stored state is still the answer, and
     * the sheet would otherwise sit unsorted for the rest of the session. A
     * *user-initiated* request is dropped with a warning and deliberately not queued —
     * replaying it later would move rows under a user who has since moved on — so it
     * must fail visibly and stay failed until the user asks again.
     *
     * `true` is validation (out-of-range sheet, stale source generation, schema
     * mismatch, an Excel header conflict, preview mode, a failed compute or commit).
     * Retrying it would only fail again, so the webview marks the source handled
     * instead, which is how a saved transform this sheet can no longer support stops
     * being asked for.
     */
    | { type: 'transformRefused'; sheetIndex: number; requestId: string; intent: TransformIntent; reason: string; terminal: boolean }
    // Undo/redo replay. The payloads are structural claims, not evidence: every
    // one is re-parsed from `unknown` at its handler through
    // `history-replay-protocol.ts`'s sanitizers, exactly as `saveCsv`'s is.
    | { type: 'historyReplayPrepared'; prepared: HistoryReplayPrepared }
    | { type: 'historyReplayPrepareRefused'; refusal: HistoryReplayPrepareRefused }
    | { type: 'historyReplayCommitted'; committed: HistoryReplayCommitted }
    | { type: 'historyReplayCommitRefused'; refusal: HistoryReplayCommitRefused }
    /**
     * The Git LFS resolve identified by `requestId` has reached a terminal
     * path: the host is no longer downloading anything for it.
     *
     * This is a lifecycle settlement, not an outcome report — deliberately.
     * What the resolve *produced* is viewer material and travels where viewer
     * material always travels, in a snapshot: the real table, or the pointer
     * again with a failure attached. A richer payload here would duplicate
     * refresh semantics that are genuinely ambiguous ("fetched, but a watcher
     * reload superseded ours") and that the snapshot already settles honestly.
     *
     * Sent on EVERY terminal path, including requests refused at the door
     * (nothing unresolved, no LFS port, another resolve in flight): the
     * renderer set its "Downloading…" state when it asked, and only this
     * message clears it. Snapshots no longer double as that acknowledgement.
     */
    | { type: 'lfsResolveEnded'; requestId: string };

/** Messages from webview to extension host */
export type WebviewMessage =
    /**
     * `structuralLayout` declares that this renderer understands Worksheet
     * Layouts. The host grants an edit session on a file whose durable Pending
     * Changes are version 2 only to a renderer that declares it, so an older
     * webview that outlived an update cannot overwrite layout state.
     */
    | { type: 'ready'; structuralLayout?: typeof WEBVIEW_STRUCTURAL_LAYOUT_VERSION }
    /**
     * Abandon a comparison that is still aligning its rows. The window has
     * nothing to show yet — alignment is what makes the diff correct, not an
     * optimisation over it — so cancelling means closing the window rather
     * than falling back to a positional diff the user did not ask for.
     */
    | { type: 'cancelCompare' }
    | { type: 'openCsvRowLimitSetting' }
    | { type: 'loadAllCsvRows' }
    /** The LFS banner's Resolve button. Which object and which side are the
     *  host's own state — a renderer-supplied oid would be a stale identity
     *  the host would have to re-validate anyway. `requestId` identifies the
     *  request itself, so the `lfsResolveEnded` that settles it can be matched
     *  and a stale or duplicate ending cannot clear a newer resolve. */
    | { type: 'resolveLfsObject'; requestId: string }
    | { type: 'snapshotApplied'; identity: WorkbookSnapshotIdentity; disposition: SnapshotDisposition }
    | { type: 'requestRows'; mergeAnchor?: true; sheetIndex: number; startRow: number; count: number; requestId: string; generation: number }
    | {
        type: 'requestSourceDisplayRows';
        requestId: string;
        sheetIndex: number;
        sourceRows: readonly number[];
        generation: number;
    }
    | {
        type: 'requestFormulaCalculation';
        requestId: string;
        sourceGeneration: number;
        edits: readonly FormulaCalculationEdit[];
        targets: readonly FormulaCalculationAddress[];
        prospectiveRowCounts?: readonly number[];
        removedRows?: readonly { readonly sheetIndex: number; readonly row: number }[];
        /** One per worksheet; when present, every address is prospective. */
        layouts?: readonly FormulaCalculationLayout[];
    }
    | { type: 'cancelFormulaCalculation'; requestId: string; sourceGeneration: number }
    /**
     * The Save warnings ask which formulas might render differently from Excel
     * for these layouts. `edits` are the calculator's prospective edits.
     */
    /**
     * The structural conflict notice asks what each salvage action would do
     * to the workbook's formulas: `before` is now, each action its result.
     */
    | {
        type: 'requestFormulaImpact';
        requestId: string;
        sourceGeneration: number;
        before: FormulaImpactState;
        keep?: FormulaImpactState;
        discard: FormulaImpactState;
    }
    | {
        type: 'requestFormulaDivergence';
        requestId: string;
        sourceGeneration: number;
        edits: readonly FormulaCalculationEdit[];
        layouts: readonly FormulaCalculationLayout[];
    }
    | { type: 'stateChanged'; state: PerFileState; sourceGeneration: number; snapshotIdentity: WorkbookSnapshotIdentity }
    | { type: 'visibleRowChanged'; row: number }
    // `sheetIndex` is optional so a single-sheet source can omit it; the host
    // reads a missing field as sheet 0, which is the only sheet such a source has.
    | {
        type: 'requestEditSession';
        requestId: string;
        sheetIndex?: number;
        sheetName?: string;
        worksheetId?: string;
        /** The user did not ask to edit, so a refusal is not announced. */
        quiet?: boolean;
    }
    | { type: 'releaseEditSession'; editSessionId: string }
    | { type: 'discardEditSession'; editSessionId: string }
    /**
     * `storedCellKeys`: the written cells the renderer's history refers to,
     * the only ones the Save's receipt need report (`stored-cell-receipt.ts`).
     */
    | { type: 'saveCsv'; operation: CsvSaveOperationRequest; storedCellKeys?: readonly WorksheetStoredCellKeys[] }
    // `sheetIndex`/`sheetName` say which worksheet's slot this complete map is
    // for. A workbook-scoped session (#154) can hold edits on several sheets, so
    // the host can no longer infer the slot from the session — the post has to
    // name it. Optional on the wire like every other sheet field: a single-sheet
    // source means sheet 0, and the name is absent exactly when the source has
    // no sheet names to reorder (the CSV shape). The host validates the pair and
    // resolves the *name* at write time, so a post queued across an external
    // reorder still lands in the worksheet the user actually edited.
    | { type: 'pendingEditsChanged'; edits: Record<string, CsvDirtyEntry> | null; editSessionId: string; sequence: number; sheetIndex?: number; sheetName?: string; worksheetId?: string }
    | { type: 'pendingChangesChanged'; changes: WorksheetPendingChanges; editSessionId: string; sequence: number; sourceGeneration: number }
    /** Renderer close/reload barrier response; zero means no map was produced. */
    | { type: 'pendingEditsFlush'; requestId: string; editSessionId?: string; highestProducedSequence: number }
    | { type: 'pendingChangesFlush'; requestId: string; editSessionId?: string; highestProducedSequence: number }
    /** The renderer could not establish the requested close/reload barrier. */
    | { type: 'pendingEditsFlushFailed'; requestId: string }
    | { type: 'pendingChangesFlushFailed'; requestId: string }
    | {
        type: 'requestAppendRows';
        requestId: string;
        editSessionId: string;
        worksheet: WorksheetTarget;
        sourceGeneration: number;
        count: number;
    }
    | {
        /**
         * Insert `count` blank Pending Inserted Rows or Pending Columns
         * beside `anchor`. Row IDs come from the append ledger, column IDs
         * from its column twin; both share one reservation slot per worksheet.
         */
        type: 'requestStructuralInsert';
        requestId: string;
        editSessionId: string;
        worksheet: WorksheetTarget;
        sourceGeneration: number;
        axis: 'rows' | 'columns';
        anchor: { readonly row?: RowIdentity; readonly column?: ColumnIdentity };
        side: 'before' | 'after';
        count: number;
    }
    | {
        /** Release or retain a host-issued append/insert/restoration reservation. */
        type: 'settleRowAdmission';
        requestId: string;
        editSessionId: string;
        accepted: boolean;
    }
    | {
        type: 'validateTailRemovalReplay';
        requestId: string;
        editSessionId: string;
        sourceGeneration: number;
        worksheets: readonly (WorksheetTarget & {
            readonly removals: readonly {
                readonly appendHistoryId: string;
                readonly sourceRow: number;
                readonly savedFingerprint: string;
            }[];
        })[];
    }
    | {
        type: 'requestRestoreSavedRows';
        requestId: string;
        editSessionId: string;
        worksheet: WorksheetTarget;
        sourceGeneration: number;
        appendHistoryIds: readonly string[];
        /**
         * The format-template ID the renderer's history gives each restored
         * row, in `appendHistoryIds` order. The host labels the format it reads
         * from its own saved-row record with these, so the replay that follows
         * names the template the host reserved.
         */
        formatTemplateIds: readonly string[];
    }
    /**
     * What the desktop Edit menu's Undo and Redo items should read and whether
     * they should be enabled.
     *
     * Desktop-only, and consumed by the main process rather than by the viewer
     * controller: a native menu is chrome the extension host's webview does not
     * have, so the VS Code side has nothing to do with this. It is a *projection*
     * and not a command — nothing about it authorizes a replay, and a stale copy
     * costs at most a menu item that reads a gesture behind (the click still
     * routes to the renderer, which decides against its own live stack).
     */
    | { type: 'historyMenuStateChanged'; state: HistoryMenuProjection }
    /** Saved-row capabilities still reachable from Undo or Redo history. */
    | {
        type: 'retainedSavedAppendAuthoritiesChanged';
        authorities: readonly (WorksheetTarget & {
            readonly appendHistoryIds: readonly string[];
            /** Unsaved temporary identities reachable from Undo/Redo history. */
            readonly pendingRowIds?: readonly string[];
            /** Pending Column IDs reachable from Undo/Redo history. */
            readonly pendingColumnIds?: readonly string[];
        })[];
    }
    // User-facing warning raised inside the webview (e.g. a clipped copy) that
    // the host surfaces via vscode.window.showWarningMessage.
    | { type: 'showWarning'; message: string }
    /** The user's answer to an unresolved structural save's notice bar. */
    | { type: 'resolveStructuralSave'; saveId: string; choice: 'finished' | 'notFinished' }
    // Ctrl/Cmd+click (or the context menu's "Open link") on a hyperlinked
    // cell. The webview pre-validates for immediate feedback, but the host
    // re-validates with parse_http_external_url before anything reaches the
    // OS opener — workbook contents are untrusted input.
    | { type: 'openExternal'; url: string }
    | { type: 'requestFilterHistogram'; sheetIndex: number; columnIndex: number; requestId: string; generation: number; sourceGeneration: number }
    | { type: 'cancelFilterHistogram'; requestId: string }
    /**
     * Change a worksheet's Header Row. A gesture sends `enabled`, with
     * `unhideAll` or a display `headerRow`. A header step's replay sends
     * `target` instead of those two, and `enabled` equal to its mode being `'on'`.
     */
    | { type: 'setExcelFirstRowHeader'; sheetIndex: number; sheetName: string; enabled: boolean; unhideAll?: boolean; headerRow?: number; target?: ExcelHeaderTarget; requestId: string; generation: number; sourceGeneration: number }
    /**
     * `cellValues`, sent by the person's sort, filter and hide choices and by the
     * stale-view banner's Reapply (not by a replay, restore or cancel), is the window's
     * unsaved text for cells in columns these rules read, keyed
     * `"sourceRow:sourceColumn"`. The install reads them in place of the saved values,
     * so the order follows what is on screen. They only shape this install: nothing
     * stores them, and a later install sent without them reads saved values again.
     */
    | { type: 'setTransform'; sheetIndex: number; state: SheetTransformState; requestId: string; generation: number; sourceGeneration: number; intent: TransformIntent; cellValues?: Record<string, string> }
    /**
     * Which source rows these display rows of the sheet are. It computes and
     * saves nothing: Hide rows composes the answer onto the rules it asks for
     * (docs/plans/window-queue.md, V2). Quoted against the sheet's mapping
     * generation, since only a move of this sheet's rows makes it stale.
     */
    | { type: 'resolveHiddenRows'; sheetIndex: number; displayRows: DisplayRowInterval[]; requestId: string; mappingGeneration: number; sourceGeneration: number }
    /** Ask the host to authorize replaying one history action. */
    | { type: 'prepareHistoryReplay'; request: PrepareHistoryReplayRequest }
    /** Spend the lease that preparation issued. */
    | { type: 'commitHistoryReplay'; request: CommitHistoryReplayRequest }
    /**
     * Best-effort release of an unspent lease. Correctness must not depend on
     * this arriving — expiry is the authoritative cleanup — but a planner
     * refusal knows immediately that the lease is dead, and saying so frees the
     * host's one-replay slot without a thirty-second wait.
     */
    | { type: 'abandonHistoryReplay'; request: AbandonHistoryReplayRequest }
    /**
     * Set one height on every row of a completed resize, named in display space.
     *
     * Display intervals rather than source rows because a resize commits the user's
     * whole row selection, which can be select-all, and the webview cannot map
     * display→source for rows it has never loaded — the mapping lives behind
     * `PanelCore.map_display_rows_to_source`. So the request says what the user
     * dragged, in the coordinates the user was looking at, and the host resolves it
     * into the canonical source rows `PerFileState.rowHeights` is keyed by.
     *
     * `generation` and `sourceGeneration` rather than a `snapshotIdentity`, and the
     * omission is deliberate rather than an economy. Those two
     * are what make a display-row interval meaningful — they identify the permutation the
     * numbers were read off — and they are the *only* thing that does. A snapshot
     * identity would add a second, stricter currency test whose failures are not about
     * the rows at all, and the consequence of failing it is no longer what it used to be:
     * `stateChanged` can be dropped on an identity mismatch harmlessly because
     * `state_ref` still holds the height and the next debounced persist resends it, but
     * the webview no longer holds durable heights, so a dropped `setRowHeights` is the
     * resize gone for good. Narrow the test to what the request actually depends on.
     *
     * A stale generation is dropped in silence, with deliberately no refusal message and
     * deliberately no deferred replay. Replaying a resize once the view has moved would
     * resize whatever rows now occupy those display positions — the same class of mistake
     * as replaying a refused sort. And no message is needed to tell the user: the
     * delivery that moved the generation is exactly what makes the webview's generation
     * differ from the one it posted, so the optimistic overlay tagged with that
     * generation is discarded and the row visibly springs back. The user's next drag is
     * the retry, and it costs one gesture.
     *
     * One `height` for the whole request, not one per row: this is the shape a resize
     * gesture has. Clamped host-side against `MIN_ROW_HEIGHT_PX`, so a webview
     * arithmetic slip cannot durably store a zero-height row, and bounded by
     * `MAX_PERSISTED_ROW_HEIGHTS`.
     *
     * `height: null` is a reset: every named row that has a custom height loses it.
     * A reset is not bounded by `MAX_PERSISTED_ROW_HEIGHTS`, since it only removes.
     *
     * `requestId` asks for an answer (`rowHeightsChanged`), and the window
     * always sends one. For a resize or reset the person made, the answer says
     * which source rows changed and what they held, which is the gesture's step
     * in undo history. For the row a committed multi-line edit grows, it says
     * whether the height was kept, so a refused one is not left painted.
     */
    | { type: 'setRowHeights'; sheetIndex: number; rows: DisplayRowInterval[]; height: number | null; generation: number; sourceGeneration: number; requestId?: string }
    /**
     * Set or remove custom heights by canonical source row: how undo and redo
     * of a row-height step write. Source rows do not depend on the installed
     * permutation, so there is no `generation`. `height: null` removes a row's
     * custom height. Answered by `rowHeightsChanged`.
     */
    | { type: 'setSourceRowHeights'; requestId: string; sheetIndex: number; sheetName: string; sourceGeneration: number; rows: readonly SourceRowHeightRun[] }
    /**
     * Set or remove stored column widths, by source column, on one or more
     * worksheets in one write. `width: null` removes a column's stored width.
     *
     * Explicit entries, so it names no snapshot identity: there is no whole
     * state for the host to diff against what the window had acknowledged,
     * and a delivery in flight does not refuse a resize. Answered by
     * `columnWidthsChanged`.
     */
    | { type: 'setColumnWidths'; requestId: string; sourceGeneration: number; sheets: readonly ColumnWidthsSheetRequest[] }
    /**
     * `requestId` asks for an answer (`columnVisibilityChanged`). A sender that
     * records the change in undo history, or moves history on it, sends one:
     * the host can decline this write and would otherwise say nothing.
     */
    | { type: 'setColumnVisibility'; sheetIndex: number; sheetName: string; state: SheetColumnVisibilityState | undefined; sourceGeneration: number; snapshotIdentity: WorkbookSnapshotIdentity; requestId?: string }
    | { type: 'applyCellHighlights'; sheetIndex: number; sheetName: string; selection: CellHighlightSelection; mutation: CellHighlightMutation; requestId: string; generation: number; sourceGeneration: number; snapshotIdentity: WorkbookSnapshotIdentity }
    | { type: 'clearAllCellHighlights'; requestId: string; generation: number; sourceGeneration: number; snapshotIdentity: WorkbookSnapshotIdentity };
